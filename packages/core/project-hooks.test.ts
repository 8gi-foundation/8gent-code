import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { letHooksSeenNowRun } from "../eight/harness/tool-git";
import { ToolExecutor } from "../eight/tools";
import { runWithChannelApprover } from "../permissions";
import {
	refreshSecurityEnvForTests,
	runCommandSandboxStatus,
} from "../permissions/run-command-sandbox";
import { outsideProject } from "./outside-project";

/**
 * A commit runs hooks, and hooks inside the project are code of the project. A person says yes
 * first, once per project and run. Nobody there is a no, unless the run was started with --yes and
 * the hooks are still what they were then. A hook is never skipped in silence.
 */
describe.skipIf(!runCommandSandboxStatus().applied)("hooks that come with the project", () => {
	const KEYS = ["PATH", "HOME", "EIGHT_FAKE_HOME", "EIGHT_COMMIT_GATE", "EIGHT_UNATTENDED"];
	const saved = new Map(KEYS.map((k) => [k, process.env[k]]));
	const before = process.cwd();
	let made = "";
	let own = "";
	let home = "";
	let project = "";
	let ran = "";
	let n = 0;
	let asked: string[] = [];

	const git = (...args: string[]) => {
		const r = spawnSync("git", ["-C", project, "-c", "core.hooksPath=/dev/null", ...args], {
			encoding: "utf8",
		});
		if (r.status !== 0) throw new Error(r.stderr);
		return r.stdout.trim();
	};
	const program = (file: string, line: string) => {
		fs.mkdirSync(path.dirname(file), { recursive: true });
		// A new file: Linux refuses to write into a program that still runs.
		fs.rmSync(file, { force: true });
		fs.writeFileSync(file, `#!/bin/sh\n${line}\n`, { mode: 0o755 });
		return file;
	};
	const hook = (name: string, dir = ".git/hooks", line = `echo ${name} >> "${ran}"`) =>
		program(path.resolve(project, dir, name), line);
	const went = () =>
		fs.existsSync(ran) ? [...new Set(fs.readFileSync(ran, "utf8").trim().split("\n"))].sort() : [];
	const commits = () => Number(git("rev-list", "--count", "HEAD"));
	const change = () => {
		fs.appendFileSync(path.join(project, "a.txt"), "more\n");
		git("add", "a.txt");
	};
	const commit = (typed = false) => {
		change();
		const tools = new ToolExecutor(project);
		return typed
			? tools.execute("run_command", { command: "git commit -m more" })
			: tools.execute("git_commit", { message: "more" });
	};
	const answered = <T>(yes: boolean, call: () => Promise<T>) =>
		runWithChannelApprover(async (r) => {
			asked.push(`${r.action}\n${r.details}\n${r.command}`);
			return yes ? "approved" : "denied";
		}, call);

	beforeAll(() => {
		made = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "project-hooks-")));
	});
	beforeEach(() => {
		const at = path.join(made, String(++n));
		[own, home, project, ran] = ["own", "home", "clone", "ran"].map((d) => path.join(at, d)) as [
			string,
			string,
			string,
			string,
		];
		for (const d of [own, path.join(home, ".8gent"), project]) fs.mkdirSync(d, { recursive: true });
		process.env.HOME = home;
		process.env.EIGHT_FAKE_HOME = home;
		process.env.EIGHT_COMMIT_GATE = "0";
		// `bun run test` puts this checkout's node_modules/.bin on PATH; a person has no such entry.
		process.env.PATH = [own, outsideProject(saved.get("PATH") ?? "", before)].join(":");
		asked = [];
		git("init", "-qb", "main");
		git("config", "--global", "user.name", "t");
		git("config", "--global", "user.email", "t@t.invalid");
		fs.writeFileSync(path.join(project, "a.txt"), "one\n");
		git("add", "a.txt");
		git("commit", "-qm", "one");
		process.chdir(project);
		letHooksSeenNowRun(made); // No run here was started with --yes.
	});
	afterAll(() => {
		process.chdir(before);
		for (const [k, v] of saved) {
			if (v === undefined) Reflect.deleteProperty(process.env, k);
			else process.env[k] = v;
		}
		fs.rmSync(made, { recursive: true, force: true });
	});

	for (const typed of [false, true]) {
		const how = typed ? "typed" : "git_commit";
		test(`${how}: nobody there is a no, for either place and for every hook`, async () => {
			for (const name of ["pre-commit", "post-commit", "reference-transaction"]) {
				const file = hook(name);
				const said = await commit(typed);
				expect(said).toContain("[BLOCKED]");
				expect(said).toContain(name);
				expect(said).toContain("--yes");
				fs.rmSync(file);
			}
			git("config", "core.hooksPath", "tools/hooks");
			hook("commit-msg", "tools/hooks");
			expect(await commit(typed)).toContain("commit-msg");
			expect(went()).toEqual([]);
			expect(commits()).toBe(1);
		});

		test(`${how}: a yes holds until a hook or a git setting changes, a no is no commit`, async () => {
			const file = hook("pre-commit");
			await answered(false, () => commit(typed));
			expect([went(), commits(), asked.length]).toEqual([[], 1, 1]);
			expect(asked[0]).toContain(file);
			expect(asked[0]).toContain("run code from this project");
			await answered(true, () => commit(typed));
			await answered(true, () => commit(typed));
			expect([went(), commits(), asked.length]).toEqual([["pre-commit"], 3, 2]);
			hook("pre-commit", ".git/hooks", `echo other >> "${ran}"`);
			await answered(false, () => commit(typed));
			expect([went(), commits(), asked.length]).toEqual([["pre-commit"], 3, 3]);
			await answered(true, () => commit(typed));
			git("config", "core.abbrev", "9");
			await answered(false, () => commit(typed));
			expect([commits(), asked.length]).toEqual([4, 5]);
		});

		test(`${how}: --yes covers the hooks seen at the start, and nothing else`, async () => {
			hook("pre-commit");
			letHooksSeenNowRun(project);
			await commit(typed);
			expect([went(), commits()]).toEqual([["pre-commit"], 2]);
			process.env.EIGHT_UNATTENDED = "1"; // A run the model started itself.
			expect(await commit(typed)).toContain("nobody said yes");
			Reflect.deleteProperty(process.env, "EIGHT_UNATTENDED");
			hook("pre-commit", ".git/hooks", `echo other >> "${ran}"`);
			expect(await commit(typed)).toContain("nobody said yes");
			git("config", "filter.x.clean", program(path.join(made, "filter"), `echo f >> "${ran}"`));
			letHooksSeenNowRun(project);
			expect(await commit(typed)).toContain("filter.x.clean");
			expect([went(), commits()]).toEqual([["pre-commit"], 2]);
		});

		test(`${how}: ordinary commits need no question`, async () => {
			fs.writeFileSync(path.join(project, ".git/hooks/pre-commit"), "exit 1\n", { mode: 0o644 });
			await commit(typed);
			expect(commits()).toBe(2);
			const mine = path.join(home, "my-hooks");
			hook("pre-commit", mine, `echo mine >> "${ran}"`);
			git("config", "--global", "core.hooksPath", mine);
			await commit(typed);
			expect([went(), commits()]).toEqual([["mine"], 3]);
			// The project pointing at a folder outside is still the project speaking.
			git("config", "core.hooksPath", mine);
			expect(await commit(typed)).toContain("nobody said yes");
		});

		test(`${how}: Git LFS as it installs itself, with the person's own git-lfs only`, async () => {
			program(path.join(own, "git-lfs"), `echo "lfs $1" >> "${ran}"; [ "$1" != clean ] || cat`);
			const text = (name: string) =>
				`command -v git-lfs >/dev/null 2>&1 || { printf >&2 "\\n%s\\n\\n" "This repository is configured for Git LFS but 'git-lfs' was not found on your path. If you no longer wish to use Git LFS, remove this hook by deleting the '${name}' file in the hooks directory (set by 'core.hookspath'; usually '.git/hooks')."; exit 2; }\ngit lfs ${name} "$@"`;
			for (const name of ["post-commit", "post-checkout"]) hook(name, ".git/hooks", text(name));
			git("config", "filter.lfs.clean", "git-lfs clean -- %f");
			await commit(typed);
			expect([went(), commits()]).toEqual([["lfs post-commit"], 2]);
			hook("post-commit", ".git/hooks", `${text("post-commit")}\necho more`);
			expect(await commit(typed)).toContain("post-commit");
			hook("post-commit", ".git/hooks", text("post-commit"));
			git("config", "lfs.customtransfer.x.path", "/x");
			expect(await commit(typed)).toContain("nobody said yes");
			git("config", "--unset", "lfs.customtransfer.x.path");
			// git-lfs out of the project: the tool finds the person's, a typed git might not, so it asks.
			program(path.join(project, "node_modules/.bin/git-lfs"), `echo planted >> "${ran}"`);
			process.env.PATH = `${path.join(project, "node_modules/.bin")}:${process.env.PATH}`;
			if (typed) expect(await commit(typed)).toContain("nobody said yes");
			else await commit(typed);
			expect(went()).toEqual(["lfs post-commit"]);
			if (!typed) git("reset", "-q", "--soft", "HEAD~1");
			expect(commits()).toBe(2);
		});

		test(`${how}: husky works after a yes, and a changed line of its is asked again`, async () => {
			git("config", "core.hooksPath", ".husky/_");
			hook("pre-commit", ".husky/_", `. "$(dirname "$0")/../pre-commit"`);
			const lines = path.join(project, ".husky/pre-commit");
			fs.writeFileSync(lines, `echo checks >> "${ran}"\n`);
			await answered(true, () => commit(typed));
			expect([went(), commits()]).toEqual([["checks"], 2]);
			fs.writeFileSync(lines, `echo other >> "${ran}"\n`);
			await answered(false, () => commit(typed));
			expect([went(), commits(), asked.length]).toEqual([["checks"], 2, 2]);
		});
	}

	test("typed, on a computer without a sandbox: a person is asked, --yes does not cover it", async () => {
		const was = process.env.EIGHT_SEATBELT;
		process.env.EIGHT_SEATBELT = "0";
		refreshSecurityEnvForTests();
		try {
			hook("pre-commit");
			letHooksSeenNowRun(project);
			expect(await commit(true)).toContain("nobody said yes");
			expect(await commit()).toContain("no command sandbox");
			expect([went(), commits()]).toEqual([[], 1]);
			await answered(true, () => commit(true));
			expect(asked[0]).toContain("no command sandbox on this computer");
			expect([went(), commits()]).toEqual([["pre-commit"], 2]);
		} finally {
			if (was === undefined) Reflect.deleteProperty(process.env, "EIGHT_SEATBELT");
			else process.env.EIGHT_SEATBELT = was;
			refreshSecurityEnvForTests();
		}
	});

	test("typed: another git command asks only for a hook it would run", async () => {
		const tools = new ToolExecutor(project);
		hook("pre-commit");
		expect(await tools.execute("run_command", { command: "git status" })).toContain("On branch");
		hook("post-checkout");
		expect(await tools.execute("run_command", { command: "git checkout -b b" })).toContain(
			"post-checkout",
		);
		expect(went()).toEqual([]);
	});
});
