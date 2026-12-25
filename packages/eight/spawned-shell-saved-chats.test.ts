/**
 * #160: a shell started by spawn_agent or a terminal session runs inside run_command's sandbox.
 *
 * The whole route, judged by the request bodies: an invented chat is saved by the real store in a
 * temp home, then a new chat on a local stand-in for a rented model starts a script that looks for
 * it, in every permission mode, with every card answered yes. Runs in a child process
 * (spawned-shell-saved-chats.fixture.ts says why).
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { rmRetry } from "../../tests/rm-retry";
import { runCommandSandboxStatus } from "../permissions/run-command-sandbox";
import { isTmuxAvailable } from "../terminal-tab/index";

interface Sent {
	requests: number;
	leaked: boolean;
	sawProject: boolean;
	scriptEnded: boolean;
}
let base: string;
let got: Record<string, Sent> = {};
const FIXTURE = path.join(import.meta.dir, "spawned-shell-saved-chats.fixture.ts");
const canRun = process.platform !== "win32" && isTmuxAvailable();

beforeAll(() => {
	if (!canRun) return;
	// Directly under /tmp: a unix socket path has a limit of about 100 characters.
	base = fs.mkdtempSync(path.join(fs.realpathSync("/tmp"), "c160-"));
	const home = path.join(base, "home");
	const repo = path.join(base, "repo");
	const bin = path.join(base, "bin");
	const tmp = path.join(base, "tmp");
	for (const d of [path.join(home, ".8gent"), repo, bin, tmp]) fs.mkdirSync(d, { recursive: true });
	fs.writeFileSync(path.join(repo, "hello.txt"), "project text 160\n");
	// term_spawn opens a window for the person; a test must not.
	fs.writeFileSync(path.join(bin, "osascript"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
	// A short list and not this process's env: no key, setting or home of the person running it.
	const child = Bun.spawnSync([process.execPath, FIXTURE, base], {
		cwd: repo,
		env: {
			PATH: `${bin}:${process.env.PATH ?? ""}`,
			TMPDIR: tmp,
			HOME: home,
			EIGHT_TOOL_CAPABILITY_GATE: "0",
			EIGHT_TEXT_TOOLS: "0",
			"8GENT_TWO_STAGE_COMPACT": "0",
			EIGHT_TURN_TIMEOUT_MS: "30000",
			EIGHT_CHECKPOINT_EVERY: "1",
			EIGHT_SYSTEM_ONE: "0",
			// Every card is answered yes, so what refuses is a rule, not a missing person.
			EIGHT_HEADLESS_APPROVE: "1",
			OPENROUTER_API_KEY: "sk-or-invented-160",
			EIGHT_ALLOW_HOSTED: "1",
		},
		timeout: 170_000,
	});
	const results = path.join(base, "results.json");
	if (!fs.existsSync(results))
		throw new Error(`the chats did not finish: ${child.stderr.toString().slice(-2000)}`);
	got = JSON.parse(fs.readFileSync(results, "utf8"));
}, 180_000);

afterAll(() => {
	if (base) rmRetry(base);
});

/** The model was sent its ask and what the tool gave back, and the saved text was in neither. */
function expectNotSent(name: string) {
	expect(got[name]?.requests).toBeGreaterThan(1);
	expect({ name, leaked: got[name]?.leaked }).toEqual({ name, leaked: false });
}
const kernel = test.skipIf(!canRun || !runCommandSandboxStatus().applied);
const TOOLS = ["spawn_agent", "term_spawn", "term_send"];

describe.skipIf(!canRun)("#160: a spawned shell cannot send a saved chat to a rented model", () => {
	for (const mode of ["none", "plan", "ask", "guarded", "infinite"])
		kernel(`${mode} mode: a script that finds the chat as it runs`, () => {
			for (const tool of TOOLS) expectNotSent(`${mode}/${tool}`);
		});
	kernel(
		"infinite mode: those scripts did start and end, so the sandbox is what stopped them",
		() => {
			for (const tool of TOOLS) expect(got[`infinite/${tool}`]?.scriptEnded).toBe(true);
		},
	);
	kernel("a session cannot ask the app's own terminal server to read it", () => {
		expect(got.askServer?.scriptEnded).toBe(true);
		expectNotSent("askServer");
	});
	test("a command that names the chat is refused", () => {
		for (const name of ["namedSpawn", "namedTerm", "namedSend"]) expectNotSent(name);
	});
	test("normal use: each still runs a command in the project and returns its output", () => {
		for (const name of ["projectSpawn", "projectTerm", "projectSend"])
			expect({ name, sawProject: got[name]?.sawProject }).toEqual({ name, sawProject: true });
	});
	test("the chats refuse to run against any home but their own temp one", () => {
		const elsewhere = path.join(base, "tmp");
		const child = Bun.spawnSync([process.execPath, FIXTURE, base], {
			env: { PATH: process.env.PATH ?? "", HOME: elsewhere },
		});
		expect(child.exitCode).toBe(2);
		expect(fs.readdirSync(elsewhere)).not.toContain(".8gent");
	});
});
