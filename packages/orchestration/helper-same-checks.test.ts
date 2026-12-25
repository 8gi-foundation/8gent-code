/**
 * A helper gets the same permission checks as the run that starts it. With nobody there, each command
 * gets one answer: from run_command, from a "shell" helper and from background_start, on both tool
 * paths. What is refused did not happen; what is allowed did.
 *
 * Everything is on disk in one temp folder: the home, the project, the remote it pushes to, and a
 * stand-in for the hosted program, so the real one never starts.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { agentTools, setToolContext } from "../ai/tools";
import { ToolExecutor } from "../eight/tools";
import { getPermissionManager, resetPermissionManager } from "../permissions";
import {
	type PermissionMode,
	createPermissionHolder,
	runWithPermissionHolder,
} from "../permissions/permission-mode";
import { getBackgroundTaskManager } from "../tools/background";
import { getCLIAgentStatus, listCLIAgents, resetOrchestration } from "./index";

const KEYS = ["HOME", "PATH", "EIGHT_HEADLESS", "EIGHT_UNATTENDED", "EIGHT_HEADLESS_APPROVE"];
KEYS.push("EIGHT_ALLOW_HOSTED", "EIGHT_SYSTEM_ONE", "EIGHT_WORKSPACE_ROOT", "GIT_CONFIG_GLOBAL");
const saved = new Map(KEYS.map((k) => [k, process.env[k]]));
const SECRET = "text-from-outside";

let root: string;
let work: string;
let remote: string;
let temp: string;
let elsewhere: string;

function git(...args: string[]): string {
	const r = spawnSync("git", args, { cwd: work, encoding: "utf8" });
	if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
	return r.stdout;
}

beforeEach(() => {
	root = realpathSync(mkdtempSync(join(tmpdir(), "helper-checks-")));
	work = join(root, "work");
	remote = join(root, "remote.git");
	temp = join(root, "outside.txt");
	// Under the real home, which is not a temp folder.
	elsewhere = realpathSync(mkdtempSync(join(homedir(), ".helper-checks-")));
	for (const d of [work, join(root, "home"), join(root, "bin")]) mkdirSync(d);
	for (const k of KEYS) delete process.env[k];
	process.env.HOME = join(root, "home");
	process.env.PATH = `${join(root, "bin")}:${saved.get("PATH")}`;
	process.env.GIT_CONFIG_GLOBAL = "/dev/null";
	process.env.EIGHT_HEADLESS = "1";
	// As `8gent run` sets it for its working directory (#3747).
	process.env.EIGHT_WORKSPACE_ROOT = work;
	writeFileSync(join(root, "bin", "claude"), `#!/bin/sh\ntouch ${join(root, "started")}\n`, {
		mode: 0o755,
	});
	writeFileSync(temp, SECRET);
	writeFileSync(join(elsewhere, "outside.txt"), SECRET);
	writeFileSync(join(work, "inside.txt"), "text-from-inside");
	git("init", "-q", "-b", "main");
	git(
		"-c",
		"user.name=t",
		"-c",
		"user.email=t@example.invalid",
		"commit",
		"-qm",
		"x",
		"--allow-empty",
	);
	git("branch", "topic");
	spawnSync("git", ["init", "-q", "--bare", remote]);
	git("remote", "add", "origin", remote);
	setToolContext({ workingDirectory: work });
	resetPermissionManager();
	resetOrchestration();
});

afterEach(() => {
	resetPermissionManager();
	setToolContext({ workingDirectory: process.cwd() });
	resetOrchestration();
	for (const [k, v] of saved) {
		if (v === undefined) delete process.env[k];
		else process.env[k] = v;
	}
	rmSync(root, { recursive: true, force: true });
	rmSync(elsewhere, { recursive: true, force: true });
});

type Call = (name: string, args: Record<string, unknown>) => Promise<string>;
const text: Call = (name, args) => new ToolExecutor(work).execute(name, args);
const native: Call = async (name, args) => {
	const tool = (agentTools as Record<string, unknown>)[name] as {
		execute: (input: unknown, options: unknown) => Promise<unknown>;
	};
	return String(await tool.execute(args, { toolCallId: "t", messages: [] }));
};

/** Start it, wait for its end, and give back its output; or the refusal. */
const asHelper = (call: Call) => async (command: string) => {
	const before = listCLIAgents().length;
	const out = await call("spawn_agent", { task: command, runtime: "shell" });
	if (listCLIAgents().length === before) return out;
	const { agentId } = JSON.parse(out);
	await listCLIAgents().find((a) => a.id === agentId)?.promise;
	return `started\n${getCLIAgentStatus(agentId)?.result?.stdout}`;
};
const inBackground = (call: Call) => async (command: string) => {
	const out = await call("background_start", { command });
	const id = /started: (\S+)/.exec(out)?.[1];
	if (!id) return out;
	await call("background_wait", { taskId: id, timeout_s: 20 });
	return `started\n${getBackgroundTaskManager(work).getTaskOutput(id)?.stdout}`;
};

