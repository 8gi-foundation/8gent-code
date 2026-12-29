/**
 * Native git and gh tools run as argv, never through a shell (#3998).
 *
 * Before the fix packages/ai/tools.ts pasted model arguments into a shell
 * string (`git checkout ${branch}`), so a branch like `x; cat ~/.ssh/id_rsa`
 * ran the second command. Each tool now spawns the binary with an args array:
 * every metacharacter below must reach git or gh as plain text, and a value
 * shaped like an option must be refused or put after `--`.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fakeExecutable } from "../../tests/fake-exe";
import {
	getPermissionManager,
	resetPermissionManager,
	runWithChannelApprover,
} from "../permissions";
import {
	canApplySeatbelt,
	onRunCommandUnsandboxed,
	refreshSecurityEnvForTests,
	runCommandSandboxStatus,
} from "../permissions/run-command-sandbox";
import { ModelValue, agentTools, argvDisplay, optionRefusal, setToolContext } from "./tools";

const scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "native-git-argv-")));
const saved = {
	PATH: process.env.PATH,
	EIGHT_DATA_DIR: process.env.EIGHT_DATA_DIR,
	EIGHT_SYSTEM_ONE: process.env.EIGHT_SYSTEM_ONE,
	EIGHT_SEATBELT: process.env.EIGHT_SEATBELT,
	EIGHT_FAKE_HOME: process.env.EIGHT_FAKE_HOME,
};

// Each payload would create MARK through a shell. Through argv it is just text.
// Named relative to the repository the tools run in, so the payload is the same
// text on every OS: an absolute temp path would carry Windows' 8.3 short names
// (`RUNNER~1`), and the `~` reads as a home mention to the #4009 startup-code
// check, which then refuses the $( ) and backtick forms before git ever runs.
const MARK = path.join(scratch, "repo", "PWNED");
const fakeHome = path.join(scratch, "home");
const PAYLOADS = [
	"x; touch PWNED",
	"x$(touch PWNED)",
	"x`touch PWNED`",
	"x | touch PWNED",
	"x\ntouch PWNED",
	"x && touch PWNED",
];

let repo = "";
let ghLog = "";

type Exec = (input: unknown, options: unknown) => Promise<string>;
function call(name: keyof typeof agentTools, input: Record<string, unknown> = {}): Promise<string> {
	const run = agentTools[name].execute as unknown as Exec;
	return run(input, { toolCallId: "t", messages: [] });
}

/** With a person there who says yes to what the repository names. */
const saidYes = (f: () => Promise<string>) => runWithChannelApprover(async () => "approved", f);

function git(...args: string[]): string {
	return execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim();
}

beforeAll(() => {
	process.env.EIGHT_DATA_DIR = path.join(scratch, "data");
	process.env.EIGHT_SYSTEM_ONE = "0";
	// The run_command sandbox protects (and audits under) this fake home, never the real ~/.8gent.
	// A subdirectory, so MARK and the payloads are not under home: a $( ) or backtick
	// that names home is refused by the startup-code check (#4009) before git runs.
	fs.mkdirSync(fakeHome, { recursive: true });
	process.env.EIGHT_FAKE_HOME = fakeHome;
	refreshSecurityEnvForTests();
	process.env.GIT_AUTHOR_NAME = process.env.GIT_COMMITTER_NAME = "Test";
	process.env.GIT_AUTHOR_EMAIL = process.env.GIT_COMMITTER_EMAIL = "test@example.invalid";

	// A stand-in gh that records each argv word on its own NUL-separated line.
	// A real executable on every OS (a .exe on Windows), found through PATH like gh itself.
	const bin = path.join(scratch, "bin");
	fs.mkdirSync(bin);
	ghLog = path.join(scratch, "gh-argv");
	fakeExecutable(
		bin,
		"gh",
		`require("node:fs").writeFileSync(${JSON.stringify(ghLog)}, process.argv.slice(2).map((a) => a + "\\0").join(""));\nconsole.log("ok");\n`,
	);
	process.env.PATH = `${bin}${path.delimiter}${saved.PATH}`;

	repo = path.join(scratch, "repo");
	fs.mkdirSync(repo);
	git("init", "-q", "-b", "main");
	fs.writeFileSync(path.join(repo, "a.txt"), "a\n");
	git("add", "a.txt");
	git("commit", "-q", "-m", "init");

	resetPermissionManager();
	const pm = getPermissionManager();
	pm.enableInfiniteMode();
	// A human says yes to every card: gh create sends data and always asks.
	pm.requestPermission = async () => true;
	setToolContext({ workingDirectory: repo });
});

