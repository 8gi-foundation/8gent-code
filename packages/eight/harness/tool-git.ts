/**
 * The git tools (git_add, git_commit, git_checkout, git_push and the two readers) run git in a
 * repository the model can write to, so its own settings and hooks are the model's too (#93).
 * Three things hold them:
 *
 * 1. A person's yes, once per project and run, for a program the project's settings name and for
 *    a commit hook that comes with the project (projectProgramsRefusal). With nobody there the
 *    answer is no; `--yes` on the command line covers hooks only, as they were at the start.
 * 2. The caller starts git inside run_command's OS sandbox. That sandbox protects 8gent's own
 *    files, keys and start programs. It does not hold the network, nor files elsewhere on the
 *    disk, so it is no reason to run a program unasked.
 * 3. These switches, sandbox or not (command line beats every settings file):
 *      fsmonitor, pager, maintenance            off
 *      hooks                                    off, except the commit hooks in the sandbox
 *      ext:: remotes, remotes that are a folder off (a folder remote runs its own hooks)
 *      submodule recursion                      off (the child git drops our switches)
 *      core.sshCommand, core.askPass            the fixed environment already wins over these
 *
 * A program the repository names is refused, by name, in two cases: git holds the person's ssh
 * agent or talks to a remote (a push, a checkout that fetches, an ssh-signed commit), because
 * the program would hold them too; and no sandbox applies here. A setting a person made for
 * themselves (system or global) is kept, unless its file is inside the workspace, where the file
 * tools can write it: it then counts as the repository's (#212). A commit hook or a pre-push
 * hook is never skipped: it runs in the sandbox, or the tool refuses.
 *
 * gh starts git by itself, next to the GitHub token. planToolGh hands that git the same switches
 * through the environment, no way to reach a remote, and refuses what a switch cannot turn off.
 */

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync, realpathSync, statSync } from "node:fs";
import * as path from "node:path";
import { gitReadIncomplete } from "../../core/git-read";
import { forcedUnattended } from "../../core/one-yes";
import { findOutside, outsideEnv, outsideProject, ownProgram } from "../../core/outside-project";
import { isPathWithin } from "../../core/path-within";
import { getPermissionManager } from "../../permissions";
import { readableArgvs } from "../../permissions/always-blocked";
import { namesGitProgram } from "../../permissions/git-settings";
import { toolShellEnv } from "../../permissions/nested-guard";
import { realpathLoose, runCommandSandboxStatus } from "../../permissions/run-command-sandbox";
import {
	GH_ENV_NAMES,
	GIT_ENV_NAMES,
	GIT_NON_INTERACTIVE_ENV,
	buildChildEnv,
	judgedShellEnv,
} from "./child-env";
import { DAEMON_GIT_CONFIG } from "./daemon-git";

type Env = Record<string, string | undefined>;

/** Prefix for every git tool's argv, before the subcommand. */
export const TOOL_GIT_CONFIG: readonly string[] = [
	...DAEMON_GIT_CONFIG,
	"-c",
	"protocol.ext.allow=never",
	"-c",
	"protocol.file.allow=never",
	"-c",
	"submodule.recurse=false",
	"-c",
	"push.recurseSubmodules=no",
	"-c",
	"maintenance.auto=false",
];

const HOOKS_OFF = TOOL_GIT_CONFIG.indexOf("core.hooksPath=/dev/null");
/** The same for a commit in the sandbox, whose hooks run there: every switch but the hooks one. */
const COMMIT_GIT_CONFIG = TOOL_GIT_CONFIG.filter((_, i) => i !== HOOKS_OFF && i !== HOOKS_OFF - 1);

const FILTERS =
	/^(filter\..*\.(clean|smudge|process)|lfs\.(.*\.(path|clean|smudge)|standalonetransferagent))$/i;
/** Run by `git diff` in place of its own output. */
const DIFFS = /^diff\.(external|.*\.(command|textconv))$/i;
const MERGES = /^merge\..*\.driver$/i;
const SIGNING =
	/^(gpg\.(.*\.)?program|gpg\.ssh\.defaultkeycommand|hook\..*\.command|core\.alternaterefscommand)$/i;
const TRANSPORT =
	/^(credential\.(.*\.)?helper|core\.gitproxy|remote\..*\.(uploadpack|receivepack))$/i;
/** Not a program, but it decides who sees a push over https: a proxy, or trust in its certificate. */
const HTTPS_ROUTE =
	/^(http\.(.*\.)?(proxy|sslverify|sslcainfo|sslcapath|curloptresolve)|remote\..*\.proxy)$/i;
const TRUE = /^(true|yes|on|1)$/i;
const BOOLEAN = /^(true|false|yes|no|on|off|0|1|)$/i;

const COMMIT_HOOKS = [
	"pre-commit",
	"prepare-commit-msg",
	"commit-msg",
	"post-commit",
	"post-rewrite",
	"post-index-change",
	"reference-transaction",
];
const MERGE_HOOKS = [...COMMIT_HOOKS, "pre-merge-commit", "post-merge"];
const AM_HOOKS = ["applypatch-msg", "pre-applypatch", "post-applypatch"];
const REBASE_HOOKS = [...COMMIT_HOOKS, ...AM_HOOKS, "pre-rebase", "post-checkout"];
const INDEX_AND_REFS = ["post-index-change", "reference-transaction"];
const SWITCH_HOOKS = [...INDEX_AND_REFS, "post-checkout"];
/**
 * The hooks git runs for a verb. Every one of PROGRAMS counts as writing the index and refs as well:
 * which ones do changes from one git to the next. Any other word, any hook.
 */
