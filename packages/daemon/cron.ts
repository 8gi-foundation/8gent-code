/**
 * Cron - Job scheduler for the daemon.
 *
 * Supports cron expressions, one-shot and recurring jobs,
 * persistence to ~/.8gent/cron.json, and restart catchup.
 */

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { assertCronPathSafe, parseCronFile, writeCronFileAtomic } from "../cron/index";
import { writeJobFile } from "../core/job-file";
import { killProcessTree, shellInvocation, spawnShell } from "../core/shell";
import { getDataDir } from "./data-dir";
import { bus } from "./events";
import { tickRoutines } from "./routines-tick";

export type JobType = "shell" | "agent-prompt" | "webhook";

export interface CronJob {
	id: string;
	name: string;
	expression: string; // cron expression: "*/30 * * * *" or "once:ISO8601"
	type: JobType;
	payload: string; // shell command, prompt text, or webhook URL
	enabled: boolean;
	lastRun: string | null;
	nextRun: string | null;
	recurring: boolean;
	/**
	 * Exit code of the last shell run, or null when it has never run or the job
	 * is not a shell job. Persisted, because `lastRun` alone cannot tell a
	 * 03:00 failure from a 03:00 success once the process that saw it is gone.
	 */
	lastExitCode?: number | null;
	/** Why the last run failed, or null. Persisted for the same reason. */
	lastFailure?: string | null;
	/**
	 * Wall-clock cap for a shell job, in seconds. The process is killed when it
	 * is exceeded and the run records `timed out after Ns` rather than a bare
	 * non-zero exit. Structural, not estimated: unlike a spend cap, a kill
	 * cannot overshoot.
	 */
	timeoutSeconds?: number | null;
	/** agent-prompt only, EIGHT_CRON_WHEN=1: shell check run before queuing; exit 0 queues, other exits skip. */
	when?: string;
	/** After this many consecutive skips the job runs without checking. */
	maxSkips?: number;
	/** Consecutive skips so far (written by the gate). */
	skips?: number;
}

/** cron.json under the data dir (EIGHT_DATA_DIR, then os.homedir()/.8gent; #4111). */
export function cronPath(): string {
	return join(getDataDir(), "cron.json");
}

let jobs: CronJob[] = [];
/** Rows in cron.json this module cannot run. Kept so a rewrite never deletes them. */
let rejected: unknown[] = [];
let tickTimer: ReturnType<typeof setInterval> | null = null;

/**
 * What runs an agent-prompt job (8gi-ops#95). Null keeps the old behaviour, a
 * `queued: true` event nothing consumes. The daemon sets it only under
 * EIGHT_CRON_RUN=1, to capped-turn.ts's runner, which refuses without a cap.
 */
export type AgentPromptRunner = (
	job: CronJob,
) => Promise<
	| { status: "ran"; reply: string; tokens: number }
	| { status: "capped"; reason: string }
	| { status: "error"; reason: string }
>;
let agentPromptRunner: AgentPromptRunner | null = null;

export function setAgentPromptRunner(fn: AgentPromptRunner | null): void {
	agentPromptRunner = fn;
}

/** Last refusal logged, so a tick every minute does not repeat it. */
let lastReadRefusal = "";

function readFromDisk(): { rows: CronJob[]; rejected: unknown[] } | null {
	try {
		if (existsSync(cronPath())) assertCronPathSafe(cronPath(), "read");
		const parsed = parseCronFile(readFileSync(cronPath(), "utf-8"));
		if (!parsed) {
			console.log("[cron] cron.json is not readable right now, keeping the jobs in memory");
			return null;
		}
		lastReadRefusal = "";
		return { rows: parsed.rows as unknown as CronJob[], rejected: parsed.rejected };
	} catch (err) {
		const why = err instanceof Error ? err.message : String(err);
		if (why !== lastReadRefusal) console.log(`[cron] not loading cron.json: ${why}`);
		lastReadRefusal = why;
		return null;
	}
}

/** Ids present in cron.json at the last read, to tell "removed elsewhere" from "not saved yet". */
let synced = new Set<string>();

export async function loadJobs(): Promise<CronJob[]> {
	const disk = readFromDisk();
	jobs = disk?.rows ?? [];
	rejected = disk?.rejected ?? [];
	synced = new Set(jobs.map((j) => j.id));
	return jobs;
}

/**
 * Pick up rows added, removed or edited in cron.json by another writer (`8gent cron add`)
 * so they go live without a restart. In-memory run state (lastRun, nextRun, skips) wins.
 * With `keepMine`, rows already in memory are left untouched (used before a save, so a
 * one-shot this process just disabled is not re-enabled by the older disk copy).
 */