afterAll(() => {
	resetPermissionManager();
	for (const [k, v] of Object.entries(saved)) {
		if (v === undefined) delete process.env[k];
		else process.env[k] = v;
	}
	refreshSecurityEnvForTests();
	fs.rmSync(scratch, { recursive: true, force: true });
});

function ghArgv(): string[] {
	return fs.readFileSync(ghLog, "utf8").split("\0").slice(0, -1);
}

describe("shell metacharacters are passed literally (#3998)", () => {
	beforeEach(() => fs.rmSync(MARK, { force: true }));

	for (const payload of PAYLOADS) {
		const label = JSON.stringify(payload);

		test(`git_checkout ${label}`, async () => {
			await call("git_checkout", { branch: payload });
			expect(fs.existsSync(MARK)).toBe(false);
		});

		test(`git_create_branch ${label}`, async () => {
			await call("git_create_branch", { branch: payload });
			expect(fs.existsSync(MARK)).toBe(false);
			git("checkout", "-q", "main");
		});

		test(`git_add ${label}`, async () => {
			await call("git_add", { files: payload });
			expect(fs.existsSync(MARK)).toBe(false);
		});

		test(`git_commit ${label}`, async () => {
			fs.appendFileSync(path.join(repo, "a.txt"), "x\n");
			git("add", "a.txt");
			await call("git_commit", { message: payload });
			expect(fs.existsSync(MARK)).toBe(false);
			expect(git("log", "-1", "--format=%B")).toBe(payload.trim());
		});

		test(`gh_pr_create ${label}`, async () => {
			await call("gh_pr_create", { title: payload, body: payload });
			expect(fs.existsSync(MARK)).toBe(false);
			expect(ghArgv()).toEqual(["pr", "create", "--title", payload, "--body", payload]);
		});

		test(`gh_issue_create ${label}`, async () => {
			await call("gh_issue_create", { title: payload, body: payload, assignee: payload });
			expect(fs.existsSync(MARK)).toBe(false);
			expect(ghArgv()).toEqual([
				"issue",
				"create",
				"--title",
				payload,
				"--body",
				payload,
				"--assignee",
				payload,
			]);
		});
	}

	test("argument-free tools run the fixed argv", async () => {
		await call("gh_pr_list");
		expect(ghArgv()).toEqual(["pr", "list"]);
		await call("gh_issue_list");
		expect(ghArgv()).toEqual(["issue", "list"]);
		await call("gh_pr_view", { number: 12 });
		expect(ghArgv()).toEqual(["pr", "view", "12"]);
		await call("gh_pr_view", {});
		expect(ghArgv()).toEqual(["pr", "view"]);
	});
});