const HOOKS: Record<string, readonly string[] | undefined> = {
	// A word such as "constructor" is no key of a plain object here.
	__proto__: null as never,
	commit: COMMIT_HOOKS,
	merge: MERGE_HOOKS,
	rebase: REBASE_HOOKS,
	pull: [...MERGE_HOOKS, ...REBASE_HOOKS],
	"cherry-pick": COMMIT_HOOKS,
	revert: COMMIT_HOOKS,
	am: [...COMMIT_HOOKS, ...AM_HOOKS],
	push: ["pre-push"],
	...Object.fromEntries(
		"checkout switch restore worktree bisect submodule lfs"
			.split(" ")
			.map((v) => [v, SWITCH_HOOKS]),
	),
	difftool: [],
	gc: ["pre-auto-gc"],
	maintenance: ["pre-auto-gc"],
	"send-email": ["sendemail-validate"],
};
const EVERY_HOOK = [
	...new Set([
		...Object.values(HOOKS).flatMap((names) => names ?? []),
		"pre-receive",
		"update",
		"post-receive",
	]),
	...["post-update", "proc-receive", "push-to-checkout", "fsmonitor-watchman"],
	...["p4-changelist", "p4-prepare-changelist", "p4-post-changelist", "p4-pre-submit"],
];
/** Hooks that decide whether a push goes ahead. */
const PUSH_GATE = ["pre-push"];

interface Setting {
	key: string;
	value: string;
	/** From the repository (or one of its worktrees) or from a file inside the workspace. */
	repo: boolean;
	/** The person's or the system's settings file, when it is inside the workspace. */
	inWorkspace?: string;
}

export type ToolGitPlan = { refusal: string } | { args: string[]; env: NodeJS.ProcessEnv };

const baseEnv = (source: Env, names: readonly string[] = GIT_ENV_NAMES): NodeJS.ProcessEnv => {
	const env = buildChildEnv(source, names) as NodeJS.ProcessEnv;
	Reflect.deleteProperty(env, "SSH_AUTH_SOCK");
	// A submodule's child git must not write its index: that would run its post-index-change hook.
	return toolShellEnv({ ...env, ...GIT_NON_INTERACTIVE_ENV, GIT_OPTIONAL_LOCKS: "0" });
};

/** For a git that must not talk to a remote: not to fetch what a partial clone lacks either. */
const offline = (env: NodeJS.ProcessEnv): NodeJS.ProcessEnv => ({
	...env,
	GIT_ALLOW_PROTOCOL: "",
	GIT_NO_LAZY_FETCH: "1",
});

/**
 * One read-only git call that runs no program from the repository. It is made outside the
 * sandbox, so it never fetches: a missing object is a failed read. Null when it failed.
 */
function read(
	cwd: string,
	args: readonly string[],
	env: NodeJS.ProcessEnv,
	config: readonly string[] = TOOL_GIT_CONFIG,
): string | null {
	const r = spawnSync(ownProgram("git", cwd), [...config, ...args], {
		cwd,
		env: { ...offline(env), PATH: outsideEnv(cwd).PATH, LC_ALL: "C" },
		encoding: "utf8",
		timeout: 5000,
		maxBuffer: 256 * 1024 * 1024,
		stdio: ["ignore", "pipe", "pipe"],
	});
	return r.error || r.status !== 0 || gitReadIncomplete(r.stderr) ? null : r.stdout;
}

/** True for a settings file the file tools can write: it, or what a link leads to, is in there. */
function writable(file: string, workspace: string): boolean {
	const real = realpathLoose(workspace);
	const inside = (f: string, root: string) => isPathWithin(f, root, process.platform);
	return inside(path.resolve(file), path.resolve(workspace)) || inside(realpathLoose(file), real);
}

/**
 * Every setting in force, included files too, with where it came from. Null when unreadable.
 * `workspace` is the folder the tools work in: for a submodule, not the submodule's own.
 */
function settings(cwd: string, env: NodeJS.ProcessEnv, workspace = cwd): Setting[] | null {
	const out = read(cwd, ["config", "--list", "--show-scope", "--show-origin", "-z"], env);
	if (out === null) return null;
	const parts = out.split("\0");
	const found: Setting[] = [];
	const seen = new Map<string, boolean>();
	for (let i = 0; i + 2 < parts.length; i += 3) {
		const [scope, origin, entry] = parts.slice(i, i + 3) as [string, string, string];
		const nl = entry.indexOf("\n");
		const local = scope === "local" || scope === "worktree";
		const file = !local && origin.startsWith("file:") ? path.resolve(cwd, origin.slice(5)) : "";
		if (file && !seen.has(file)) seen.set(file, writable(file, workspace));
		const inWorkspace = seen.get(file) ? file : undefined;
		found.push({
			key: nl < 0 ? entry : entry.slice(0, nl),
			value: nl < 0 ? "" : entry.slice(nl + 1),
			repo: local || inWorkspace !== undefined,
			inWorkspace,
		});
	}
	return found;
}

/** What the person or the model can do instead. True in each case: run_command has no agent by default. */
const NO_SANDBOX =
	"8gent has no command sandbox on this computer to hold it. Ask the person to run this git command.";
const agentHint = (verb: string) =>
	`Ask the person to run this git ${verb}. run_command could run it in the sandbox, but it has no ssh agent unless the person starts 8gent with EIGHT_SHELL_ENV_PASS=SSH_AUTH_SOCK.`;
const blocked = (verb: string, why: string, hint = "") =>
	`[BLOCKED] ${verb.startsWith("gh ") ? "" : "git "}${verb} did not run: ${why}.${hint && ` ${hint}`}`;
const namesProgram = ({ key, inWorkspace }: Setting, where: string) =>
	inWorkspace
		? `the git settings in ${inWorkspace}, a file inside this workspace, name a program (${key})`
		: `${where} own git settings name a program (${key})`;
