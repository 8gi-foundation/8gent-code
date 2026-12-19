import { afterEach, beforeEach, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
	NO_CAP_MESSAGE,
	type TurnPool,
	cronRunnerFromEnv,
	officerGateFromEnv,
	officerLedgerPath,
	readDailyTokenCap,
	runCappedTurn,
} from "./capped-turn";
import type { CellGate } from "./cell-mode";
import { type CronJob, setAgentPromptRunner, startCron, stopCron } from "./cron";
import { bus } from "./events";
import type { SandboxStatus } from "./vessel-work";

/** A sandbox that passes the unattended-turn rule, and a host that is not root. */
const OK: SandboxStatus = {
	applied: true,
	mechanism: "seatbelt",
	deniedDirs: [],
	pidIsolated: true,
};
const HOST = { uid: 1000, platform: "darwin" as NodeJS.Platform };

/** A pool that records what reached it and charges a fixed token count per turn. */
function fakePool(tokensPerTurn = 100) {
	const calls: string[] = [];
	const live = new Set<string>();
	const pool = {
		createSession(id: string) {
			live.add(id);
		},
		async chat(_id: string, text: string) {
			calls.push(text);
			return "summary done";
		},
		getAgent: () => ({ usage: { totals: () => ({ totalTokens: tokensPerTurn }) } }),
		destroySession(id: string) {
			live.delete(id);
		},
	} as unknown as TurnPool;
	return { pool, calls, live };
}

let root: string;
const saved = { d: process.env.EIGHT_DATA_DIR, j: process.env.EIGHT_JOBS_DIR };
beforeEach(() => {
	root = fs.mkdtempSync(path.join(os.tmpdir(), "capped-turn-"));
	process.env.EIGHT_DATA_DIR = root;
	process.env.EIGHT_JOBS_DIR = path.join(root, "jobs");
});
afterEach(() => {
	stopCron();
	setAgentPromptRunner(null);
	for (const [k, v] of [
		["EIGHT_DATA_DIR", saved.d],
		["EIGHT_JOBS_DIR", saved.j],
	] as const) {
		if (v === undefined) delete process.env[k];
		else process.env[k] = v;
	}
	fs.rmSync(root, { recursive: true, force: true });
});

test("no DAILY_TOKEN_CAP, no gate: an unattended vessel never runs uncapped", () => {
	expect(readDailyTokenCap({})).toEqual({ error: NO_CAP_MESSAGE });
	expect(readDailyTokenCap({ DAILY_TOKEN_CAP: "0" })).toEqual({ error: NO_CAP_MESSAGE });
	expect(readDailyTokenCap({ DAILY_TOKEN_CAP: "abc" })).toEqual({ error: NO_CAP_MESSAGE });
	expect("error" in readDailyTokenCap({ DAILY_TOKEN_CAP: "900000" })).toBe(true);
	expect(readDailyTokenCap({ DAILY_TOKEN_CAP: "50000" })).toEqual({ cap: 50000 });
	expect(officerGateFromEnv({}, root, "8to")).toBeNull();
});

test("a turn runs in a fresh session that is closed, and ends turn-complete", async () => {
	const { pool, calls, live } = fakePool();
	const ends: string[] = [];
	bus.on("session:end", (e) => ends.push(e.reason));
	const gate = officerGateFromEnv({ DAILY_TOKEN_CAP: "1000" }, root, "8to") as CellGate;
	const r = await runCappedTurn({ pool, gate, prompt: "do it", sessionId: "s1" });
	expect(r).toEqual({ status: "ran", reply: "summary done", tokens: 100 });
	expect(calls).toEqual(["do it"]);
	expect(live.size).toBe(0);
	expect(ends).toContain("turn-complete");
});