function refreshFromDisk(keepMine: boolean): void {
	const disk = readFromDisk();
	if (!disk) return;
	const onDisk = new Map(disk.rows.map((r) => [r.id, r]));
	const merged: CronJob[] = [];
	for (const mine of jobs) {
		const theirs = onDisk.get(mine.id);
		if (!theirs) {
			if (!synced.has(mine.id)) merged.push(mine); // added here, not saved yet
			continue; // removed elsewhere
		}
		if (!keepMine) {
			// In place, never a new object: a run that spans a tick holds this one and
			// writes its result (lastExitCode, lastFailure, lastRun, enabled) to it.
			const { lastRun, nextRun, skips } = mine;
			for (const key of Object.keys(mine)) {
				if (!(key in theirs)) delete (mine as unknown as Record<string, unknown>)[key];
			}
			Object.assign(mine, theirs, { lastRun, nextRun, skips });
		}
		merged.push(mine);
	}
	const have = new Set(jobs.map((j) => j.id));
	for (const row of disk.rows) if (!have.has(row.id)) merged.push(row);
	jobs = merged;
	rejected = disk.rejected;
	synced = new Set(disk.rows.map((r) => r.id));
}

async function saveJobs(): Promise<void> {
	refreshFromDisk(true);
	const disk = readFromDisk();
	if (!disk && existsSync(cronPath())) return; // cut-off file: never write over it
	try {
		writeCronFileAtomic(cronPath(), JSON.stringify([...jobs, ...rejected], null, 2));
	} catch (err) {
		console.error("[cron] not saving cron.json:", String(err));
		return;
	}
	synced = new Set(jobs.map((j) => j.id));
}

/** Parse a simple cron expression and check if it matches the current minute */
function matchesCron(expr: string, now: Date): boolean {
	if (typeof expr !== "string") return false;
	if (expr.startsWith("once:")) {
		const target = new Date(expr.slice(5));
		return Math.abs(now.getTime() - target.getTime()) < 60_000;
	}

	const parts = expr.split(/\s+/);
	if (parts.length !== 5) return false;

	const fields = [
		now.getMinutes(),
		now.getHours(),
		now.getDate(),
		now.getMonth() + 1,
		now.getDay(),
	];

	return parts.every((part, i) => {
		if (part === "*") return true;
		if (part.startsWith("*/")) {
			const step = Number.parseInt(part.slice(2), 10);
			return fields[i] % step === 0;
		}
		const vals = part.split(",").map(Number);
		return vals.includes(fields[i]);
	});
}

const WHEN_TIMEOUT_MS = 5_000;
const WHEN_KILL_GRACE_MS = 500;

type WhenExit = { code: number | null; signal: string | null } | "timeout" | "error";

/**
 * Run a job's `when` check. Returns "run" or "skip". Anything that stops the
 * check from giving a real answer (spawn failure, exit 126/127, signal,
 * timeout) fails open: the job runs as it would without a check. The check
 * runs in its own process group, which is always killed before returning, so
 * background or TERM-trapping children cannot outlive it.
 */
async function whenGate(job: CronJob): Promise<"run" | "skip"> {
	const skips = job.skips ?? 0;
	if (job.maxSkips && job.maxSkips > 0 && skips >= job.maxSkips) {
		console.log(`[cron] when: ${job.name} skipped ${skips} times, running anyway`);
		return "run";
	}
	const command = job.when as string;
	bus.emit("tool:start", { sessionId: "cron", tool: "cron:when", input: command });
	const startMs = Date.now();
	let result: WhenExit = "error";
	let pid: number | undefined;
	try {
		const child = spawnShell(command, { stdio: "ignore", processGroup: true });
		pid = child.pid;
		const exited = new Promise<WhenExit>((resolve) => {
			child.once("exit", (code, signal) => resolve({ code, signal }));
			child.once("error", () => resolve("error"));
		});
		let timer: ReturnType<typeof setTimeout> | undefined;
		const timedOut = new Promise<"timeout">((r) => {
			timer = setTimeout(() => r("timeout"), WHEN_TIMEOUT_MS);
		});
		result = await Promise.race([exited, timedOut]);
		clearTimeout(timer);
		if (result === "timeout") {
			killProcessTree(pid, "SIGTERM");
			await Promise.race([exited, Bun.sleep(WHEN_KILL_GRACE_MS)]);
		}
	} catch {
		result = "error";
	} finally {
		killProcessTree(pid, "SIGKILL");
	}
	const exitCode = typeof result === "object" ? result.code : null;
	const failed =
		typeof result !== "object" || result.signal !== null || exitCode === 126 || exitCode === 127;
	const outcome = exitCode === 0 ? "run" : failed ? "failed-open" : "skip";
	bus.emit("tool:result", {
		sessionId: "cron",
		tool: "cron:when",
		output: { command, exitCode, outcome },
		durationMs: Date.now() - startMs,
	});
	if (outcome === "failed-open") {
		const why =
			typeof result === "string"
				? result
				: result.signal
					? `signal ${result.signal}`
					: `exit ${exitCode}`;
		console.log(`[cron] when: ${job.name} check failed (${why}), running anyway`);
	}
	return outcome === "skip" ? "skip" : "run";
}

