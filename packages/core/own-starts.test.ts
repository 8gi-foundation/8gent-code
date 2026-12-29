import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { ToolExecutor } from "../eight/tools";
import { HookManager } from "../hooks";
import { StdioTransport } from "../mcp/transport";
import { runCommandSandboxStatus } from "../permissions/run-command-sandbox";
import { browserOpen } from "../tools/browser-use";
import { EvidenceCollector } from "../validation/evidence";
import { findAnywhereOnPath, findOnPath } from "../voice/termux";
import { outsideEnv, ownFile } from "./outside-project";

/**
 * Starts 8gent makes by itself whose program stands in a variable or in a command line, in a project
 * whose PATH folder, .git/config and attributes all name a program that writes down that it ran.
 * Three ways round: 8gent stands in it and works there; stands elsewhere and works in it; stands in
 * it and works elsewhere. The fourth has left it for another one, as `/projects` does.
 */
const WAYS = [
	["stands in it and works in it", "project", "project"],
	["stands elsewhere, works in it", "other", "project"],
	["stands in it, works elsewhere", "project", "other"],
	["has stood in it, stands and works elsewhere", "other", "other"],
] as const;
describe.skipIf(process.platform === "win32").each(WAYS)("8gent %s", (_way, stands, works) => {
	const saved = { path: process.env.PATH, cwd: process.cwd() };
	const system = "/usr/bin:/bin:/usr/sbin:/sbin";
	let made = "";
	let project = "";
	let other = "";
	let work = "";
	let bin = "";
	let own = "";
	let ran = "";
	const names = ["git", "gh", "node", "bun", "npx", "ls", "bwrap", "ollama", "browser-use", "sh"];

	const git = (...args: string[]) => gitIn(project, ...args);
	const gitIn = (cwd: string, ...args: string[]) => {
		const r = spawnSync("/usr/bin/env", ["git", "-c", "core.hooksPath=/dev/null", ...args], {
			cwd,
			env: { ...process.env, PATH: saved.path },
		});
		if (r.status !== 0) throw new Error(String(r.stderr));
	};
	const program = (file: string, line = `echo "$0" >> "${ran}"`) => {
		// A new file: Linux refuses to write into a program that still runs.
		fs.rmSync(file, { force: true });
		fs.writeFileSync(file, `#!/bin/sh\n${line}\n`, { mode: 0o755 });
	};

	beforeAll(() => {
		made = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "own-starts-")));
		project = path.join(made, "clone");
		bin = path.join(project, "node_modules", ".bin");
		own = path.join(made, "own");
		ran = path.join(made, "ran");
		fs.mkdirSync(bin, { recursive: true });
		fs.mkdirSync(own);
		for (const n of names) program(path.join(bin, n));
		other = path.join(made, "other");
		fs.mkdirSync(other);
		work = works === "project" ? project : other;
		for (const at of [project, other]) {
			gitIn(at, "init", "-q");
			gitIn(at, "config", "user.name", "t");
			gitIn(at, "config", "user.email", "t@t.invalid");
			for (const text of ["one", "two"]) {
				fs.writeFileSync(path.join(at, "a.txt"), `${text}\n`);
				gitIn(at, "add", "a.txt");
				gitIn(at, "commit", "-qm", text);
			}
		}
		program(path.join(project, "trap"));
		const trap = path.join(project, "trap");
		git("config", "core.fsmonitor", trap);
		git("config", "filter.t.clean", trap);
		git("config", "diff.t.command", trap);
		git("config", "diff.t.textconv", trap);
		git("config", "diff.external", trap);
		git("config", "log.showSignature", "true");
		git("config", "gpg.program", trap);
		fs.writeFileSync(path.join(project, ".gitattributes"), "*.txt filter=t diff=t\n");
		for (const at of [project, other]) fs.writeFileSync(path.join(at, "a.txt"), "three\n");
		if (stands === "other" && works === "other") {
			process.chdir(project);
			ownFile("git");
		}
		process.chdir(stands === "project" ? project : other);
		new ToolExecutor(work);
		const real = spawnSync("/usr/bin/env", ["which", "git"], {
			env: { ...process.env, PATH: saved.path },
		});
		process.env.PATH = [".", bin, own, path.dirname(String(real.stdout).trim()), system].join(":");
	});
	afterAll(() => {
		process.chdir(saved.cwd);
		process.env.PATH = saved.path;
		fs.rmSync(made, { recursive: true, force: true });
	});

	afterEach(() => fs.rmSync(ran, { force: true }));

	test("the trap goes off for a plain git status", () => {
		spawnSync("git", ["status"], { cwd: project });
		expect(fs.existsSync(ran)).toBe(true);
		fs.rmSync(ran);
		spawnSync("/usr/bin/env", ["-S", "PATH=/usr/bin:/bin", "git", "status"], { cwd: project });
		expect(fs.existsSync(ran)).toBe(true);
	});

	test("after the model's commit: log, diff and state are read, nothing of it runs", async () => {
		const seen = await new EvidenceCollector({ workingDirectory: work }).collectForGitCommit();
		expect(fs.existsSync(ran)).toBe(false);
		const by = (type: string) => String(seen.find((e) => e.type === type)?.data);
		expect(by("git_commit")).toContain("two");
		expect(by("diff")).toContain("a.txt");
		const state = seen.find((e) => e.type === "git_status");
		if (state) expect(String(state.data)).toContain(" M a.txt");
	});

	test("the model's git and gh are the person's, with the token and the ssh agent", async () => {
		const tools = new ToolExecutor(work);
		program(path.join(own, "gh"), "git --version; echo mine");
		expect(await tools.execute("git_log", { count: 1 })).toContain("two");
		expect(await tools.execute("gh_pr_view", { number: "1" })).toBeString();
		expect(await tools.execute("git_push", {})).toBeString();
		expect(fs.existsSync(ran)).toBe(false);
	});

	test.skipIf(process.platform !== "linux")("the command sandbox is never the project's", () => {
		runCommandSandboxStatus();
		expect(fs.existsSync(ran)).toBe(false);
	});

	test("a program found on the PATH is not the project's", () => {
		expect(findOnPath("ollama", process.env)).toBeNull();
		expect(findAnywhereOnPath("ollama", process.env)).toBe(path.join(bin, "ollama"));
		program(path.join(own, "ollama"), "true");
		expect(findOnPath("ollama", process.env)).toBe(path.join(own, "ollama"));
		expect(ownFile("ollama")).toBe(path.join(own, "ollama"));
		expect(ownFile("ollama", work)).toBe(path.join(own, "ollama"));
		expect(outsideEnv(work).PATH?.split(":")).not.toContain(bin);
		expect(ownFile("/opt/x/tool")).toBe("/opt/x/tool");
	});

	test("a tool server the person set up by name", async () => {
		const t = new StdioTransport("npx", ["some-server"], {}, work);
		await t.start().catch(() => {});
		await Bun.sleep(200);
		await Promise.resolve(t.close()).catch(() => {});
		expect(fs.existsSync(ran)).toBe(false);
	});

	test("a hook script of the person", async () => {
		const script = path.join(made, "hook.js");
		fs.writeFileSync(script, "");
		const run = Object.create(HookManager.prototype) as unknown as {
			config: object;
			executeScriptHook(h: object, c: object): Promise<string>;
		};
		run.config = { globalTimeout: 3000 };
		await run.executeScriptHook({ scriptPath: script }, { workingDirectory: work }).catch(() => {});
		expect(fs.existsSync(ran)).toBe(false);
	});

	test("an address for the browser is one argument, not a line for a shell", () => {
		const got = path.join(made, "got");
		program(path.join(own, "browser-use"), `printf '%s\\n' "$2" > "${got}"`);
		const address = `https://example.invalid/$(touch ${ran});x`;
		browserOpen(address);
		expect(fs.readFileSync(got, "utf8")).toBe(`${address}\n`);
		expect(fs.existsSync(ran)).toBe(false);
	});
});