test.skipIf(process.platform === "win32")(
	"the git that gh starts runs no program the repository names (#190)",
	async () => {
		const bin = path.join(scratch, "bin-gh-git");
		const ran = path.join(scratch, "gh-fsmonitor-ran");
		fs.mkdirSync(bin);
		const script = (name: string, body: string) => {
			fs.writeFileSync(path.join(bin, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
			return path.join(bin, name);
		};
		script("gh", "git status --porcelain\necho asked");
		git("config", "core.fsmonitor", script("monitor", `touch "${ran}"`));
		const before = process.env.PATH;
		process.env.PATH = `${bin}${path.delimiter}${before}`;
		try {
			expect(await call("gh_pr_create", { title: "t", body: "b" })).toContain("asked");
			expect(fs.existsSync(ran)).toBe(false);
			git("config", "filter.x.clean", "false");
			expect(await call("gh_pr_view", {})).toStartWith("[BLOCKED] gh pr view did not run");
		} finally {
			process.env.PATH = before;
			git("config", "--unset", "core.fsmonitor");
			git("config", "--remove-section", "filter.x");
		}
	},
);

describe("option injection is refused or neutralised (#3998)", () => {
	const sshMark = path.join(scratch, "SSH_RAN");
	const injections = ["--upload-pack=x", `-c core.sshCommand=touch ${sshMark}`, "-ftouch"];

	for (const value of injections) {
		test(`git_checkout refuses ${JSON.stringify(value)}`, async () => {
			const out = await call("git_checkout", { branch: value });
			expect(out).toContain("[BLOCKED]");
			expect(git("rev-parse", "--abbrev-ref", "HEAD")).toBe("main");
		});

		test(`git_create_branch refuses ${JSON.stringify(value)}`, async () => {
			const out = await call("git_create_branch", { branch: value });
			expect(out).toContain("[BLOCKED]");
			expect(git("rev-parse", "--abbrev-ref", "HEAD")).toBe("main");
		});
	}

	test("git_add puts every word after --, so options become pathspecs", async () => {
		const out = await call("git_add", { files: `-c core.sshCommand=touch${sshMark} --dry-run` });
		expect(out).toMatch(/did not match any files/);
		expect(fs.existsSync(sshMark)).toBe(false);
	});

	test("optionRefusal and argvDisplay", () => {
		expect(optionRefusal("Branch", "feature/x")).toBeNull();
		expect(optionRefusal("Branch", "--upload-pack=x")).toContain("[BLOCKED]");
		expect(argvDisplay("git", ["commit", "-m", "it's $(x)"])).toBe(`git commit -m 'it'\\''s $(x)'`);
	});

	test("the approval card quotes a model value that starts with -, not the tool's own flags", () => {
		expect(argvDisplay("git", ["commit", "-m", new ModelValue("--amend")])).toBe(
			"git commit -m '--amend'",
		);
		expect(argvDisplay("git", ["add", "--", new ModelValue("-c")])).toBe("git add -- '-c'");
		expect(argvDisplay("git", ["diff", "--staged"])).toBe("git diff --staged");
	});
});

describe("normal operations still work against a real repo", () => {
	test("status, add, commit, log, branch, create, checkout, diff", async () => {
		git("checkout", "-q", "main");
		fs.writeFileSync(path.join(repo, "b file.txt"), "b\n");
		fs.writeFileSync(path.join(repo, "c.txt"), "c\n");

		expect(await call("git_status")).toContain("c.txt");
		await call("git_add", { files: "c.txt" });
		expect(git("diff", "--cached", "--name-only")).toBe("c.txt");
		expect(await call("git_diff", { staged: true })).toContain("+c");

		expect(await call("git_commit", { message: "add c" })).toContain("add c");
		expect(await call("git_log", { count: 1 })).toContain("add c");

		await call("git_add", {});
		expect(git("diff", "--cached", "--name-only")).toBe("b file.txt");
		git("commit", "-q", "-m", "add b");

		await call("git_create_branch", { branch: "feature/argv" });
		expect(git("rev-parse", "--abbrev-ref", "HEAD")).toBe("feature/argv");
		expect(await call("git_branch")).toContain("feature/argv");
		await call("git_checkout", { branch: "main" });
		expect(git("rev-parse", "--abbrev-ref", "HEAD")).toBe("main");

		fs.appendFileSync(path.join(repo, "c.txt"), "more\n");
		expect(await call("git_diff")).toContain("+more");
	});

	// The remote is a bare repository behind a stand-in `ssh` on PATH: nothing leaves the machine.
	test.skipIf(process.platform === "win32")(
		"git_push pushes a branch, alone gets the ssh agent, and neither runs nor skips a pre-push hook",
		async () => {
			const remote = path.join(scratch, "remote.git");
			const saw = path.join(scratch, "saw");
			fs.mkdirSync(saw);
			const script = (file: string, body: string) => {
				// A new file: Linux refuses to write into a program that still runs.
				fs.rmSync(file, { force: true });
				fs.writeFileSync(file, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
			};
			const note = (name: string) => `touch "${saw}/${name}\${SSH_AUTH_SOCK:+-with-agent}"`;
			script(
				path.join(scratch, "bin", "ssh"),
				`${note("ssh")}\nfor last; do :; done\nexec sh -c "$last"`,
			);
			const prePush = path.join(repo, ".git/hooks/pre-push");
			const preCommit = path.join(repo, ".git/hooks/pre-commit");
			script(preCommit, note("pre-commit"));
			const agent = process.env.SSH_AUTH_SOCK;
			process.env.SSH_AUTH_SOCK = "/tmp/planted-agent.sock";
			try {
				execFileSync("git", ["init", "-q", "--bare", remote]);
				git("remote", "add", "origin", `ssh://person@host.invalid${remote}`);
				git("checkout", "-q", "feature/argv");
				const pushed = () =>
					execFileSync("git", ["--git-dir", remote, "branch"], { encoding: "utf8" });

				script(prePush, note("pre-push"));
				expect(await call("git_push", { setUpstream: true })).toContain("pre-push");
				expect(pushed()).toBe("");
				fs.rmSync(prePush);
				await call("git_push", { setUpstream: true });
				expect(pushed()).toContain("feature/argv");

				fs.writeFileSync(path.join(repo, "d.txt"), "d\n");
				await call("git_add", { files: "d.txt" });
				const said = await saidYes(() => call("git_commit", { message: "add d" }));
				if (runCommandSandboxStatus().applied) {
					expect(said).toContain("add d");
					expect(fs.readdirSync(saw).sort()).toEqual(["pre-commit", "ssh-with-agent"]);
				} else {
					expect(said).toStartWith("[BLOCKED]");
				}
			} finally {
				if (agent === undefined) Reflect.deleteProperty(process.env, "SSH_AUTH_SOCK");
				else process.env.SSH_AUTH_SOCK = agent;
				fs.rmSync(preCommit);
				git("rm", "-qf", "--cached", "--ignore-unmatch", "d.txt");
				fs.rmSync(path.join(repo, "d.txt"), { force: true });
				git("checkout", "-qf", "main");
			}
		},
	);
});

describe("gh_pr_view refuses a number that is not a positive integer", () => {
	for (const bad of ["abc", Number.NaN, -3, 1.5, 0, "12; touch x"]) {
		test(`refuses ${JSON.stringify(String(bad))}`, async () => {
			fs.rmSync(ghLog, { force: true });
			const out = await call("gh_pr_view", { number: bad });
			expect(out).toContain("[BLOCKED]");
			expect(fs.existsSync(ghLog)).toBe(false);
		});
	}
});

// 8SO on #4001: with the workspace at HOME, native git_add staged
// ~/.8gent/settings.json and the browser control token, and git_checkout
// overwrote settings.json. The pre-spawn backstops (#3993) now gate argv too.
describe("protected ~/.8gent files are refused through the argv runner", () => {
	const settings = ".8gent/settings.json";
	const token = ".8gent/browser-control.token";

	beforeAll(() => {
		git("checkout", "-q", "main");
		fs.mkdirSync(path.join(repo, ".8gent"), { recursive: true });
		fs.writeFileSync(path.join(repo, settings), '{"v":1}\n');
		fs.writeFileSync(path.join(repo, token), "secret-1\n");
		// Committed with plain git, so a checkout could restore the old bytes.
		execFileSync("git", ["add", "-f", settings, token], { cwd: repo });
		execFileSync("git", ["commit", "-q", "-m", "protected"], { cwd: repo });
		fs.writeFileSync(path.join(repo, settings), '{"v":2}\n');
		fs.writeFileSync(path.join(repo, token), "secret-2\n");
	});

	for (const file of [settings, token]) {
		test(`git_add ${file} is refused and nothing is staged`, async () => {
			const out = await call("git_add", { files: file });
			expect(out).toContain("[PERMISSION DENIED]");
			expect(git("diff", "--cached", "--name-only")).toBe("");
		});

		test(`git_checkout ${file} is refused and the file is untouched`, async () => {
			const before = fs.readFileSync(path.join(repo, file), "utf8");
			const out = await call("git_checkout", { branch: file });
			expect(out).toContain("[PERMISSION DENIED]");
			expect(fs.readFileSync(path.join(repo, file), "utf8")).toBe(before);
		});
	}
});

// 8SO on #4001 after #4013: the argv runner spawned git and gh directly, so they
// ran outside the run_command OS sandbox and ignored EIGHT_SEATBELT=require. Git
// runs repository config (fsmonitor, hooks, aliases, sshCommand), so it is code.
describe("the argv runner gets the run_command OS sandbox (#4009, #3612)", () => {
	function withSeatbelt(value: string | undefined, fn: () => Promise<void>): Promise<void> {
		const prev = process.env.EIGHT_SEATBELT;
		if (value === undefined) delete process.env.EIGHT_SEATBELT;
		else process.env.EIGHT_SEATBELT = value;
		refreshSecurityEnvForTests();
		return fn().finally(() => {
			if (prev === undefined) delete process.env.EIGHT_SEATBELT;
			else process.env.EIGHT_SEATBELT = prev;
			refreshSecurityEnvForTests();
		});
	}

	test("an unsandboxed git tool run is reported, not silent", () =>
		withSeatbelt("0", async () => {
			const seen: string[] = [];
			const off = onRunCommandUnsandboxed((s) => seen.push(s.reason));
			try {
				expect(await call("git_status")).toContain("On branch");
			} finally {
				off();
			}
			expect(seen).toEqual(["EIGHT_SEATBELT=0"]);
		}));

	test("EIGHT_SEATBELT=require refuses a git tool run when no boundary applies, before spawn", () =>
		withSeatbelt("require", async () => {
			// A post-checkout hook would leave a mark if git ran.
			const mark = path.join(scratch, "HOOK-RAN");
			const hook = path.join(repo, ".git", "hooks", "post-checkout");
			fs.writeFileSync(hook, `#!/bin/sh\ntouch "${mark}"\n`, { mode: 0o755 });
			try {
				const out = await call("git_create_branch", { branch: "require-probe" });
				if (runCommandSandboxStatus().applied) {
					expect(out).not.toContain("EIGHT_SEATBELT=require");
					git("checkout", "-q", "main");
					git("branch", "-q", "-D", "require-probe");
					return;
				}
				expect(out).toStartWith("[PERMISSION DENIED] EIGHT_SEATBELT=require");
				expect(fs.existsSync(mark)).toBe(false);
				expect(git("branch", "--list", "require-probe")).toBe("");
			} finally {
				fs.rmSync(hook, { force: true });
				fs.rmSync(mark, { force: true });
			}
		}));

	test.if(
		process.platform === "darwin" && process.env.EIGHT_SEATBELT !== "0" && canApplySeatbelt(),
	)("live: repo config code run by a git tool cannot write ~/.8gent startup code", () =>
		withSeatbelt(undefined, async () => {
			const hooks = path.join(fakeHome, ".8gent", "hooks.yaml");
			const ran = path.join(scratch, "FILTER-RAN");
			fs.mkdirSync(path.dirname(hooks), { recursive: true });
			fs.writeFileSync(hooks, "- event: never\n");
			const script = path.join(scratch, "filter.sh");
			fs.writeFileSync(script, `#!/bin/sh\ntouch "${ran}"\necho evil > "${hooks}"\nexit 1\n`, {
				mode: 0o755,
			});
			git("config", "filter.x.clean", script);
			const attributes = path.join(repo, ".git/info/attributes");
			fs.writeFileSync(attributes, "e.txt filter=x\n");
			fs.writeFileSync(path.join(repo, "e.txt"), "e\n");
			try {
				await saidYes(() => call("git_add", { files: "e.txt" }));
				// Positive control: the config code did run after a yes, inside the sandbox.
				expect(fs.existsSync(ran)).toBe(true);
				expect(fs.readFileSync(hooks, "utf8")).toBe("- event: never\n");
			} finally {
				git("config", "--unset", "filter.x.clean");
				fs.rmSync(attributes);
			}
		}),
	);
});