/**
 * The first line of a job's error output, as a suffix for a failure message.
 *
 * The checks print their explanation on stderr - the milestone check names
 * the milestone that drifted - so the reason a job failed is only there. It is
 * bounded: one line, and short enough that the job file stays readable.
 */
export function whyOf(stderr: string): string {
	const line = stderr
		.split("\n")
		.map((l) => l.trim())
		.find((l) => l.length > 0);
	if (!line) return "";
	return `: ${line.length > 160 ? `${line.slice(0, 157)}...` : line}`;
}

async function executeJob(job: CronJob): Promise<void> {
	if (process.env.EIGHT_CRON_WHEN === "1" && job.type === "agent-prompt" && job.when) {
		if ((await whenGate(job)) === "skip") {
			job.skips = (job.skips ?? 0) + 1;
			console.log(`[cron] when: ${job.name} skipped (${job.skips} in a row)`);
			if (!job.recurring) {
				job.enabled = false;
				console.log(`[cron] when: ${job.name} is a one-shot, skip consumed it, will not run`);
			}
			await saveJobs();
			return;
		}
		job.skips = 0;
	}
	console.log(`[cron] executing job: ${job.name} (${job.type})`);
	bus.emit("tool:start", {
		sessionId: "cron",
		tool: `cron:${job.type}`,
		input: job.payload,
	});

	const startMs = Date.now();
	let failure: string | null = null;
	reportCron(job, "running", { last: job.lastRun });
	try {
		let output: unknown;
		if (job.type === "shell") {
			const sh = shellInvocation(job.payload);
			const proc = Bun.spawn([sh.file, ...sh.args], {
				stdout: "pipe",
				stderr: "pipe",
				windowsHide: true,
				windowsVerbatimArguments: sh.windowsVerbatimArguments,
			});
			// A wall-clock kill is the only bound here that actually stops the
			// work. A spend estimate can be checked after the response has
			// already been paid for; killing the process tree cannot overshoot.
			const timeoutMs = job.timeoutSeconds ? job.timeoutSeconds * 1000 : 0;
			let timedOut = false;
			const killTimer =
				timeoutMs > 0
					? setTimeout(() => {
							timedOut = true;
							proc.kill();
						}, timeoutMs)
					: undefined;
			// Both streams are read, and both are read while the process runs:
			// reading one after the process exits can deadlock on a full pipe,
			// and reading only stdout throws away the explanation. A control
			// that says "exited 1" without saying why is a finding nobody can
			// act on.
			const [stdoutText, stderrText, code] = await Promise.all([
				new Response(proc.stdout).text(),
				new Response(proc.stderr).text(),
				proc.exited,
			]);
			output = stdoutText;
			clearTimeout(killTimer);
			job.lastExitCode = code;
			if (timedOut) failure = `timed out after ${job.timeoutSeconds}s`;
			else if (code !== 0) failure = `exited ${code}${whyOf(stderrText)}`;
			if (code !== 0)
				bus.emit("agent:error", {
					sessionId: "cron",
					error: `cron job ${job.name} exited ${code}`,
				});
		} else if (job.type === "webhook") {
			const res = await fetch(job.payload, { method: "POST" });
			output = { status: res.status };
		} else if (agentPromptRunner) {
			// agent-prompt, EIGHT_CRON_RUN=1: one capped turn in a fresh session.
			const r = await agentPromptRunner(job);
			output = r.status === "ran" ? { status: r.status, tokens: r.tokens } : r;
			if (r.status === "error") failure = r.reason;
			else
				console.log(
					`[cron] ${job.name}: ${r.status === "ran" ? `ran, ${r.tokens} tokens` : r.reason}`,
				);
		} else {
			// agent-prompt without a runner: an event nothing consumes (the old behaviour).
			output = { prompt: job.payload, queued: true };
		}

		bus.emit("tool:result", {
			sessionId: "cron",
			tool: `cron:${job.type}`,
			output,
			durationMs: Date.now() - startMs,
		});
	} catch (err) {
		failure = String(err).slice(0, 120);
		bus.emit("agent:error", { sessionId: "cron", error: String(err) });
	}

	job.lastRun = new Date().toISOString();
	// Written before saveJobs so the outcome survives the process. `lastRun`
	// alone records that a job ran, not whether it worked.
	job.lastFailure = failure;
	if (!job.recurring) job.enabled = false;
	await saveJobs();
	// A failed run stays visible until someone looks; a clean one moves to done.
	if (failure) {
		reportCron(job, "waiting-on-you", {
			last: job.lastRun,
			waitingOn: `check ${job.name}: ${failure}`,
			stage: "failed",
		});
	} else {
		reportCron(job, "done", { last: job.lastRun, stage: "finished" });
	}
}

