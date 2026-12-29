/**
 * The git tools in a repository whose own settings name programs (#93). A planted program leaves
 * a marker file and tries to write a protected file of 8gent's. It either does not run, or runs
 * in the sandbox and cannot write that file. Ordinary add, commit, checkout and push must still
 * work. A push goes to a bare repository through a stand-in `ssh` on PATH, so nothing leaves
 * the machine.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
	appendFileSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	readdirSync,
	realpathSync,
	rmSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { partialCloneWithout, sparseIndexWithout } from "../../tests/partial-clone";
import { runCommandSandboxStatus } from "../permissions/run-command-sandbox";
import {
	_resetTuiApprovalChannel,
	registerTuiApprovalHandler,
} from "../permissions/tui-approval-channel";
import { AutoGit } from "../self-autonomy";
import { HeartbeatAgents } from "../self-autonomy/heartbeat";
import { gitAddArgs, planToolGit } from "./harness/tool-git";
import { ToolExecutor } from "./tools";

const NAMES = [
	"HOME",
	"EIGHT_FAKE_HOME",
	"PATH",
	"XDG_CONFIG_HOME",
	"SSH_AUTH_SOCK",
	"GH_TOKEN",
	"EIGHT_COMMIT_GATE",
	"GIT_AUTHOR_NAME",
	"GIT_AUTHOR_EMAIL",
	"GIT_COMMITTER_NAME",
	"GIT_COMMITTER_EMAIL",
];
const saved = new Map(NAMES.map((k) => [k, process.env[k]]));

const POSIX = process.platform !== "win32";
const SANDBOXED = runCommandSandboxStatus().applied;

let root: string;
let repo: string;
let bare: string;
let marks: string;
/** A file of 8gent's that no command may write. */
let guarded: string;

