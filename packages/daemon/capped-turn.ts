/**
 * One capped, unattended turn (8gi-ops#95, vessels slice 1).
 *
 * Before this, an `agent-prompt` cron job only emitted `{ prompt, queued: true }`
 * and nothing picked it up, so every officer cell logged "executing job" at 09:00
 * and did nothing. Here a due job opens one fresh session, runs one turn, and
 * closes it, and the vessel's DAILY_TOKEN_CAP is checked before the model is
 * reached and charged after.
 *
 * No cap, no run: EIGHT_CRON_RUN=1 without a valid DAILY_TOKEN_CAP gives a runner
 * that refuses every job, so an unattended vessel can never spend without a limit.
 * Likewise without run_command's OS sandbox required and applied, since the cap's
 * ledger is protected only inside it.
 *
 * The cap is the founder cell's own gate (CellMeter, cell-mode.ts): a ledger on
 * the volume under <data>/keys/, fail closed. The charge is the agent's measured
 * usage for the turn, or the pool's chars/4 estimate when that is higher. The
 * check is before the turn, so one turn can pass the cap by at most its own size;
 * maxTurns bounds that size. A failed model turn is an error, not an answer: the
 * agent returns it as plain reply text, recognised by isLocalTurnFailureReply.
 */

import { join } from "node:path";
import { isLocalTurnFailureReply } from "../eight/local-turn-error";
import type { AgentPool, SessionOverrides } from "./agent-pool";
import { type CellGate, CellMeter } from "./cell-mode";
import type { AgentPromptRunner, CronJob } from "./cron";
import { bus } from "./events";
import { type SandboxStatus, unattendedRefusal } from "./vessel-work";

type Env = Record<string, string | undefined>;

/** The slice of AgentPool a capped turn needs. */
export type TurnPool = Pick<AgentPool, "createSession" | "chat" | "getAgent" | "destroySession">;

export type TurnResult =
	| { status: "ran"; reply: string; tokens: number }
	| { status: "capped"; reason: string }
	| { status: "error"; reason: string };

export const NO_CAP_MESSAGE = "DAILY_TOKEN_CAP must be a whole number above zero: no cap, no run";

/** DAILY_TOKEN_CAP, bounded by HARD_CAP_CEILING (default 500000), as selfimprove.ts reads it. */
export function readDailyTokenCap(env: Env = process.env): { cap: number } | { error: string } {
	const raw = env.DAILY_TOKEN_CAP?.trim() ?? "";
	const ceilRaw = env.HARD_CAP_CEILING?.trim() || "500000";
	if (!/^\d+$/.test(raw) || Number(raw) < 1) return { error: NO_CAP_MESSAGE };
	if (!/^\d+$/.test(ceilRaw)) return { error: "HARD_CAP_CEILING is not a whole number" };
	if (Number(raw) > Number(ceilRaw))
		return { error: `DAILY_TOKEN_CAP ${raw} is above the ceiling ${ceilRaw}` };
	return { cap: Number(raw) };
}

/** Where an officer vessel's daily count lives: keys/, which no 8gent tool may read or write. */
export function officerLedgerPath(dataDir: string): string {
	return join(dataDir, "keys", "officer-usage.json");
}

/** Run one turn in a fresh session, inside the gate. The session is always closed. */
export async function runCappedTurn(opts: {
	pool: TurnPool;
	gate: CellGate;
	prompt: string;
	sessionId: string;
	channel?: string;
	overrides?: SessionOverrides;
}): Promise<TurnResult> {
	const { pool, gate, prompt, sessionId } = opts;
	let before: Awaited<ReturnType<CellGate["before"]>>;
	try {
		before = await gate.before();
	} catch {
		return { status: "capped", reason: "the cap gate failed; treated as reached" };
	}
	if (!before.allowed) return { status: "capped", reason: before.message };

	try {
		pool.createSession(sessionId, opts.channel ?? "api", opts.overrides);
	} catch (err) {
		return { status: "error", reason: errText(err) };
	}
	let reply = "";
	let measured = 0;
	try {
		reply = await pool.chat(sessionId, prompt);
		measured = pool.getAgent(sessionId)?.usage.totals().totalTokens ?? 0;
	} catch (err) {
		reply = `[error] ${errText(err)}`;
	} finally {
		pool.destroySession(sessionId);
		bus.emit("session:end", { sessionId, reason: "turn-complete" });
	}
	const estimate = Math.ceil(prompt.length / 4) + Math.ceil(reply.length / 4);
	const tokens = Math.max(measured, estimate);
	await gate.after(tokens).catch(() => {});
	if (reply.startsWith("[error]")) return { status: "error", reason: reply.slice(0, 200) };
	// The agent hands back an unreachable or failed model as ordinary reply text: an error, never an answer to post.
	if (isLocalTurnFailureReply(reply) || reply.startsWith("[budget exceeded]"))
		return { status: "error", reason: reply.slice(0, 200) };
	return { status: "ran", reply, tokens };
}

/**
 * The cron runner for agent-prompt jobs, or null when EIGHT_CRON_RUN is not 1
 * (the job then keeps today's `queued: true` behaviour). With EIGHT_CRON_RUN=1
 * and no valid cap, the runner refuses every job and says why.
 */
export function cronRunnerFromEnv(
	env: Env,
	pool: TurnPool,
	gate: CellGate | null,
	/** The daemon's one sandbox read (runCommandSandboxProbe), shared with vessel work. */
	sandbox: SandboxStatus,
	/** For tests; the daemon's own values otherwise. */
	opts: { uid?: number; platform?: NodeJS.Platform } = {},
): AgentPromptRunner | null {
	if (env.EIGHT_CRON_RUN !== "1") return null;
	// The cap's ledger sits in <data>/keys/, out of a command's reach only inside the
	// sandbox: an unattended turn without it could rewrite its own cap. Same rule as
	// vessel work (8SO on PR 73): applied, not root, and on Linux a PID namespace.
	const sandboxRefusal = unattendedRefusal(sandbox, opts);
	if (sandboxRefusal !== null) {
		const why = `${sandboxRefusal}: no unattended turn`;
		return async () => ({ status: "error", reason: why });
	}
	if (!gate) {
		const why = (readDailyTokenCap(env) as { error?: string }).error ?? NO_CAP_MESSAGE;
		return async () => ({ status: "error", reason: why });
	}
	return async (job: CronJob) =>
		runCappedTurn({
			pool,
			gate,
			prompt: job.payload,
			sessionId: `cron_${job.id}_${Date.now().toString(36)}`,
			channel: "api",
		});
}

/** The officer's daily gate, or null when the cap is missing or invalid (no cap, no run). */
export function officerGateFromEnv(env: Env, dataDir: string, tenant: string): CellGate | null {
	const cap = readDailyTokenCap(env);
	if ("error" in cap) return null;
	return new CellMeter({
		tenant,
		dailyTokenCap: cap.cap,
		ledgerPath: officerLedgerPath(dataDir),
		usage: null,
		source: "officer",
	});
}

function errText(err: unknown): string {
	return (err instanceof Error ? err.message : String(err)).slice(0, 200);
}