/** One Control-tab row per durable job (#5073). Written on start, on a failure, on finish. */
function reportCron(
	job: CronJob,
	state: "running" | "done" | "waiting-on-you",
	more: { last?: string | null; waitingOn?: string; stage?: string },
): void {
	writeJobFile({
		kind: "cron",
		name: `cron-${job.name}`,
		state,
		stage: more.stage ?? (state === "running" ? job.type : ""),
		last: more.last ?? null,
		next: job.nextRun,
		waitingOn: more.waitingOn ?? null,
		detail: "",
	});
}

function tick(): void {
	const now = new Date();
	// Saved routines (scouts by default): RoutineManager.tick had no caller before #4926.
	void tickRoutines({ now });
	refreshFromDisk(false);
	for (const job of jobs) {
		if (!job.enabled) continue;
		if (matchesCron(job.expression, now)) {
			executeJob(job).catch((err) => console.error("[cron] tick error:", err));
		}
	}
}

/**
 * Period in minutes for the plain cron forms, or null when it cannot be
 * derived. Null means "do not guess": a range, a list or a `once:` one-shot is
 * left alone rather than caught up on a schedule nobody declared.
 */
function periodMinutes(expression: string): number | null {
	const parts = expression.trim().split(/\s+/);
	if (parts.length !== 5) return null;
	const [minute, hour] = parts;
	if (minute.startsWith("*/")) {
		const step = Number.parseInt(minute.slice(2), 10);
		return Number.isFinite(step) && step > 0 ? step : null;
	}
	if (/^\d+$/.test(minute) && hour === "*") return 60;
	if (/^\d+$/.test(minute) && /^\d+$/.test(hour)) return 1440;
	return null;
}

/**
 * Run each overdue job once, then resume the normal schedule.
 *
 * ONE activation, never a backlog. Every scheduler that has solved this
 * coalesces: systemd's `Persistent=true` triggers "if it would have been
 * triggered at least once during the time when the timer was inactive", and
 * "if a calendar timer elapsed more than once … the timer will only result in
 * a single service activation". anacron asks only "has this run in the last n
 * days". A three-day outage must produce one run, not seventy-two.
 *
 * Two defects this replaces:
 *
 *   - it only handled `*&#47;N` step expressions, so every fixed-minute job in
 *     this repo (`5 * * * *`, `0 9 * * *`) could never catch up at all;
 *   - it skipped `lastRun: null` entirely, so a job that had never completed a
 *     run could only ever start by a tick landing exactly on its minute - for
 *     a daily job, a one-in-1440 chance per day, and zero on any day the
 *     daemon was restarted after 09:00.
 *
 * A never-run job is therefore treated as overdue and started once. That is
 * the same rule, not a special case: the deadline passed while nothing was
 * watching.
 */
async function catchup(): Promise<void> {
	const now = new Date();
	for (const job of jobs) {
		if (!job.enabled) continue;
		const period = periodMinutes(job.expression);
		if (period === null) continue;

		if (!job.lastRun) {
			console.log(`[cron] catchup: ${job.name} has never run, starting it once`);
			await executeJob(job);
			continue;
		}

		const gapMinutes = (now.getTime() - new Date(job.lastRun).getTime()) / 60_000;
		if (gapMinutes > period * 1.5) {
			console.log(
				`[cron] catchup: running missed job ${job.name} (${Math.round(gapMinutes)}m since last run, period ${period}m)`,
			);
			await executeJob(job);
		}
	}
}

export async function startCron(): Promise<void> {
	await loadJobs();
	await catchup();
	// Tick every 60 seconds
	tickTimer = setInterval(tick, 60_000);
}

export function stopCron(): void {
	if (tickTimer) {
		clearInterval(tickTimer);
		tickTimer = null;
	}
}

export function addJob(job: CronJob): void {
	jobs.push(job);
	saveJobs().catch(console.error);
}

export function removeJob(id: string): boolean {
	const idx = jobs.findIndex((j) => j.id === id);
	if (idx === -1) return false;
	jobs.splice(idx, 1);
	saveJobs().catch(console.error);
	return true;
}

export function getJobs(): CronJob[] {
	return [...jobs];
}

/** Return the next job that is due (used by heartbeat) */
export function getNextDueJob(): CronJob | null {
	const now = new Date();
	for (const job of jobs) {
		if (!job.enabled) continue;
		if (matchesCron(job.expression, now)) return job;
	}
	return null;
}