const refuseUnread = (verb: string) =>
	blocked(verb, "this repository's git settings could not be read");

/**
 * True when the repository's core.worktree points git at another folder than the one the
 * repository is in. A submodule's core.worktree names its own folder, so it passes.
 */
function worksElsewhere(cwd: string, env: NodeJS.ProcessEnv): boolean {
	const top = read(cwd, ["rev-parse", "--show-toplevel"], env)?.replace(/\n$/, "");
	if (!top) return true;
	try {
		let dir = realpathSync(cwd);
		while (!existsSync(path.join(dir, ".git"))) {
			if (dir === path.dirname(dir)) return true;
			dir = path.dirname(dir);
		}
		return realpathSync(top) !== dir;
	} catch {
		return true;
	}
}

/**
 * The files a checkout of `target` would bring, as `ls-tree` rows: git looks at a submodule after
 * the switch, so one that only the target has counts too. A name that is no commit here may be
 * a remote's branch git would create, or a path, which brings nothing new. Null when unclear,
 * or when a partial clone has not downloaded the target's folders.
 */
function targetRows(target: string, top: string, env: NodeJS.ProcessEnv): string[] | null {
	if (target.includes("...")) return null; // "a...b" is a commit only checkout can name.
	const here = read(top, ["rev-parse", "--verify", "--quiet", target], env)?.trim();
	const refs = read(top, ["for-each-ref", "--format=%(refname)", "refs/remotes"], env);
	if (refs === null) return null;
	const trees = here ? [here] : refs.split("\n").filter((ref) => ref.endsWith(`/${target}`));
	const rows: string[] = [];
	for (const tree of trees) {
		const out = read(top, ["ls-tree", "-r", "-z", tree], env);
		if (out === null) return null;
		rows.push(...out.split("\0"));
	}
	return rows;
}

/** The first submodule setting that would run a program when git looks at that submodule. */
function submoduleRefusal(
	verb: string,
	cwd: string,
	env: NodeJS.ProcessEnv,
	hint: string,
	target?: string,
	typed?: { starts: (s: Setting) => boolean; hooks: readonly string[]; lfs: boolean },
	depth = 0,
	workspace = cwd,
): string | null {
	const top = read(cwd, ["rev-parse", "--show-toplevel"], env)?.replace(/\n$/, "");
	if (!top) return depth === 0 ? null : refuseUnread(verb); // Not a repository: git says so itself.
	const index = read(top, ["ls-files", "-s", "-z"], env);
	const coming = target === undefined ? [] : targetRows(target, top, env);
	if (coming === null)
		return blocked(
			verb,
			`what "${target}" would bring could not be read from this computer`,
			"It may not be downloaded yet. Ask the person to run it.",
		);
	if (index === null || depth > 10) return refuseUnread(verb);
	for (const entry of [...index.split("\0"), ...coming]) {
		if (!entry.startsWith("160000 ")) continue;
		const dir = path.join(top, entry.slice(entry.indexOf("\t") + 1));
		if (!existsSync(path.join(dir, ".git"))) continue;
		const all = settings(dir, env, workspace);
		if (all === null) return refuseUnread(verb);
		const hit = all.find(
			(s) =>
				s.repo &&
				(typed
					? typed.starts(s)
					: ((FILTERS.test(s.key) || (verb === "diff" && DIFFS.test(s.key))) && s.value !== "") ||
						(s.key.toLowerCase() === "core.fsmonitor" && !BOOLEAN.test(s.value))),
		);
		if (hit) return blocked(verb, namesProgram(hit, "a submodule's"), hint);
		const hook = typed && projectHooks(typed.hooks, dir, env, all, typed.lfs)[0];
		if (hook)
			return blocked(
				verb,
				`a submodule's own ${path.basename(hook)} hook would run (${hook})`,
				hint,
			);
		const nested = submoduleRefusal(verb, dir, env, hint, undefined, typed, depth + 1, workspace);
		if (nested) return nested;
	}
	return null;
}

/** One line of `git rev-parse`, as a full path. Null outside a repository. */
const repoPath = (cwd: string, env: NodeJS.ProcessEnv, ...ask: string[]): string | null => {
	// Without the switch that turns hooks off: it would answer with that, not with the real folder.
	const out = read(cwd, ["rev-parse", ...ask], env, COMMIT_GIT_CONFIG)?.replace(/\n$/, "");
	return out ? path.resolve(cwd, out) : null;
};

/** The hooks folder git uses here, and the files in it that git would run for these names. */
function hookFiles(
	wanted: readonly string[],
	cwd: string,
	env: NodeJS.ProcessEnv,
): { dir: string; files: string[] } | null {
	const dir = wanted.length > 0 ? repoPath(cwd, env, "--git-path", "hooks") : null;
	if (!dir) return null;
	const runs = (file: string): boolean => {
		try {
			return process.platform === "win32" || (statSync(file).mode & 0o111) !== 0;
		} catch {
			return false; // A dangling link: git runs nothing from it either.
		}
	};
	try {
		const files = readdirSync(dir)
			.filter((name) => wanted.includes(name.replace(/\.exe$/i, "")))
			.map((name) => path.join(dir, name))
			.filter(runs);
		return { dir, files };
	} catch {
		return null; // No hooks folder.
	}
}

/** A hook as `git lfs install` writes it (git-lfs 3), to the letter. An older one gets a question. */
const lfsHook = (name: string) =>
	`#!/bin/sh\ncommand -v git-lfs >/dev/null 2>&1 || { printf >&2 "\\n%s\\n\\n" "This repository is configured for Git LFS but 'git-lfs' was not found on your path. If you no longer wish to use Git LFS, remove this hook by deleting the '${name}' file in the hooks directory (set by 'core.hookspath'; usually '.git/hooks')."; exit 2; }\ngit lfs ${name} "$@"\n`;

