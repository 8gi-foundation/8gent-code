/**
 * term_spawn with an account: what the model can and cannot get. A fake tmux
 * and a fake permission manager record every call, so nothing here needs tmux,
 * a real account or a person. accounts.ts has its own tests.
 */

import { afterAll, beforeEach, describe, expect, mock, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// bun's mock.module outlives this file: keep the real modules and put them back afterwards.
const realTerminalTab = { ...(await import("../terminal-tab/index.js")) };
const realPermissions = { ...(await import("../permissions/index.js")) };

const HOME = realpathSync(mkdtempSync(join(tmpdir(), "term-acct-")));
mkdirSync(join(HOME, ".claude-aoi"));
const runB = realTerminalTab.newTmuxRun(join(HOME, "term"), process.pid);
const LOAD = realTerminalTab.parseAccounts(
	JSON.stringify({ accounts: [{ name: "claude-aoi", cli: "claude", configDir: "~/.claude-aoi" }] }),
	HOME,
);

const spawned: { command: string; extraEnv?: Record<string, string> }[] = [];
const asked: { action: string; details: string; command?: string }[] = [];
let personSays = true;
let policy: "allowed" | "ask" = "allowed";
const savedUnattended = process.env.EIGHT_UNATTENDED;

mock.module("../terminal-tab/index.js", () => ({
	...realTerminalTab,
	loadAccounts: () => LOAD,
	attachInTerminal: async () => {},
	deleteSession: () => {},
	hasTmuxSession: async () => true,
	isTmuxAvailable: () => true,
	killTmuxSession: async () => {},
	listTmuxSessions: async () => [],
	saveSession: () => {},
	sweepDeadRuns: () => [],
	sweepSessionLogs: () => ({ deleted: [], tightened: [] }),
	thisTmuxRun: () => runB,
	spawnTmuxSession: async (o: {
		command: string;
		sessionId: string;
		extraEnv?: Record<string, string>;
	}) => {
		spawned.push({ command: o.command, extraEnv: o.extraEnv });
		return {
			sessionId: o.sessionId,
			command: o.command,
			args: [],
			pid: 1,
			cwd: "/",
			startedAt: new Date().toISOString(),
			logPath: join(HOME, `${o.sessionId}.log`),
		};
	},
}));

mock.module("../permissions/index.js", () => ({
	...realPermissions,
	getPermissionManager: () => ({
		alwaysBlockedReason: () => null,
		checkPermission: () => policy,
		// A person approving the command line itself: never an account.
		requestPermission: async () => true,
		askPerson: async (action: string, details: string, command?: string) => {
			asked.push({ action, details, command });
			return personSays;
		},
	}),
}));

const { executeTermTool } = await import("./term-tools");

afterAll(() => {
	mock.module("../terminal-tab/index.js", () => realTerminalTab);
	mock.module("../permissions/index.js", () => realPermissions);
	if (savedUnattended === undefined) Reflect.deleteProperty(process.env, "EIGHT_UNATTENDED");
	else process.env.EIGHT_UNATTENDED = savedUnattended;
	rmSync(HOME, { recursive: true, force: true });
});

beforeEach(() => {
	spawned.length = 0;
	asked.length = 0;
	personSays = true;
	policy = "allowed";
	Reflect.deleteProperty(process.env, "EIGHT_UNATTENDED");
});

const spawn = async (args: Record<string, unknown>) => executeTermTool("term_spawn", args);

describe("term_spawn with an account", () => {
	test("asks a person, naming the account and that it is rented, then starts it with that folder", async () => {
		const out = JSON.parse(await spawn({ command: "claude", account: "claude-aoi" }));
		expect(out.ok).toBe(true);
		expect(out.account).toBe("claude-aoi");
		expect(asked).toHaveLength(1);
		expect(asked[0].details).toContain('"claude-aoi"');
		expect(asked[0].details).toContain("rented");
		expect(asked[0].command).toContain("rented");
		expect(spawned).toEqual([
			{ command: "claude", extraEnv: { CLAUDE_CONFIG_DIR: join(HOME, ".claude-aoi") } },
		]);
	});

	test("an approved command line does not cover the account: a No from the person starts nothing", async () => {
		policy = "ask"; // the command line itself is approved through requestPermission
		personSays = false;
		const out = await spawn({ command: "claude", account: "claude-aoi" });
		expect(out).toContain("[PERMISSION DENIED]");
		expect(out).toContain("claude-aoi");
		expect(spawned).toHaveLength(0);
	});

	test("asks again for every spawn; one yes is never remembered", async () => {
		await spawn({ command: "claude", account: "claude-aoi" });
		await spawn({ command: "claude", account: "claude-aoi" });
		expect(asked).toHaveLength(2);
	});

	test("refused outright when nobody is present, before any question", async () => {
		process.env.EIGHT_UNATTENDED = "1";
		const out = await spawn({ command: "claude", account: "claude-aoi" });
		expect(out).toContain("nobody is present");
		expect(asked).toHaveLength(0);
		expect(spawned).toHaveLength(0);
	});

	test("an unknown account, a wrong command or any argument is refused before the gate", async () => {
		for (const args of [
			{ command: "claude", account: "nope" },
			{ command: "codex", account: "claude-aoi" },
			{ command: "claude", account: "claude-aoi", args: ["--dangerously-skip-permissions"] },
		]) {
			expect(await spawn(args)).toContain("Nothing was started");
		}
		expect(asked).toHaveLength(0);
		expect(spawned).toHaveLength(0);
	});

	test("the model never gets the tmux socket path, an attach line or the home folder", async () => {
		const raw = await spawn({ command: "claude", account: "claude-aoi" });
		expect(raw).not.toContain(runB.socketPath);
		expect(raw).not.toContain(".sock");
		expect(raw).not.toContain(HOME);
		expect(JSON.parse(raw).logPath).toBeUndefined();
		expect(JSON.parse(raw).attach).toBeUndefined();
		const list = await executeTermTool("term_list", {});
		expect(list).not.toContain(".sock");
		expect(list).not.toContain(HOME);
		expect(JSON.parse(list).accounts).toEqual([
			{ name: "claude-aoi", cli: "claude", rented: true },
		]);
	});

	test("without an account nothing extra is asked or set", async () => {
		const out = JSON.parse(await spawn({ command: "claude" }));
		expect(out.ok).toBe(true);
		expect(asked).toHaveLength(0);
		expect(spawned[0].extraEnv).toBeUndefined();
	});
});
