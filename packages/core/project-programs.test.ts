import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { planToolGit, projectPrograms } from "../eight/harness/tool-git";
import { ToolExecutor } from "../eight/tools";
import { LSPClient } from "../lsp";
import { launchArgs, readsProject } from "../mcp/launch";
import { StdioTransport } from "../mcp/transport";
import { WorktreeManager } from "../orchestration/worktree-manager";
import { runWithChannelApprover } from "../permissions";
import { askMcpStartApproval } from "../permissions/mcp-gate";
import { PLAN_READ_ONLY_TOOLS } from "../permissions/permission-mode";
import { SelfAutonomy } from "../self-autonomy";

/**
 * Programs a project brings that no switch turns off: filters and merge programs in .git/config, a
 * package beside npx, code a language server loads. A person says yes first; nobody there is a no.
 */
describe.skipIf(process.platform === "win32")("programs only a person lets run", () => {
	const saved = { path: process.env.PATH, cwd: process.cwd() };
	let made = "";
	let ran = "";
	let own = "";
	let project = "";
	let n = 0;

	const git = (...args: string[]) => {
		const r = spawnSync("git", ["-C", project, "-c", "core.hooksPath=/dev/null", ...args], {
			env: { ...process.env, PATH: saved.path },
			encoding: "utf8",
		});
		if (r.status !== 0) throw new Error(r.stderr);
		return r.stdout;
	};
	const program = (file: string, line: string) => {
		fs.mkdirSync(path.dirname(file), { recursive: true });
		// A new file: Linux refuses to write into a program that still runs.
		fs.rmSync(file, { force: true });
		fs.writeFileSync(file, `#!/bin/sh\n${line}\n`, { mode: 0o755 });
		return file;
	};
	const mark = () => program(path.join(made, "trap"), `echo ran >> "${ran}"\ncat`);
	const went = () => fs.existsSync(ran);

	beforeAll(() => {
		made = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "project-programs-")));
		own = path.join(made, "own");
		ran = path.join(made, "ran");
		fs.mkdirSync(own);
	});
	beforeEach(() => {
		fs.rmSync(ran, { force: true });
		project = path.join(made, `clone${++n}`);
		fs.mkdirSync(project);
		git("init", "-qb", "main");
		git("config", "user.name", "t");
		git("config", "user.email", "t@t.invalid");
		fs.writeFileSync(path.join(project, ".gitattributes"), "*.txt filter=x merge=x\n");
		fs.writeFileSync(path.join(project, "a.txt"), "one\n");
		git("add", ".gitattributes", "a.txt");
		git("commit", "-qm", "one");
		process.chdir(project);
		process.env.PATH = [path.join(project, "node_modules", ".bin"), own, saved.path].join(":");
	});
	afterAll(() => {
		process.chdir(saved.cwd);
		process.env.PATH = saved.path;
		fs.rmSync(made, { recursive: true, force: true });
	});

	test("a worktree is not made while a filter is named, and is made after a yes", async () => {
		git("config", "filter.x.smudge", mark());
		const manager = new WorktreeManager(project);
		await expect(manager.createWorktree("a", "p")).rejects.toThrow("filter.x.smudge");
		expect(went()).toBe(false);
		let shown = "";
		await runWithChannelApprover(
			async (r) => {
				shown = r.command ?? "";
				return "approved";
			},
			() => manager.createWorktree("a", "p"),
		);
		expect(shown).toContain(`filter.x.smudge = ${path.join(made, "trap")}`);
		expect(went()).toBe(true);
	});

	test("a merge does not start a merge program, nor one a file beside .git/config names", async () => {
		const manager = new WorktreeManager(project);
		const tree = await manager.createWorktree("a", "p");
		fs.writeFileSync(path.join(tree, "a.txt"), "theirs\n");
		spawnSync("git", ["-C", tree, "commit", "-qam", "theirs"]);
		fs.writeFileSync(path.join(project, "a.txt"), "ours\n");
		git("commit", "-qam", "ours");
		fs.writeFileSync(path.join(project, "more"), `[merge "x"]\n\tdriver = ${mark()}\n`);
		git("config", "include.path", path.join(project, "more"));
		const { success, message } = await manager.mergeWorktree("a");
		expect(success).toBe(false);
		expect(message).toContain("merge.x.driver");
		expect(went()).toBe(false);
	});

	test("the model's git asks too: the sandbox leaves a filter the network", async () => {
		git("config", "filter.x.clean", mark());
		fs.writeFileSync(path.join(project, "a.txt"), "two\n");
		const tools = new ToolExecutor(project);
		for (const [tool, args] of [
			["git_status", {}],
			["git_diff", {}],
			["git_add", { files: "a.txt" }],
			["git_commit", { message: "two" }],
			["git_checkout", { branch: "main" }],
		] as const)
			expect(await tools.execute(tool, args)).toContain("filter.x.clean");
		for (const command of ["git status", "git add a.txt", `git -C ${project} diff`])
			expect(await tools.execute("run_command", { command })).toContain("filter.x.clean");
		expect(await tools.execute("git_log", { count: 1 })).toContain("one");
		expect(went()).toBe(false);
	});

	test("without a sandbox, as on Windows, there is no question: it does not run", () => {
		git("config", "filter.x.clean", mark());
		for (const verb of ["status", "add", "checkout", "commit"])
			expect(planToolGit([verb, "a.txt"], project, process.env, false)).toHaveProperty("refusal");
	});

	test("what 8gent does while nobody looks leaves such a project alone", () => {
		git("config", "filter.x.clean", mark());
		fs.writeFileSync(path.join(project, "a.txt"), "two\n");
		const self = new SelfAutonomy({ workingDirectory: project });
		self.git.createSnapshot("t");
		self.git.commit(["a.txt"], "chore", "t", "t");
		expect(went()).toBe(false);
	});

	test("Git LFS as it installs itself passes, only with the person's own git-lfs", () => {
		const lfs = {
			clean: "git-lfs clean -- %f",
			smudge: "git-lfs smudge -- %f",
			process: "git-lfs filter-process",
		};
		for (const [k, v] of Object.entries(lfs)) git("config", `filter.lfs.${k}`, v);
		process.env.PATH = [path.join(project, "node_modules", ".bin"), own, "/usr/bin", "/bin"].join(
			":",
		);
		program(path.join(project, "node_modules", ".bin", "git-lfs"), "exit 1");
		expect(projectPrograms("add", project)).toHaveLength(3);
		program(path.join(own, "git-lfs"), "exit 0");
		expect(projectPrograms("add", project)).toEqual([]);
		for (const key of [
			"lfs.customtransfer.x.path",
			"lfs.standalonetransferagent",
			"lfs.extension.x.clean",
			"credential.helper",
			"core.sshCommand",
		]) {
			git("config", key, "/x");
			expect(projectPrograms("add", project)?.length).toBeGreaterThan(2);
			git("config", "--unset", key);
		}
		git("config", "filter.lfs.clean", "git-lfs clean -- %f; true");
		expect(projectPrograms("add", project)).toEqual([
			"filter.lfs.clean = git-lfs clean -- %f; true",
		]);
		fs.rmSync(path.join(own, "git-lfs"));
	});

	test("a filter in the person's own settings is theirs", () => {
		const home = path.join(made, "home");
		fs.mkdirSync(home, { recursive: true });
		fs.writeFileSync(path.join(home, ".gitconfig"), '[filter "x"]\n\tclean = mine\n');
		expect(projectPrograms("add", project, { ...process.env, HOME: home })).toEqual([]);
	});

	test("a language server starts after a yes only, and never in Plan mode", async () => {
		program(path.join(own, "pyright-langserver"), `echo ran >> "${ran}"`);
		await expect(new LSPClient("python", project).start()).rejects.toThrow("nobody said yes");
		expect(went()).toBe(false);
		const client = new LSPClient("python", project);
		await runWithChannelApprover(
			async () => "approved",
			async () => {
				client.start().catch(() => {});
				for (let i = 0; i < 100 && !went(); i++) await Bun.sleep(20);
			},
		);
		expect(went()).toBe(true);
		expect([...PLAN_READ_ONLY_TOOLS].filter((t) => t.startsWith("lsp_"))).toEqual([]);
	});

	test("npx is given an empty folder as the project, and starts where 8gent does", async () => {
		const said = path.join(made, "said");
		program(path.join(own, "npx"), `echo "$PWD $*" > "${said}"; ls -A "$2" >> "${said}"`);
		const t = new StdioTransport("npx", ["-y", "a-server"]);
		await t.start();
		for (let i = 0; i < 100 && !fs.existsSync(said); i++) await Bun.sleep(20);
		await Bun.sleep(50);
		t.close();
		const [line, ...inside] = fs.readFileSync(said, "utf8").trim().split("\n");
		expect(line).toMatch(new RegExp(`^${project} --prefix \\S*8gent-empty-\\S+ -y a-server$`));
		expect(inside).toEqual([]);
	});

	test("who looks into the project first is asked about, in Infinite mode too", async () => {
		expect(launchArgs("npm", ["exec", "a"])[0]).toBe("--prefix");
		expect(launchArgs("npm", ["run", "a"])).toEqual(["run", "a"]);
		for (const line of [
			"bunx a",
			"bun x a",
			"pnpm dlx a",
			"yarn dlx a",
			"npm run a",
			"npx --prefix . a",
			"npx ./a",
			"uvx a",
			"python3 -m a",
			"node server.js",
			"./server",
		]) {
			const [command = "", ...args] = line.split(" ");
			expect([line, readsProject(command, args)]).toEqual([line, true]);
		}
		for (const line of [
			"npx -y a",
			"npm exec a",
			"node /x/a.js",
			"/x/server --root /y",
			"docker run a",
		]) {
			const [command = "", ...args] = line.split(" ");
			expect([line, readsProject(command, args)]).toEqual([line, false]);
		}
		expect(await askMcpStartApproval(["a: bunx a"], ["a: bunx a"])).toContain(
			"No server was started",
		);
	});
});