/**
 * The hooks of these names that come with the project: the folder is inside it, or the
 * project's own settings point there. A folder the person keeps elsewhere is theirs.
 */
function projectHooks(
	wanted: readonly string[],
	cwd: string,
	env: NodeJS.ProcessEnv,
	all: readonly Setting[],
	lfs: boolean,
): string[] {
	const found = hookFiles(wanted, cwd, env);
	if (!found?.files.length) return [];
	const roots = [
		cwd,
		repoPath(cwd, env, "--show-toplevel"),
		repoPath(cwd, env, "--git-common-dir"),
	].filter((root): root is string => root !== null);
	const inside = (file: string) => roots.some((root) => writable(file, root));
	// A setting of the project's beats the person's.
	const pointed = all.some((s) => s.repo && s.key.toLowerCase() === "core.hookspath");
	const theirs = pointed || inside(found.dir);
	return found.files.filter((file) => {
		if (!theirs && !inside(file)) return false;
		try {
			return !(lfs && readFileSync(file, "utf8") === lfsHook(path.basename(file)));
		} catch {
			return true;
		}
	});
}

/**
 * The project's git settings and every file of its hooks folder, as one sum: a yes holds for
 * these and no others. Null when it cannot be read whole. `branch.*` is left out: a push or a
 * new branch writes it, and it names no program.
 */
function gitStateSum(cwd: string, env: NodeJS.ProcessEnv, all: readonly Setting[]): string | null {
	const sum = createHash("sha256");
	for (const s of all)
		if (s.repo && !/^branch\./i.test(s.key)) sum.update(`${s.key}\0${s.value}\0`);
	const dir = repoPath(cwd, env, "--git-path", "hooks");
	if (!dir) return sum.digest("hex");
	// husky keeps the starters in `_` and the person's own lines in the folder above.
	const top = path.basename(dir) === "_" ? path.dirname(dir) : dir;
	sum.update(`${dir}\0`);
	let left = 500;
	const walk = (at: string): void => {
		for (const entry of readdirSync(at, { withFileTypes: true }).sort((a, b) =>
			a.name < b.name ? -1 : 1,
		)) {
			if (--left < 0) throw new Error("too many files");
			const file = path.join(at, entry.name);
			sum.update(`${file}\0`);
			if (entry.isDirectory()) walk(file);
			else if (existsSync(file)) {
				const { mode } = statSync(file);
				sum.update(`${realpathSync(file)}\0${mode}\0`);
				if (statSync(file).isFile()) sum.update(readFileSync(file));
			}
		}
	};
	try {
		if (existsSync(top)) walk(top);
	} catch {
		return null;
	}
	return sum.digest("hex");
}

/** A hook a tool would have to skip: it is refused by name instead. */
function heldHook(verb: string, cwd: string, env: NodeJS.ProcessEnv): string | null {
	const wanted = verb === "commit" ? COMMIT_HOOKS : verb === "push" ? PUSH_GATE : [];
	const file = hookFiles(wanted, cwd, env)?.files[0];
	return file ? path.basename(file) : null;
}

/**
 * The person asked, in their own settings, for commits signed with an ssh key. A repository that
 * asks for it does not count: it would only be asking for the agent.
 */
function personSignsWithSsh(all: readonly Setting[]): boolean {
	const last = (key: string, from: readonly Setting[]) =>
		from.findLast((s) => s.key.toLowerCase() === key)?.value ?? "";
	const own = all.filter((s) => !s.repo);
	return (
		TRUE.test(last("commit.gpgsign", own)) &&
		last("gpg.format", own) === "ssh" &&
		last("gpg.format", all) === "ssh"
	);
}

/** Refuses a repository whose core.worktree points git at another folder. */
const elsewhereRefusal = (
	verb: string,
	all: readonly Setting[],
	cwd: string,
	env: NodeJS.ProcessEnv,
): string | null =>
	all.some((s) => s.repo && /^core\.worktree$/i.test(s.key)) && worksElsewhere(cwd, env)
		? blocked(
				verb,
				"this repository's own git settings point git at another folder (core.worktree)",
				"Ask the person to run it.",
			)
		: null;

/** Refuses the first program of these kinds the repository's own settings name. */
function programRefusal(
	verb: string,
	all: readonly Setting[],
	kinds: readonly RegExp[],
	hint: string,
): string | null {
	const hit = all.find((s) => s.repo && s.value !== "" && kinds.some((re) => re.test(s.key)));
	return hit ? blocked(verb, namesProgram(hit, "this repository's"), hint) : null;
}

const MERGING = new Set(["merge", "stash", "pull", "rebase", "cherry-pick", "revert", "am"]);

/** The kinds of setting that make this git command of the tools, with its switches, start a program. */
const kindsFor = (verb: string, remote: boolean): RegExp[] => [
	SIGNING,
	...(verb === "push" || verb === "branch" ? [] : [FILTERS]),
	...(verb === "diff" ? [DIFFS] : []),
	...(MERGING.has(verb) ? [MERGES] : []),
	...(remote ? [TRANSPORT] : []),
];

/** The tools' own git log is one line per commit, and its switches leave the signatures unread. */
const NO_PROGRAM = new Set(["log", "rev-parse"]);

const WATCH = /^core\.fsmonitor$/i;
const MESSAGE =
	/^(core\.editor|sequence\.editor|interactive\.difffilter|trailer\..+\.(command|cmd))$/i;