test("the cap stops the model: past DAILY_TOKEN_CAP the next turn never reaches chat()", async () => {
	const { pool, calls } = fakePool(600);
	const gate = officerGateFromEnv({ DAILY_TOKEN_CAP: "1000" }, root, "8to") as CellGate;
	expect((await runCappedTurn({ pool, gate, prompt: "a", sessionId: "s1" })).status).toBe("ran");
	expect((await runCappedTurn({ pool, gate, prompt: "b", sessionId: "s2" })).status).toBe("ran");
	const third = await runCappedTurn({ pool, gate, prompt: "c", sessionId: "s3" });
	expect(third.status).toBe("capped");
	expect(calls).toEqual(["a", "b"]);
	// The day's count is on the volume, so a restart does not reset it.
	const ledger = JSON.parse(fs.readFileSync(officerLedgerPath(root), "utf8"));
	expect(ledger.tokens).toBe(1200);
	const again = officerGateFromEnv({ DAILY_TOKEN_CAP: "1000" }, root, "8to") as CellGate;
	expect((await runCappedTurn({ pool, gate: again, prompt: "d", sessionId: "s4" })).status).toBe(
		"capped",
	);
	expect(calls).toEqual(["a", "b"]);
});

test("an unreachable model is an error, not an answer", async () => {
	// What the agent returns when the model endpoint is down: plain reply text.
	const { pool } = fakePool();
	pool.chat = async () =>
		"The local model endpoint (http://localhost:11434/v1/chat/completions) is not reachable. Is LM Studio or Ollama running? (ECONNREFUSED)";
	const gate = officerGateFromEnv({ DAILY_TOKEN_CAP: "1000" }, root, "8to") as CellGate;
	const r = await runCappedTurn({ pool, gate, prompt: "x", sessionId: "s" });
	expect(r.status).toBe("error");
});

test("a gate that throws is a stop", async () => {
	const { pool, calls } = fakePool();
	const gate: CellGate = {
		before: () => Promise.reject(new Error("boom")),
		after: async () => {},
	};
	expect((await runCappedTurn({ pool, gate, prompt: "x", sessionId: "s" })).status).toBe("capped");
	expect(calls).toEqual([]);
});

test("cron runner: off unless EIGHT_CRON_RUN=1; on without a cap it refuses every job", async () => {
	const { pool, calls } = fakePool();
	expect(cronRunnerFromEnv({}, pool, null, OK, HOST)).toBeNull();
	const refusing = cronRunnerFromEnv({ EIGHT_CRON_RUN: "1" }, pool, null, OK, HOST);
	expect(refusing).not.toBeNull();
	const r = await refusing!({ id: "j", payload: "p" } as CronJob);
	expect(r).toEqual({ status: "error", reason: NO_CAP_MESSAGE });
	expect(calls).toEqual([]);
});

test("cron runner: without run_command's OS sandbox it refuses every job, cap or not", async () => {
	const { pool, calls } = fakePool();
	const gate = officerGateFromEnv({ DAILY_TOKEN_CAP: "1000" }, root, "8to");
	const runner = cronRunnerFromEnv(
		{ EIGHT_CRON_RUN: "1" },
		pool,
		gate,
		{ applied: false, reason: "bwrap not installed" },
		HOST,
	);
	const r = await runner!({ id: "j", payload: "p" } as CronJob);
	expect(r.status).toBe("error");
	expect((r as { reason: string }).reason).toContain("bwrap not installed");
	expect(calls).toEqual([]);
});