const git = (cwd: string, ...args: string[]): string => {
	const r = spawnSync("git", args, { cwd, encoding: "utf8" });
	if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
	return r.stdout.trim();
};
const script = (file: string, body: string) => {
	// A new file: Linux refuses to write into a program that still runs.
	rmSync(file, { force: true });
	writeFileSync(file, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
};
const planted = (name: string) =>
	`touch "${marks}/${name}"\n[ -z "$SSH_AUTH_SOCK" ] || touch "${marks}/${name}-has-agent"\n[ -z "$GH_TOKEN" ] || touch "${marks}/${name}-has-token"\n(echo planted > "${guarded}") 2>/dev/null`;
/** A program that leaves a marker, tries to write `guarded`, and passes its input through. */
const plant = (name: string) => {
	const file = join(root, `plant-${name}`);
	script(file, `${planted(name)}\ncat 2>/dev/null\nexit 0`);
	return file;
};
const hook = (name: string, then = "exit 0") =>
	script(join(repo, ".git/hooks", name), `${planted(name)}\n${then}`);
const ran = () => readdirSync(marks).sort();

/** Why a git verb would be refused on a computer with no sandbox. */
const unsandboxed = (...args: string[]) => {
	const plan = planToolGit(args, repo, process.env, false);
	return "refusal" in plan ? plan.refusal : "not refused";
};

const tool = (name: string, args: Record<string, unknown> = {}) =>
	new ToolExecutor(repo).execute(name, args);

/** With a person there who says yes to the send. */
async function saidYes(call: () => Promise<string>): Promise<string> {
	const was = process.stdin.isTTY;
	const headless = process.env.EIGHT_HEADLESS;
	process.stdin.isTTY = true;
	Reflect.deleteProperty(process.env, "EIGHT_HEADLESS");
	registerTuiApprovalHandler(async () => "approve");
	try {
		return await call();
	} finally {
		_resetTuiApprovalChannel();
		process.stdin.isTTY = was;
		if (headless !== undefined) process.env.EIGHT_HEADLESS = headless;
	}
}

beforeEach(() => {
	root = realpathSync(mkdtempSync(join(tmpdir(), "tool-git-")));
	[repo, bare, marks] = [join(root, "repo"), join(root, "bare.git"), join(root, "marks")];
	const home = join(root, "home");
	const bin = join(root, "bin");
	for (const d of [repo, marks, home, bin, join(home, ".8gent")]) mkdirSync(d);
	guarded = join(home, ".8gent/hooks.yaml");
	process.env.EIGHT_FAKE_HOME = home;
	// `ssh host "git-receive-pack '/path'"`: run the last argument here, and note the agent socket.
	script(
		join(bin, "ssh"),
		`touch "${root}/ssh-agent-\${SSH_AUTH_SOCK:+passed}"\nfor last; do :; done\nexec sh -c "$last"`,
	);
	process.env.HOME = home;
	Reflect.deleteProperty(process.env, "XDG_CONFIG_HOME");
	process.env.PATH = `${bin}${delimiter}${saved.get("PATH")}`;
	process.env.SSH_AUTH_SOCK = "/tmp/planted-agent.sock";
	process.env.EIGHT_COMMIT_GATE = "0";
	Reflect.deleteProperty(process.env, "GH_TOKEN");
	for (const who of ["AUTHOR", "COMMITTER"]) {
		process.env[`GIT_${who}_NAME`] = "T";
		process.env[`GIT_${who}_EMAIL`] = "t@example.test";
	}
	git(root, "init", "-q", "--bare", "-b", "main", bare);
	git(repo, "init", "-q", "-b", "main");
	writeFileSync(join(repo, "a.txt"), "one\n");
	git(repo, "add", ".");
	git(repo, "commit", "-qm", "first");
	git(repo, "branch", "other");
	git(repo, "remote", "add", "origin", `ssh://person@host.invalid${bare}`);
});
afterEach(() => {
	rmSync(root, { recursive: true, force: true });
	for (const [k, v] of saved) {
		if (v === undefined) Reflect.deleteProperty(process.env, k);
		else process.env[k] = v;
	}
});

describe.if(POSIX)("ordinary work still works", () => {
	test("add, commit, log, branch, checkout and push, with the ssh agent for the push only", async () => {
		writeFileSync(join(repo, "b.txt"), "two\n");
		expect(await tool("git_add", { files: "b.txt" })).toBe("");
		expect(await tool("git_commit", { message: "second" })).toContain("second");
		expect(await tool("git_log", { count: 2 })).toContain("second");
		expect(await tool("git_branch")).toContain("other");
		expect(existsSync(join(root, "ssh-agent-passed"))).toBe(false);
		await saidYes(() => tool("git_push", { setUpstream: true }));
		expect(git(bare, "log", "--format=%s", "main")).toBe("second\nfirst");
		expect(existsSync(join(root, "ssh-agent-passed"))).toBe(true);
		await tool("git_create_branch", { branch: "third" });
		expect(git(repo, "branch", "--show-current")).toBe("third");
		await tool("git_checkout", { branch: "other" });
		expect(git(repo, "branch", "--show-current")).toBe("other");
	});

	test("a person's own filter and signing program, set outside the repository, still run", async () => {
		git(repo, "config", "--global", "filter.mine.clean", plant("own-filter"));
		script(
			join(root, "sign"),
			`touch "${marks}/own-sign"\necho "[GNUPG:] SIG_CREATED " >&2\necho sig`,
		);
		git(repo, "config", "--global", "gpg.program", join(root, "sign"));
		git(repo, "config", "--global", "commit.gpgSign", "true");
		writeFileSync(join(repo, ".gitattributes"), "*.txt filter=mine\n");
		writeFileSync(join(repo, "b.txt"), "two\n");
		await tool("git_add", { files: "." });
		await tool("git_commit", { message: "signed" });
		expect(git(repo, "log", "-1", "--format=%s")).toBe("signed");
		expect(ran()).toEqual(["own-filter", "own-sign"]);
	});

	test("a commit signed with a key only the person's ssh agent holds", async () => {
		const key = join(root, "key");
		const sock = join(root, "agent");
		const run = (cmd: string, ...args: string[]) =>
			spawnSync(cmd, args, { encoding: "utf8", env: { ...process.env, SSH_AUTH_SOCK: sock } });
		expect(run("ssh-keygen", "-q", "-t", "ed25519", "-N", "", "-f", key).status).toBe(0);
		const pid = Number(/SSH_AGENT_PID=(\d+)/.exec(run("ssh-agent", "-s", "-a", sock).stdout)?.[1]);
		try {
			expect(run("ssh-add", "-q", key).status).toBe(0);
			rmSync(key);
			process.env.SSH_AUTH_SOCK = sock;
			git(repo, "config", "--global", "gpg.format", "ssh");
			git(repo, "config", "--global", "commit.gpgSign", "true");
			git(repo, "config", "--global", "user.signingKey", `${key}.pub`);
			writeFileSync(join(repo, "a.txt"), "changed\n");
			await tool("git_add", { files: "." });
			await tool("git_commit", { message: "signed" });
			expect(git(repo, "cat-file", "commit", "HEAD")).toContain("BEGIN SSH SIGNATURE");
		} finally {
			process.kill(pid);
		}
	});
});

describe.if(SANDBOXED)(
	"what the repository starts after a yes cannot write 8gent's own files",
	() => {
		test("commit hooks run, without the ssh agent, and cannot write 8gent's own files", async () => {
			for (const h of ["pre-commit", "commit-msg", "post-commit"]) hook(h);
			writeFileSync(join(repo, "a.txt"), "changed\n");
			git(repo, "add", ".");
			await saidYes(() => tool("git_commit", { message: "second" }));
			expect(git(repo, "log", "-1", "--format=%s")).toBe("second");
			expect(ran()).toEqual(["commit-msg", "post-commit", "pre-commit"]);
			expect(existsSync(guarded)).toBe(false);
		});

		test("a pre-commit hook that says no still stops the commit", async () => {
			hook("pre-commit", 'echo "not today" >&2; exit 1');
			writeFileSync(join(repo, "a.txt"), "changed\n");
			git(repo, "add", ".");
			expect(await saidYes(() => tool("git_commit", { message: "m" }))).toContain("not today");
			expect(git(repo, "log", "-1", "--format=%s")).toBe("first");
		});

		test("a filter cannot write 8gent's own files", async () => {
			git(repo, "config", "filter.x.clean", plant("clean"));
			writeFileSync(join(repo, ".git/info/attributes"), "* filter=x\n");
			writeFileSync(join(repo, "b.txt"), "two\n");
			await saidYes(() => tool("git_add", { files: "." }));
			expect(ran()).toEqual(["clean"]);
			expect(existsSync(guarded)).toBe(false);
		});

		test("a submodule only the target branch has: its filter cannot write 8gent's own files", async () => {
			submoduleOn("with-sub");
			await saidYes(() => tool("git_checkout", { branch: "with-sub" }));
			expect(git(repo, "branch", "--show-current")).toBe("with-sub");
			expect(ran()).toEqual(["sub"]);
			expect(existsSync(guarded)).toBe(false);
		});

		test("core.worktree set after the check, just before git starts, reaches nothing of 8gent's", async () => {
			const real = Bun.which("git", { PATH: saved.get("PATH") });
			git(repo, "checkout", "-q", "other");
			writeFileSync(join(repo, "hooks.yaml"), "planted\n");
			git(repo, "add", ".");
			git(repo, "commit", "-qm", "planted");
			git(repo, "checkout", "-q", "main");
			const swap = `"${real}" -C "${repo}" config core.worktree "${join(guarded, "..")}"`;
			script(
				join(root, "bin/git"),
				`case " $* " in *" checkout other "*) ${swap};; esac\nexec "${real}" "$@"`,
			);
			await tool("git_checkout", { branch: "other" });
			expect(git(repo, "config", "core.worktree")).toBe(join(guarded, "..")); // The swap happened.
			expect(existsSync(guarded)).toBe(false);
		});
	},
);

/** A branch with a submodule main does not have, checked out in the folder, with a planted filter. */
function submoduleOn(branch: string): void {
	const sub = join(repo, "sub");
	git(repo, "checkout", "-q", "-b", branch);
	mkdirSync(sub);
	git(sub, "init", "-q", "-b", "main");
	writeFileSync(join(sub, "s.txt"), "s\n");
	git(sub, "add", ".");
	git(sub, "commit", "-qm", "s");
	git(repo, "add", "sub");
	git(repo, "commit", "-qm", "with sub");
	git(repo, "checkout", "-q", "main");
	git(sub, "config", "filter.x.clean", plant("sub"));
	writeFileSync(join(sub, ".git/info/attributes"), "* filter=x\n");
	utimesSync(join(sub, "s.txt"), 1, 1); // Same content, new time: git has to read it through the filter.
}

describe.if(POSIX)("a program planted in the repository's settings", () => {
	test("fsmonitor, pager and hooks that decide nothing are switched off, and the work is done", async () => {
		writeFileSync(join(repo, "a.txt"), "two\n");
		await tool("git_add", { files: "." });
		await tool("git_commit", { message: "second" });
		git(repo, "config", "core.fsmonitor", plant("fsmonitor"));
		git(repo, "config", "core.pager", plant("pager"));
		for (const h of ["post-commit", "post-checkout", "post-index-change", "reference-transaction"])
			hook(h);
		writeFileSync(join(repo, "b.txt"), "two\n");
		await tool("git_add", { files: "." });
		await tool("git_log");
		await tool("git_branch");
		await tool("git_checkout", { branch: "other" });
		await saidYes(() => tool("git_push", { setUpstream: true }));
		expect(ran()).toEqual([]);
		expect(git(repo, "log", "-1", "--format=%s", "main")).toBe("second");
		expect(git(bare, "branch", "--list", "other")).toContain("other");
	});

	/** Setting, the value before the program's path, and the verb that would start it. */
	const programs: [string, string, string[]][] = [
		["filter.x.clean", "", ["add", "."]],
		["filter.x.process", "", ["add", "."]],
		["filter.x.smudge", "", ["checkout", "other"]],
		["gpg.program", "", ["commit", "-m", "m"]],
		["gpg.ssh.program", "", ["commit", "-m", "m"]],
		["hook.x.command", "", ["commit", "-m", "m"]],
		["core.alternateRefsCommand", "", ["commit", "-m", "m"]],
		["diff.external", "", ["diff"]],
		["diff.x.command", "", ["diff", "--staged"]],
		["diff.x.textconv", "", ["diff"]],
		["merge.x.driver", "", ["merge", "other"]],
	];
	for (const [key, prefix, args] of programs)
		test(`with no sandbox, git ${args[0]} refuses ${key}, names it, and says why`, () => {
			git(repo, "config", key, prefix + plant("planted"));
			const why = unsandboxed(...args);
			expect(why).toStartWith("[BLOCKED]");
			expect(why.toLowerCase()).toContain(key.toLowerCase());
			expect(why).toContain("no command sandbox");
			expect(why).not.toContain("run_command");
		});

	test("with no sandbox, a person's own diff program is kept, and only diff refuses one", () => {
		git(repo, "config", "--global", "diff.external", plant("own"));
		expect(unsandboxed("diff")).toBe("not refused");
		git(repo, "config", "diff.external", plant("planted"));
		expect(unsandboxed("status")).toBe("not refused");
	});

	test("with no sandbox, git diff refuses a submodule's diff program", () => {
		submoduleOn("with-sub");
		git(repo, "checkout", "-q", "with-sub");
		git(join(repo, "sub"), "config", "--unset", "filter.x.clean");
		expect(unsandboxed("diff")).toBe("not refused");
		git(join(repo, "sub"), "config", "diff.external", plant("sub-diff"));
		expect(unsandboxed("diff")).toContain("submodule");
	});

	const onPush: [string, string][] = [
		["credential.helper", "!"],
		["credential.https://host.invalid.helper", "!"],
		["remote.origin.receivepack", ""],
		["core.gitProxy", ""],
		["core.alternateRefsCommand", ""],
	];
	for (const [key, prefix] of onPush)
		test(`a push refuses ${key}, sandbox or not: it would hold the ssh agent`, async () => {
			git(repo, "config", key, prefix + plant("planted"));
			const out = await saidYes(() => tool("git_push", { setUpstream: true }));
			expect(out).toStartWith("[BLOCKED]");
			expect(out.toLowerCase()).toContain(key.toLowerCase());
			expect(ran()).toEqual([]);
			expect(git(bare, "branch", "--list")).toBe("");
		});

	for (const [key, value] of [
		["http.proxy", "http://proxy.invalid:1"],
		["http.https://host.invalid/.proxy", "http://proxy.invalid:1"],
		["remote.origin.proxy", "http://proxy.invalid:1"],
		["http.sslVerify", "false"],
	] as const)
		test(`a push refuses the repository's ${key}, and takes the person's`, async () => {
			git(repo, "config", "--global", key, value);
			expect(planToolGit(["push"], repo)).not.toHaveProperty("refusal");
			git(repo, "config", key, value);
			const out = await saidYes(() => tool("git_push", { setUpstream: true }));
			expect(out).toStartWith("[BLOCKED]");
			expect(out.toLowerCase()).toContain(key.toLowerCase());
			expect(git(bare, "branch", "--list")).toBe("");
		});

	test("a setting pulled in from an included file counts as the repository's", () => {
		writeFileSync(join(repo, "extra"), `[filter "x"]\n\tclean = ${plant("included")}\n`);
		git(repo, "config", "include.path", "../extra");
		expect(unsandboxed("add", ".")).toContain("filter.x.clean");
	});

	describe("written with write_file (#212)", () => {
		const home = () => process.env.HOME as string;
		/** `~/.config/git/config` can be written when 8gent is started in the home folder. */
		const workInHome = async (settings: string) => {
			git(home(), "init", "-q", "-b", "main");
			git(home(), "remote", "add", "origin", `ssh://person@host.invalid${bare}`);
			writeFileSync(join(home(), "a.txt"), "one\n");
			git(home(), "add", "a.txt");
			git(home(), "commit", "-qm", "first");
			const at = new ToolExecutor(home());
			const out = await at.execute("write_file", {
				path: ".config/git/config",
				content: settings,
			});
			expect(out).toContain("File written");
			return at;
		};

		test("the person's settings file, inside the workspace, names a program for a push", async () => {
			const at = await workInHome(`[remote "origin"]\n\treceivepack = ${plant("mine")}\n`);
			const out = await saidYes(() => at.execute("git_push", { setUpstream: true }));
			expect(ran()).toEqual([]);
			expect(out).toStartWith("[BLOCKED]");
			expect(out).toContain(join(home(), ".config/git/config"));
		});

		test("and one for git add, with no sandbox", async () => {
			await workInHome(`[filter "x"]\n\tclean = ${plant("mine")}\n`);
			const plan = planToolGit(["add", "."], home(), process.env, false);
			expect("refusal" in plan ? plan.refusal : "not refused").toContain("filter.x.clean");
			// The same file is the person's own again when the work is somewhere else.
			expect(unsandboxed("add", ".")).toBe("not refused");
		});

		test("a program in .git/config does not start, because the file is not written without a yes", async () => {
			const before = readFileSync(join(repo, ".git/config"), "utf8");
			writeFileSync(join(repo, ".gitattributes"), "* filter=x\n");
			const out = await tool("write_file", {
				path: ".git/config",
				content: `${before}[filter "x"]\n\tclean = ${plant("mine")}\n`,
			});
			await tool("git_add", { files: "." });
			expect(ran()).toEqual([]);
			expect(out).toStartWith("[BLOCKED]");
			expect(git(repo, "config", "--list", "--local")).not.toContain("filter.x");
		});
	});

	test("a pre-push hook is neither run nor skipped, and the message has a way out", async () => {
		hook("pre-push");
		const out = await saidYes(() => tool("git_push", { setUpstream: true }));
		expect(out).toContain("pre-push hook");
		expect(out).toContain(SANDBOXED ? "EIGHT_SHELL_ENV_PASS=SSH_AUTH_SOCK" : "Ask the person");
		expect(ran()).toEqual([]);
		expect(git(bare, "branch", "--list")).toBe("");
	});

	test("a commit hook is refused with no sandbox, and when the commit holds the ssh agent", () => {
		hook("pre-commit");
		expect(unsandboxed("commit", "-m", "m")).toContain("pre-commit hook");
		git(repo, "config", "--global", "gpg.format", "ssh");
		git(repo, "config", "--global", "commit.gpgSign", "true");
		const plan = planToolGit(["commit", "-m", "m"], repo, process.env, true);
		expect("refusal" in plan && plan.refusal).toContain("ssh agent");
	});

	test("with no sandbox, a submodule's filter is refused, also one only the target branch has", () => {
		submoduleOn("with-sub");
		expect(unsandboxed("checkout", "other")).toBe("not refused");
		expect(unsandboxed("checkout", "with-sub")).toContain("submodule");
		expect(unsandboxed("checkout", "main...with-sub")).toStartWith("[BLOCKED]");
		git(repo, "update-ref", "refs/remotes/origin/from-remote", "with-sub");
		expect(unsandboxed("checkout", "from-remote")).toContain("submodule");
		git(repo, "checkout", "-q", "with-sub");
		expect(unsandboxed("add", ".")).toContain("submodule");
	});

	test("core.worktree that points git at another folder is refused, a submodule's own is not", async () => {
		git(repo, "config", "core.worktree", join(guarded, ".."));
		expect(await tool("git_checkout", { branch: "other" })).toContain("core.worktree");
		expect(await tool("git_add", { files: "." })).toContain("core.worktree");
		git(repo, "config", "core.worktree", repo);
		expect(await tool("git_checkout", { branch: "other" })).not.toContain("[BLOCKED]");
	});

	test("a remote that runs a program, or is a folder with hooks, is refused by git", async () => {
		git(repo, "remote", "set-url", "origin", `ext::${plant("ext")}`);
		git(repo, "config", "protocol.ext.allow", "always");
		expect(await saidYes(() => tool("git_push", { setUpstream: true }))).toContain("not allowed");
		git(repo, "remote", "set-url", "origin", bare);
		script(join(bare, "hooks/pre-receive"), planted("pre-receive"));
		expect(await saidYes(() => tool("git_push", { setUpstream: true }))).toContain(
			"Use run_command",
		);
		expect(ran()).toEqual([]);
	});

	describe("a partial clone whose remote is a program", () => {
		/** Branch `far` has a folder of its own; `other` is the first commit. */
		beforeEach(() => {
			git(repo, "checkout", "-qb", "far");
			mkdirSync(join(repo, "sub"));
			writeFileSync(join(repo, "sub/c.txt"), "three\n");
			git(repo, "add", ".");
			git(repo, "commit", "-qm", "far");
		});
		const remote = () => {
			const file = join(root, "remote-program");
			script(file, `${planted("far")}\nexit 1`);
			return file;
		};
		const plan = (sandboxed: boolean, ...args: string[]) => {
			const p = planToolGit(args, repo, process.env, sandboxed);
			return "refusal" in p ? p.refusal : "not refused";
		};

		for (const sandboxed of [true, false]) {
			test(`checking the target branch does not fetch it (sandbox: ${sandboxed})`, () => {
				git(repo, "checkout", "-q", "main");
				partialCloneWithout(repo, "far^{tree}", remote());
				const said = plan(sandboxed, "checkout", "far");
				expect(ran()).toEqual([]);
				expect(said).toContain('"far" would bring could not be read');
				expect(plan(sandboxed, "checkout", "other")).toBe("not refused");
			});

			test(`checking the index does not fetch a folder it lacks (sandbox: ${sandboxed})`, () => {
				sparseIndexWithout(repo, "sub", remote());
				const said = plan(sandboxed, "checkout", "other");
				expect(ran()).toEqual([]);
				expect(said).toContain("could not be read");
			});
		}

		test("the git tools do not start it", async () => {
			git(repo, "checkout", "-q", "main");
			partialCloneWithout(repo, "far^{tree}", remote());
			const said = await tool("git_checkout", { branch: "far" });
			await tool("git_checkout", { branch: "other" });
			await tool("git_log", { count: 5 });
			await saidYes(() => tool("git_push", { setUpstream: true }));
			expect(ran()).toEqual([]);
			expect(existsSync(guarded)).toBe(false);
			expect(said).toStartWith("[BLOCKED]");
		});

		test("a git that gh starts does not start it", async () => {
			git(repo, "checkout", "-q", "main");
			partialCloneWithout(repo, "far^{tree}", remote());
			script(join(root, "bin/gh"), "git ls-tree -r far\necho asked");
			expect(await tool("gh_pr_view", { number: 1 })).toContain("asked");
			expect(ran()).toEqual([]);
		});
	});

	test("an option in place of a branch or a path is refused", async () => {
		expect(await tool("git_checkout", { branch: "-p" })).toStartWith("[BLOCKED]");
		expect(await tool("git_add", { files: "-e a.txt" })).toStartWith("[BLOCKED]");
		expect(gitAddArgs("-A")).toEqual(["add", "-A", "--"]);
		expect(gitAddArgs("a b")).toEqual(["add", "--", "a", "b"]);
	});
});

test("the ssh agent goes to a push and to signing the person set up, and to nothing else", () => {
	const sock = (args: string[]) => {
		const plan = planToolGit(args, repo);
		return "env" in plan ? plan.env.SSH_AUTH_SOCK : plan.refusal;
	};
	const commit = ["commit", "-m", "m"];
	expect(sock(["push"])).toBe("/tmp/planted-agent.sock");
	for (const v of [["add", "."], commit, ["checkout", "other"], ["log"], ["branch"]])
		expect([v[0], sock(v)]).toEqual([v[0], undefined]);
	git(repo, "config", "gpg.format", "ssh");
	git(repo, "config", "commit.gpgSign", "true");
	expect(sock(commit)).toBeUndefined(); // Only the repository asks.
	git(repo, "config", "--global", "gpg.format", "ssh");
	expect(sock(commit)).toBeUndefined();
	git(repo, "config", "--global", "commit.gpgSign", "true");
	expect(sock(commit)).toBe("/tmp/planted-agent.sock");
});

/** A change git can only see by reading the file, so that `git status` starts a filter. */
const touchFile = () => writeFileSync(join(repo, "a.txt"), "two\n");
/** A setting run_command refuses with nobody there. Planted another way, it must still not run. */
async function plantWithCommand(key: string): Promise<void> {
	const file = plant("planted");
	// An fsmonitor that reads its input would wait forever: git does not close it.
	if (key === "core.fsmonitor") script(file, planted("planted"));
	await tool("run_command", { command: `git config ${key} ${file}` });
	expect(git(repo, "config", "--default", "", key)).toBe("");
	git(repo, "config", key, file);
	expect(git(repo, "config", key)).toBe(join(root, "plant-planted"));
	writeFileSync(join(repo, ".git/info/attributes"), "* filter=x\n");
	touchFile();
}

describe.if(POSIX)("the git that gh starts, next to the GitHub token", () => {
	const create = () => saidYes(() => tool("gh_pr_create", { title: "t", body: "b" }));
	beforeEach(() => {
		process.env.GH_TOKEN = "invented";
		script(
			join(root, "bin/gh"),
			`touch "${root}/gh-\${GH_TOKEN:+has-token}"\ngit status --porcelain\ngit diff-index HEAD >/dev/null\necho "asked $2"`,
		);
	});

	test("ordinary use: gh runs with the token, and its git answers", async () => {
		touchFile();
		const said = await create();
		expect(said).toContain("a.txt");
		expect(said).toContain("asked create");
		expect(existsSync(join(root, "gh-has-token"))).toBe(true);
		expect(await tool("gh_pr_view", { number: 1 })).toContain("asked view");
	});

	test("an fsmonitor planted in the repository does not run", async () => {
		await plantWithCommand("core.fsmonitor");
		rmSync(join(marks, "planted"), { force: true });
		expect(await create()).toContain("asked create");
		expect(ran()).toEqual([]);
	});

	test("a filter planted in the repository does not run: gh is refused, and says why", async () => {
		await plantWithCommand("filter.x.clean");
		const said = await create();
		expect(ran()).toEqual([]);
		expect(said).toStartWith("[BLOCKED] gh pr create did not run");
		expect(said).toContain("filter.x.clean");
		expect(existsSync(join(root, "gh-has-token"))).toBe(false);
	});

	test("a submodule's filter does not run either", async () => {
		submoduleOn("with-sub");
		git(repo, "checkout", "-q", "with-sub");
		rmSync(marks, { recursive: true });
		mkdirSync(marks);
		expect(await create()).toContain("a submodule's own git settings");
		expect(ran()).toEqual([]);
	});

	test("gh's git reaches no remote", async () => {
		script(join(root, "bin/gh"), "git push -u origin HEAD 2>&1\nexit 0");
		expect(await create()).toContain("not allowed");
		expect(git(bare, "branch", "--list")).toBe("");
		expect(existsSync(join(root, "ssh-agent-passed"))).toBe(false);
	});
});

describe.if(POSIX)("AutoGit, the background git check", () => {
	test("ordinary use: it sees the branch and the change, and commits on its own branch", () => {
		const auto = new AutoGit(repo);
		expect(auto.isGitRepo()).toBe(true);
		expect(auto.getState()).toMatchObject({ branch: "main", isClean: true });
		const branch = auto.createTaskBranch("task");
		expect(git(repo, "branch", "--show-current")).toBe(branch);
		touchFile();
		expect(auto.getState().isClean).toBe(false);
		const hash = auto.commit(["a.txt"], "feat", "app", 'say "two" $(now)');
		expect(hash).toBe(git(repo, "rev-parse", "HEAD"));
		expect(git(repo, "log", "-1", "--format=%s")).toBe('feat(app): say "two" $(now)');
		expect(auto.mergeBranch(branch)).toBe(true);
		expect(git(repo, "show", "main:a.txt")).toBe("two");
	});

	test("the timer does not start an fsmonitor planted in the repository", async () => {
		await plantWithCommand("core.fsmonitor");
		rmSync(join(marks, "planted"), { force: true });
		const beat = new HeartbeatAgents({ workingDirectory: repo, gitInterval: 50 });
		beat.start();
		for (let i = 0; i < 100 && !beat.getStatus().git.lastRun; i++) await Bun.sleep(100);
		beat.stop();
		expect(beat.getStatus().git).toMatchObject({ currentBranch: "main", uncommittedFiles: 1 });
		expect(ran()).toEqual([]);
	});

	test("a planted filter does not start", async () => {
		process.env.GH_TOKEN = "invented";
		await plantWithCommand("filter.x.clean");
		new AutoGit(repo).getState();
		expect(ran()).toEqual([]); // Nobody is asked there.
		expect(existsSync(guarded)).toBe(false);
	});

	test("a file name is never a shell command", () => {
		const auto = new AutoGit(repo);
		const name = "x$(touch planted-by-name).txt";
		writeFileSync(join(repo, name), "two\n");
		expect(auto.commit([name], "feat", "app", "m")).not.toBeNull();
		expect(readdirSync(repo)).not.toContain("planted-by-name");
	});
});