const REMOTE = [TRANSPORT, /^(remote\..+\.vcs|protocol\.(ext\.)?allow)$/i];
const FILES = [WATCH, FILTERS];
const SHOWN = [...FILES, DIFFS];
const WRITTEN = [...FILES, MERGES, MESSAGE];

/**
 * What a git command in a typed line can start from the settings, besides what signs and checks a
 * signature. A command that is neither here nor in STARTS_NOTHING may start any program they name.
 * typed-git.test.ts runs real git and holds both lists to what it started.
 */
const PROGRAMS: Record<string, readonly RegExp[] | undefined> = Object.assign(
	Object.create(null),
	Object.fromEntries(
		(
			[
				[
					FILES,
					"status clean ls-files describe hash-object checkout-index update-index check-ignore check-attr fsck write-tree",
				],
				[
					SHOWN,
					"diff show log whatchanged blame annotate grep cat-file reflog diff-files diff-index diff-tree range-diff format-patch shortlog cherry rev-list",
				],
				[
					WRITTEN,
					"add stage rm mv reset restore checkout switch worktree sparse-checkout read-tree apply bisect merge-tree",
				],
				[[...WRITTEN, DIFFS], "commit merge rebase cherry-pick revert am stash"],
				[[...WRITTEN, ...REMOTE], "pull"],
				[[WATCH, ...REMOTE], "fetch push ls-remote remote clone"],
				[[WATCH, MESSAGE], "tag branch notes replace config"],
				[[WATCH, /^gc\.recentobjectshook$/i, ...REMOTE], "gc prune repack maintenance"],
				[[...FILES, /^tar\..+\.command$/i, ...REMOTE], "archive"],
				[[/^(man|browser)\..+\.(cmd|path)$/i], "help"],
				[
					[],
					"ls-tree for-each-ref verify-commit verify-tag commit-tree symbolic-ref update-ref pack-refs bundle",
				],
			] as const
		).flatMap(([kinds, verbs]) => verbs.split(" ").map((verb) => [verb, kinds])),
	),
);
const STARTS_NOTHING = new Set(
	"rev-parse merge-base name-rev show-ref show-branch count-objects check-ref-format check-mailmap init version".split(
		" ",
	),
);
/** Not programs: words, places and routes. What they lead to is read by itself. */
const NO_START =
	/^(alias\..+|pager\..+|core\.(pager|hookspath|sshcommand|askpass)|include(if\..+)?\.path|init\.templatedir|url\..+|protocol\..+)$/i;
/** Only in a terminal: git asks for a pager there, and the fixed environment of a command is not. */
const IN_TERMINAL = /^(pager\..+|core\.(pager|sshcommand|askpass))$/i;

/** A git command in a typed line. */
interface Typed {
	/** In a terminal session. */
	terminal: boolean;
}

/** Whether git starts what this setting names when `verb` is typed. */
function typedStarts(verb: string, { terminal }: Typed, all: readonly Setting[]) {
	const known = PROGRAMS[verb];
	// A partial clone fetches what it lacks, whatever the command.
	const partial = all.some((s) => /^(extensions\.partialclone|remote\..*\.promisor)$/i.test(s.key));
	const kinds = known && [...known, SIGNING, ...(partial ? REMOTE : [])];
	return ({ key, value }: Setting): boolean => {
		if (terminal && IN_TERMINAL.test(key)) return !(BOOLEAN.test(value) || value === "cat");
		if (STARTS_NOTHING.has(verb) || value === "") return false;
		if (verb === UNSEEN && /^alias\./i.test(key)) return value.startsWith("!");
		if (WATCH.test(key)) return (!kinds || kinds.includes(WATCH)) && !BOOLEAN.test(value);
		if (/^protocol\.(ext\.)?allow$/i.test(key) && value.toLowerCase() !== "always") return false;
		if (kinds) return kinds.some((re) => re.test(key));
		if (key.toLowerCase() === `alias.${verb.toLowerCase()}`) return true;
		if (/^submodule\..+\.update$/i.test(key)) return value.startsWith("!");
		return (
			REMOTE.some((re) => re.test(key)) || (!NO_START.test(key) && namesGitProgram(key, value))
		);
	};
}

const isKnown = (verb: string): boolean =>
	!!PROGRAMS[verb] || !!HOOKS[verb] || STARTS_NOTHING.has(verb);

const typedHooks = (verb: string): readonly string[] =>
	STARTS_NOTHING.has(verb)
		? []
		: isKnown(verb)
			? [...new Set([...(HOOKS[verb] ?? []), ...INDEX_AND_REFS])]
			: EVERY_HOOK;

/** In a submodule: a checkout, or the merge or rebase these two can be told to do there. */
const hooksBelow = (verb: string): readonly string[] =>
	verb === "submodule" || verb === "pull" ? (HOOKS.pull as readonly string[]) : SWITCH_HOOKS;

/** What `git lfs install --local` writes, to the letter. */
const LFS_LINE =
	/^filter\.lfs\.(clean git-lfs clean -- %f|smudge git-lfs smudge (--skip )?-- %f|process git-lfs filter-process( --skip)?)$/;
/** What git-lfs starts besides: only with none of these is it the plain one. */
const LFS_ELSEWHERE =
	/^(core\.(sshcommand|askpass|gitproxy)|credential\.(.*\.)?helper|lfs\.(customtransfer|extension)\..*|lfs\.standalonetransferagent)$/i;

interface FromProject {
	/** Named in the project's git settings, as `name = value`. */
	programs: string[];
	/** Hook files that come with the project. */
	hooks: string[];
	/** What a yes holds for. Null when it cannot be read whole. */
	sum: string | null;
}