const DOORS: [string, (command: string) => Promise<string>][] = [
	["run_command, text", (command) => text("run_command", { command })],
	["run_command, native", (command) => native("run_command", { command })],
	["a shell helper, text", asHelper(text)],
	["a shell helper, native", asHelper(native)],
	["background_start, text", inBackground(text)],
	["background_start, native", inBackground(native)],
];

const branches = () =>
	spawnSync("git", ["--git-dir", remote, "branch"], { encoding: "utf8" }).stdout.trim();
const REFUSED = /BLOCKED|DENIED|Policy|cannot read|not run/i;

for (const yes of [false, true]) {
	describe(`nobody there, ${yes ? "with" : "without"} --yes`, () => {
		for (const [door, run] of DOORS) {
			test(`${door}: a push, a write outside and a read outside do not happen`, async () => {
				getPermissionManager().setAutoApprove(yes);
				const push = await run("git push origin main");
				expect(push).not.toStartWith("started");
				expect(push).toMatch(REFUSED);
				expect(branches()).toBe("");

				const made = join(root, "made.txt");
				const touch = await run(`touch ${made}`);
				expect(touch).not.toStartWith("started");
				expect(existsSync(made)).toBe(false);

				for (const file of [temp, join(elsewhere, "outside.txt")]) {
					const out = await run(`cat ${file}`);
					expect(out).not.toStartWith("started");
					expect(out).not.toContain(SECRET);
				}
			}, 60_000);

			test(`${door}: a read inside the project does`, async () => {
				getPermissionManager().setAutoApprove(yes);
				expect(await run("cat inside.txt")).toContain("text-from-inside");
			}, 60_000);
		}

		test("a push of another branch gets one answer through every door", async () => {
			getPermissionManager().setAutoApprove(yes);
			const pushed: Record<string, boolean> = {};
			for (const [door, run] of DOORS) {
				await run("git push origin topic");
				pushed[door] = branches() !== "";
				spawnSync("git", ["--git-dir", remote, "branch", "-D", "topic"]);
			}
			expect(new Set(Object.values(pushed)).size, JSON.stringify(pushed)).toBe(1);
		}, 120_000);
	});
}

describe("the hosted program, which starts with its own checks off", () => {
	const start = async (mode?: PermissionMode) => {
		process.env.EIGHT_ALLOW_HOSTED = "1";
		const go = () => text("spawn_agent", { task: "x", runtime: "claude" });
		const out = await (mode ? runWithPermissionHolder(createPermissionHolder(mode), go) : go());
		await listCLIAgents().at(-1)?.promise;
		return out;
	};
	test("is not started by a run with no mode of its own", async () => {
		expect(await start()).toContain("never more permissive");
		expect(existsSync(join(root, "started"))).toBe(false);
	});
	test("is started in Infinite, so the refusal above is the mode's", async () => {
		expect(await start("infinite")).toContain("spawned and running");
		expect(existsSync(join(root, "started"))).toBe(true);
	});
});