test("8SO on PR 73: cron refuses as root, and on Linux without bwrap's own PID namespace (mount-only host)", async () => {
	const { pool, calls } = fakePool();
	const gate = officerGateFromEnv({ DAILY_TOKEN_CAP: "1000" }, root, "8to");
	const bwrap = { applied: true as const, mechanism: "bwrap", deniedDirs: [], pidIsolated: true };
	const mountOnly = {
		...bwrap,
		pidIsolated: false,
		isolationReason: "bwrap runs without --unshare-pid --proc /proc",
	};
	const job = { id: "j", payload: "p" } as CronJob;
	const reason = async (sandbox: SandboxStatus, uid: number, platform: NodeJS.Platform) => {
		const runner = cronRunnerFromEnv({ EIGHT_CRON_RUN: "1" }, pool, gate, sandbox, {
			uid,
			platform,
		});
		const r = await (runner as NonNullable<typeof runner>)(job);
		return r.status === "error" ? r.reason : r.status;
	};
	// A mount-only host is "applied" since PR 73; cron must still refuse it on Linux.
	expect(await reason(mountOnly, 1000, "linux")).toContain("not in its own PID namespace");
	expect(await reason(mountOnly, 1000, "linux")).toContain("no unattended turn");
	// Root, on any platform.
	expect(await reason(bwrap, 0, "linux")).toContain("runs as root (uid 0)");
	expect(await reason({ ...bwrap, mechanism: "seatbelt" }, 0, "darwin")).toContain("uid 0");
	// Seatbelt claimed on Linux is not bwrap: refused.
	expect(await reason({ ...bwrap, mechanism: "seatbelt" }, 1000, "linux")).toContain(
		"PID namespace",
	);
	expect(calls).toEqual([]);
	// Isolated bwrap as a normal user: the turn runs.
	expect(await reason(bwrap, 1000, "linux")).toBe("ran");
	expect(calls).toEqual(["p"]);
});

function agentJob(): CronJob {
	return {
		id: "daily-ceo-summary",
		name: "CEO Daily Summary",
		expression: "0 9 * * *",
		type: "agent-prompt",
		payload: "Generate a brief daily summary",
		enabled: true,
		lastRun: null,
		nextRun: null,
		recurring: true,
	};
}

test("a due agent-prompt job really runs one turn, not `queued: true`", async () => {
	const { pool, calls } = fakePool();
	const gate = officerGateFromEnv({ DAILY_TOKEN_CAP: "1000" }, root, "8to");
	setAgentPromptRunner(cronRunnerFromEnv({ EIGHT_CRON_RUN: "1" }, pool, gate, OK, HOST));
	const results: unknown[] = [];
	bus.on("tool:result", (e) => {
		if (e.tool === "cron:agent-prompt") results.push(e.output);
	});
	fs.writeFileSync(path.join(root, "cron.json"), JSON.stringify([agentJob()]));
	await startCron(); // a never-run job is overdue: catchup runs it once
	expect(calls).toEqual(["Generate a brief daily summary"]);
	expect(results).toEqual([{ status: "ran", tokens: 100 }]);
	const saved = JSON.parse(fs.readFileSync(path.join(root, "cron.json"), "utf8"));
	expect(saved[0].lastFailure).toBeNull();
});

test("a capped cron job makes no model call and is not a failure", async () => {
	const { pool, calls } = fakePool();
	fs.mkdirSync(path.dirname(officerLedgerPath(root)), { recursive: true });
	const day = new Date().toISOString().slice(0, 10);
	fs.writeFileSync(officerLedgerPath(root), JSON.stringify({ day, tokens: 5000 }));
	const gate = officerGateFromEnv({ DAILY_TOKEN_CAP: "1000" }, root, "8to");
	setAgentPromptRunner(cronRunnerFromEnv({ EIGHT_CRON_RUN: "1" }, pool, gate, OK, HOST));
	fs.writeFileSync(path.join(root, "cron.json"), JSON.stringify([agentJob()]));
	await startCron();
	expect(calls).toEqual([]);
	const saved = JSON.parse(fs.readFileSync(path.join(root, "cron.json"), "utf8"));
	expect(saved[0].lastFailure).toBeNull();
	expect(saved[0].lastRun).not.toBeNull();
});

test("without a runner the old behaviour stands: the prompt is only queued", async () => {
	const results: unknown[] = [];
	bus.on("tool:result", (e) => {
		if (e.tool === "cron:agent-prompt") results.push(e.output);
	});
	fs.writeFileSync(path.join(root, "cron.json"), JSON.stringify([agentJob()]));
	await startCron();
	expect(results).toEqual([{ prompt: "Generate a brief daily summary", queued: true }]);
});
