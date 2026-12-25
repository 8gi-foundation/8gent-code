/**
 * The git tools (git_add, git_commit, git_checkout, git_push and the two readers) run git in a
 * repository the model can write to, so its own settings and hooks are the model's too (#93).
 * Two things hold them:
 *
 * 1. The caller starts git inside run_command's OS sandbox, as the native git tools do. That
 *    also holds what no check made beforehand can see: a setting rewritten between the check
 *    and the start. A program the repository names is then no more than a run_command.
 * 2. These switches, sandbox or not (command line beats every settings file):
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
 * tools can write it: it then counts as the repository's (#212). A gate hook (pre-commit,
 * pre-push) is never skipped: it runs in the sandbox, or the tool refuses.
 *
 * gh starts git by itself, next to the GitHub token. planToolGh hands that git the same switches
 * through the environment, no way to reach a remote, and refuses what a switch cannot turn off.
 */

import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, realpathSync, statSync } from "node:fs";
import * as path from "node:path";
import { gitReadIncomplete } from "../../core/git-read";
import { isPathWithin } from "../../core/path-within";
import { toolShellEnv } from "../../permissions/nested-guard";
import { realpathLoose, runCommandSandboxStatus } from "../../permissions/run-command-sandbox";
import { GH_ENV_NAMES, GIT_ENV_NAMES, GIT_NON_INTERACTIVE_ENV, buildChildEnv } from "./child-env";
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

/** Hooks that decide whether the action goes ahead, by git verb. */
const GATE_HOOKS: Record<string, readonly string[]> = {
	commit: ["pre-commit", "prepare-commit-msg", "commit-msg"],
	push: ["pre-push"],
};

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
	const r = spawnSync("git", [...config, ...args], {
		cwd,
		env: { ...offline(env), LC_ALL: "C" },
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
				(((FILTERS.test(s.key) || (verb === "diff" && DIFFS.test(s.key))) && s.value !== "") ||
					(s.key.toLowerCase() === "core.fsmonitor" && !BOOLEAN.test(s.value))),
		);
		if (hit) return blocked(verb, namesProgram(hit, "a submodule's"), hint);
		const nested = submoduleRefusal(verb, dir, env, hint, undefined, depth + 1, workspace);
		if (nested) return nested;
	}
	return null;
}

/** A gate hook this verb would run, or null. */
function gateHook(verb: string, cwd: string, env: NodeJS.ProcessEnv): string | null {
	const wanted = GATE_HOOKS[verb];
	// Without the switch that turns hooks off: it would answer with that, not with the real folder.
	const dir =
		wanted &&
		read(cwd, ["rev-parse", "--git-path", "hooks"], env, COMMIT_GIT_CONFIG)?.replace(/\n$/, "");
	if (!wanted || !dir) return null;
	const abs = path.resolve(cwd, dir);
	try {
		return (
			readdirSync(abs).find((name) => {
				const hook = name.replace(/\.exe$/i, "");
				if (!wanted.includes(hook)) return false;
				return process.platform === "win32" || (statSync(path.join(abs, name)).mode & 0o111) !== 0;
			}) ?? null
		);
	} catch {
		return null; // No hooks folder, or a dangling link: git runs nothing from it either.
	}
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
	const env = baseEnv(source);
	const argv = [...TOOL_GIT_CONFIG, ...args];
	const noTransport = offline(env);
	if (verb === "log" || verb === "branch" || verb === "rev-parse")
		return { args: argv, env: noTransport };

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
		// The repository's programs may run: the sandbox holds them, and they get no agent.
		if (verb !== "commit") return { args: argv, env: noTransport };
		return { args: [...COMMIT_GIT_CONFIG, ...args], env: noTransport };
	}

	const hint = sandboxed ? agentHint(verb) : NO_SANDBOX;
	const refused = [
		SIGNING,
		...(verb === "push" ? [] : [FILTERS]),
		...(verb === "diff" ? [DIFFS] : []),
		...(verb === "merge" || verb === "stash" ? [MERGES] : []),
		...(remote ? [TRANSPORT] : []),
	];
	const program = programRefusal(verb, all, refused, hint);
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

	const hook = gateHook(verb, cwd, env);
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