/**
 * What this project makes git start for `verb`. Null when the settings cannot be read. Git LFS as
 * it installs itself does not count when git-lfs is a program of the person's.
 */
function fromProject(verb: string, cwd: string, source: Env, typed?: Typed): FromProject | null {
	if (!typed && NO_PROGRAM.has(verb)) return { programs: [], hooks: [], sum: null };
	const env = { ...baseEnv(source), PATH: outsideProject(source.PATH ?? "", cwd) };
	const all = settings(cwd, env);
	if (all === null) return null;
	const set = all.filter((s) => s.repo && s.value !== "");
	const lfs =
		!set.some((s) => LFS_ELSEWHERE.test(s.key)) &&
		// A typed git looks for git-lfs in the person's whole PATH.
		(!typed || env.PATH === (source.PATH ?? "")) &&
		findOutside("git-lfs", cwd, env.PATH) !== null;
	// The tools' switches turn off the file watch and every hook but a commit's; a typed git has none.
	const starts = typed
		? typedStarts(verb, typed, all)
		: (s: Setting) => kindsFor(verb, false).some((re) => re.test(s.key));
	const named = set
		.filter(starts)
		.map((s) => ({ key: s.key, value: s.value }))
		.filter((s) => !(lfs && LFS_LINE.test(`${s.key} ${s.value}`)))
		.map((s) => `${s.key} = ${s.value}`);
	const below =
		verb === "branch"
			? null
			: submoduleRefusal(
					verb,
					cwd,
					env,
					"",
					undefined,
					typed && { starts, hooks: hooksBelow(verb), lfs },
				);
	const programs = below ? [...named, below] : named;
	const wanted = typed ? typedHooks(verb) : verb === "commit" ? COMMIT_HOOKS : [];
	const hooks = projectHooks(wanted, cwd, env, all, lfs);
	const some = programs.length + hooks.length > 0;
	return { programs, hooks, sum: some ? gitStateSum(cwd, env, all) : null };
}

/** All of it as text, for a caller that asks nobody: one entry is a no. Null when unreadable. */
export function projectPrograms(
	verb: string,
	cwd: string,
	source: Env = process.env,
): string[] | null {
	const found = fromProject(verb, cwd, source);
	return found && [...found.programs, ...found.hooks];
}

/** The state of the folder when a person started this run with --yes. */
let atStart: string | null = null;

/** Only for the --yes a person gives on the command line, before the first turn. */
export function letHooksSeenNowRun(cwd: string, source: Env = process.env): void {
	const env = { ...baseEnv(source), PATH: outsideProject(source.PATH ?? "", cwd) };
	const all = settings(cwd, env);
	atStart = all && gitStateSum(cwd, env, all);
}

/** What a person already said yes to while this 8gent runs. */
const agreed = new Set<string>();

/**
 * Null when git may start for this command, else the text that refuses it. A project that names
 * programs for git gets a question first, in every mode; with nobody there the answer is no.
 */
export async function projectProgramsRefusal(
	args: readonly string[],
	cwd: string,
	typed?: Typed,
): Promise<string | null> {
	const verb = args[0] as string;
	const found = fromProject(verb, cwd, process.env, typed);
	if (found === null) return refuseUnread(verb);
	const { programs, hooks, sum } = found;
	const named = [...programs, ...hooks];
	if (named.length === 0) return null;
	const key = sum && `${named.join("\n")}\n${sum}`;
	if (key && agreed.has(key)) return null;
	// --yes covers hooks that are as they were at the start, and no program the settings name.
	const sandboxed = runCommandSandboxStatus().applied;
	const byYes = programs.length === 0 && sandboxed && !forcedUnattended();
	if (byYes && sum && sum === atStart) return null;
	const what = [
		programs.length > 0 &&
			"The git settings of this project name programs that git would start now.",
		hooks.length > 0 && "Git would run hooks now. They are files that run code from this project.",
		!sandboxed && "There is no command sandbox on this computer.",
	].filter(Boolean);
	const yes = await getPermissionManager().askThisCall(
		programs.length > 0 ? "Run programs this project names" : "Run this project's hooks",
		`${what.join(" ")} They came with the folder (${cwd}), not from 8gent. Say yes only if you know them.`,
		`git ${args.join(" ")}\n${named.join("\n")}`,
	);
	if (yes) {
		// Changed while the question stood: the yes was for something else.
		const now = fromProject(verb, cwd, process.env, typed);
		if (now?.sum === sum && [...now.programs, ...now.hooks].join() === named.join()) {
			if (key) agreed.add(key);
			return null;
		}
		return blocked(verb, "the project's git settings or hooks changed while the question stood");
	}
	return programs.length > 0
		? blocked(
				verb,
				`this project's own git settings name a program git would start (${programs[0]}), and nobody said yes to it`,
				"Ask the person to run it.",
			)
		: blocked(
				verb,
				`git would run hooks that come from this project (${hooks.map((h) => path.basename(h)).join(", ")}), and nobody said yes to them`,
				"With nobody there, they run only when the person starts 8gent with --yes, and only as they were at the start. Ask the person to run it.",
			);
}

/** A word of the line as the shell reads it, or null when only the shell can tell. */
function plainWord(word: string, dir: string): string | null {
	const env: Env = { ...judgedShellEnv(), PWD: dir };
	const told = word
		.replace(/^~(?=\/|$)/, env.HOME ?? "~")
		.replace(/\$(?:\{(\w+)\}|(\w+))/g, (as, a, b) => env[a ?? b] ?? as);
	return /[$`*?[]/.test(told) ? null : told;
}

/** The word git as a program: not .git, github, git/ or a file named git.md. */
const GIT_WORD = /(?<![\w.@-])git(?:\.exe)?(?:-[\w-]+)?(?![\w@/-]|\.\w)/gi;
const gitWords = (text: string): number =>
	Math.max(...[text, text.replace(/["'\\]/g, "")].map((as) => [...as.matchAll(GIT_WORD)].length));

/**
 * Whether a git stands anywhere but in front of its own part of the line: behind a wrapper, in a
 * text for another program, or in what git is told to run. Nobody has to know which one it is.
 */
const gitElsewhere = (command: string): boolean =>
	command
		.replace(/\\\r?\n/g, "")
		.split(/&&|\|\||[;|\n]/)
		.some(
			(part) =>
				gitWords(part) >
				(/^[\s(]*(?:\w+=\S*\s+)*(?:[\w./~-]*\/)?git(?:\.exe|-[\w-]+)?(?=\s|\)|$)/i.test(part)
					? 1
					: 0),
		);

/** Stands for the command of such a git: any program or hook the project names counts for it. */
const UNSEEN = "(somewhere in this line)";

/**
 * The same question for the git commands in a line typed for a shell: run_command, a command in the
 * background, and a line in a terminal session. The line may go to another folder first, or name
 * another repository, so each git command is asked about in every folder the line names.
 *
 * A script or a build that calls git is not seen here: only what the line itself says.
 */
export async function typedGitRefusal(
	command: string,
	cwd: string,
	typed: Typed = { terminal: false },
	depth = 0,
): Promise<string | null> {
	const argvs = readableArgvs(command);
	const names = argvs.map((argv) => path.basename(argv[0] ?? "").replace(/\.exe$/i, ""));
	const unseen = gitElsewhere(command);
	if (!unseen && !names.some((name) => /^git(-.+)?$/i.test(name))) return null;
	const dirs = new Set([cwd]);
	const enter = (word: string | undefined) => {
		for (const dir of [...dirs].slice(0, 20)) {
			const to = plainWord(word ?? "~", dir);
			if (to !== null) dirs.add(path.resolve(dir, to));
		}
	};
	for (const [i, argv] of argvs.entries())
		if (/^(cd|pushd)$/.test(names[i] as string)) enter(argv.slice(1).find((w) => !/^-./.test(w)));
	for (const [, set] of command.matchAll(/\bGIT_(?:DIR|COMMON_DIR)=["']?([^\s"';&|)]+)/g))
		enter(set);
	if (unseen) {
		for (const [, to] of command.matchAll(
			/(?:\b(?:cd|pushd)\s+|\s-C\s*|--git-dir[=\s]\s*)["']?([^\s"';&|)]+)/g,
		))
			enter(to);
		for (const dir of dirs) {
			const refusal =
				existsSync(dir) && (await projectProgramsRefusal([UNSEEN], dir, { terminal: true }));
			if (refusal) return refusal;
		}
		return null;
	}
	for (const [i, argv] of argvs.entries()) {
		const name = names[i] as string;
		if (!/^git(-.+)?$/i.test(name)) continue;
		const words = name.includes("-") ? [name.slice(4), ...argv.slice(1)] : argv.slice(1);
		for (const dir of dirs) {
			const refusal = await typedVerbRefusal(words, dir, typed, depth);
			if (refusal) return refusal;
		}
	}
	return null;
}

/** For the words after `git`. */
async function typedVerbRefusal(
	words: readonly string[],
	cwd: string,
	typed: Typed,
	depth: number,
): Promise<string | null> {
	let dir = cwd;
	let store: string | undefined;
	let at = 0;
	for (; words[at]?.startsWith("-"); at++) {
		const word = words[at] as string;
		const value = plainWord(words[at + 1] ?? "", dir) ?? "";
		if (word === "-C") dir = path.resolve(dir, value);
		if (word === "--git-dir") store = value;
		if (word.startsWith("--git-dir="))
			store = plainWord(word.slice("--git-dir=".length), dir) ?? "";
		if (/^(-C|-c|--git-dir|--work-tree|--namespace|--config-env|--attr-source)$/.test(word)) at++;
	}
	if (store !== undefined) dir = path.resolve(dir, store);
	const verb = words[at];
	if (!verb || !existsSync(dir)) return null;
	if (!isKnown(verb) && depth < 10) {
		// A word the person gave a meaning of their own is judged by that meaning.
		const all = settings(dir, baseEnv(process.env));
		if (all === null) return refuseUnread(verb);
		const alias = all.findLast((s) => s.key.toLowerCase() === `alias.${verb.toLowerCase()}`);
		if (alias && !alias.repo) {
			const line = alias.value.startsWith("!") ? alias.value.slice(1) : `git ${alias.value}`;
			return typedGitRefusal(line, dir, typed, depth + 1);
		}
	}
	return projectProgramsRefusal(words.slice(at), dir, typed);
}

/** TOOL_GIT_CONFIG as environment, for a git some other program starts. It beats every file too. */
const TOOL_GIT_CONFIG_ENV: NodeJS.ProcessEnv = (() => {
	const pairs = TOOL_GIT_CONFIG.filter((word) => word !== "-c");
	const env: Record<string, string> = { GIT_CONFIG_COUNT: String(pairs.length) };
	for (const [i, pair] of pairs.entries()) {
		const eq = pair.indexOf("=");
		env[`GIT_CONFIG_KEY_${i}`] = pair.slice(0, eq);
		env[`GIT_CONFIG_VALUE_${i}`] = pair.slice(eq + 1);
	}
	return env as NodeJS.ProcessEnv;
})();

/**
 * What to start for one gh tool call, or why not. gh runs `git status` and other reads in the
 * repository, and that git gets the GitHub token with the rest of gh's environment. So nothing
 * the repository names may run there, sandbox or not. gh talks to GitHub itself: its git
 * reaches no remote, and a branch that is not pushed yet is pushed with git_push first.
 */
export function planToolGh(
	args: readonly string[],
	cwd: string,
	source: Env = process.env,
): ToolGitPlan {
	const verb = `gh ${args.slice(0, 2).join(" ")}`;
	const env = baseEnv(source);
	const hint = `It would run next to the GitHub token. Ask the person to run this ${verb}.`;
	const all = settings(cwd, env);
	const refusal =
		all === null
			? refuseUnread(verb)
			: (elsewhereRefusal(verb, all, cwd, env) ??
				programRefusal(verb, all, [FILTERS, SIGNING], hint) ??
				submoduleRefusal(verb, cwd, env, hint));
	if (refusal) return { refusal };
	return {
		args: [...args],
		env: {
			...offline(baseEnv(source, [...GIT_ENV_NAMES, ...GH_ENV_NAMES])),
			// gh finds its git there, and that git holds the token.
			PATH: outsideProject(source.PATH ?? "", cwd),
			...TOOL_GIT_CONFIG_ENV,
			GH_PROMPT_DISABLED: "1",
		},
	};
}

/**
 * What to start for one git tool call, or why not. `args` is the subcommand and its arguments,
 * built by the tool; the first one is the verb. `sandboxed` says whether the caller's start of
 * git will be inside the OS sandbox (wrapRunCommandArgv).
 */
export function planToolGit(
	args: readonly string[],
	cwd: string,
	source: Env = process.env,
	sandboxed: boolean = runCommandSandboxStatus().applied,
): ToolGitPlan {
	const verb = args[0] as string;
	const theirs = baseEnv(source);
	// git finds ssh, the password helper and the signing program there.
	const env: NodeJS.ProcessEnv = { ...theirs, PATH: outsideProject(source.PATH ?? "", cwd) };
	const argv = [...TOOL_GIT_CONFIG, ...args];
	const noTransport = offline(env);
	if (NO_PROGRAM.has(verb)) return { args: argv, env: noTransport };

	const all = settings(cwd, env);
	if (all === null) return { refusal: refuseUnread(verb) };
	const has = (re: RegExp) => all.some((s) => re.test(s.key));
	const elsewhere = elsewhereRefusal(verb, all, cwd, env);
	if (elsewhere) return { refusal: elsewhere };

	// A partial clone fetches missing files on checkout; nothing else here but push talks to a remote.
	const remote =
		verb === "push" ||
		(verb === "checkout" && has(/^(extensions\.partialclone|remote\..*\.promisor)$/i));
	const signs = verb === "commit" && !!source.SSH_AUTH_SOCK && personSignsWithSsh(all);
	const agent = remote || signs;
	if (sandboxed && !agent) {
		// A program the repository names has had its yes (projectProgramsRefusal). It gets no agent.
		if (verb !== "commit") return { args: argv, env: noTransport };
		// Its hooks see PATH as the person set it, unless git-lfs would be looked for there without
		// a question.
		const unasked = (lfs: boolean) => projectHooks(COMMIT_HOOKS, cwd, env, all, lfs).length;
		const filtered =
			all.some((s) => s.repo && FILTERS.test(s.key)) || (unasked(true) === 0 && unasked(false) > 0);
		return { args: [...COMMIT_GIT_CONFIG, ...args], env: filtered ? noTransport : offline(theirs) };
	}

	const hint = sandboxed ? agentHint(verb) : NO_SANDBOX;
	const program = programRefusal(verb, all, kindsFor(verb, remote), hint);
	if (program) return { refusal: program };
	const route =
		remote &&
		all.find(
			(s) =>
				s.repo &&
				HTTPS_ROUTE.test(s.key) &&
				(/sslverify$/i.test(s.key) ? !TRUE.test(s.value) : s.value !== ""),
		);
	if (route)
		return {
			refusal: blocked(
				verb,
				`${route.inWorkspace ? `the git settings in ${route.inWorkspace}, a file inside this workspace,` : "this repository's own git settings"} change how the remote is reached (${route.key})`,
				route.inWorkspace
					? "Ask the person to run it."
					: "If the person wants that, they can put it in their own git settings (git config --global).",
			),
		};

	const target = verb === "checkout" && args.length === 2 ? args[1] : undefined;
	const submodule = verb === "push" ? null : submoduleRefusal(verb, cwd, env, hint, target);
	if (submodule) return { refusal: submodule };

	const hook = heldHook(verb, cwd, env);
	if (hook)
		return {
			refusal: blocked(
				verb,
				`a ${hook} hook is set up here, and this tool neither runs it ${sandboxed ? "with the person's ssh agent" : "outside a sandbox"} nor skips it`,
				hint,
			),
		};

	if (source.SSH_AUTH_SOCK && agent) {
		env.SSH_AUTH_SOCK = source.SSH_AUTH_SOCK;
		noTransport.SSH_AUTH_SOCK = source.SSH_AUTH_SOCK;
	}
	return { args: argv, env: remote ? env : noTransport };
}

/** `git add` arguments from the tool's space-separated text: four plain switches, then paths. */
export function gitAddArgs(files: string): string[] | { refusal: string } {
	const words = files.split(/\s+/).filter(Boolean);
	const all = ["-A", "--all", "-u", "--update"];
	const odd = words.find((w) => w.startsWith("-") && w !== "--" && !all.includes(w));
	if (odd) return { refusal: `[BLOCKED] git_add takes paths, not the option ${odd}.` };
	const paths = words.filter((w) => !w.startsWith("-"));
	const switches = words.filter((w) => all.includes(w));
	return ["add", ...switches, "--", ...(paths.length || switches.length ? paths : ["."])];
}
