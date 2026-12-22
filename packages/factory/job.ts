/**
 * The durable job file: one per task, and it is also the claim lock.
 *
 * Why this exists. On 2026-11-10 the same task was started twice by the factory
 * and the two copies ran side by side. The cause was not a race in a scheduler:
 * the state of a task was spread across three places - a table, a MERGE-OK ledger
 * and a queue - and none of them owned the task. A worker could claim work that
 * another worker had already claimed, because nothing recorded the claim.
 *
 * So the state lives in ONE file per task, and taking the file IS taking the
 * task. The lock is the same primitive the work queue uses (packages/daemon/queue.ts):
 * one writer per file, created atomically, with a stale owner taken over by a
 * rename so two takers cannot both win.
 *
 * Three properties, and they are the point:
 *
 *   1. It is the lock. A worker claims by taking the file; a second worker that
 *      sees a live claim does not start.
 *   2. It is the record. Every review round is appended, never overwritten, so
 *      "which round did we get to" is answerable without reading a chat log.
 *   3. It is durable. It survives the session that produced it, so a machine
 *      that dies mid-build resumes from the file rather than from nothing.
 *
 * Nothing here knows about a model, a provider, or an agent harness. That is
 * deliberate: the factory's own routing decides which model a round needs, and
 * the file records what happened without caring why.
 */

import { createHash, randomBytes } from "node:crypto";
import {
	existsSync,
	mkdirSync,
	readFileSync,
	readdirSync,
	renameSync,
	statSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";

import { getDataSubDir } from "../daemon/data-dir";
import { acquireLock, releaseLock } from "../daemon/queue";

/** Where a task is in the pipeline. */
export type JobState = "intake" | "spec" | "build" | "gate" | "review" | "approve" | "done";

export const JOB_STATES: readonly JobState[] = [
	"intake",
	"spec",
	"build",
	"gate",
	"review",
	"approve",
	"done",
];

/**
 * The moves the pipeline allows.
 *
 * A task that fails the gate goes back to `build`, and a task that fails review
 * goes back to `build` too: the builder is the one that has to answer it. There
 * is no "retry" state, because retrying is the same as building again and a
 * second name for it would be a second thing to keep in sync.
 *
 * `intake -> done` is the reject path: the intake decided this is not worth
 * building. It is the only way to reach `done` without passing review, and it
 * says so in the history.
 */
export const LEGAL_TRANSITIONS: Readonly<Record<JobState, readonly JobState[]>> = {
	intake: ["spec", "done"],
	spec: ["build"],
	build: ["gate"],
	gate: ["build", "review"],
	review: ["build", "approve"],
	approve: ["done", "build"],
	done: [],
};

/** One review round. Appended, never rewritten. */
export interface JobRound {
	/** 1-based. The n-th time this task went through review. */
	round: number;
	/** Who reviewed: a model id, a reviewer name, an agent code. */
	reviewer: string;
	verdict: "pass" | "fail";
	/** What the reviewer objected to. Empty on a pass. */
	findings: string[];
	at: string;
}

/** A question the pipeline could not answer on its own. */
export interface JobBlock {
	question: string;
	reason: string;
	asked_by: string;
	asked_at: string;
	answer?: string;
	answered_by?: string;
	answered_at?: string;
}

/** Who holds the task right now, and since when. */
export interface JobClaim {
	worker: string;
	pid: number;
	at: string;
}

/** One recorded move. The whole life of the task, in order. */
export interface JobHistoryEntry {
	at: string;
	from: JobState | null;
	to: JobState | null;
	by: string;
	note?: string;
}

export interface JobFile {
	id: string;
	title: string;
	/** Where the task came from: an issue number, a URL, a person. */
	source?: string;
	state: JobState;
	claim?: JobClaim;
	/** Set when the task is waiting on a person. Not a state: a task can be blocked at any state. */
	block?: JobBlock;
	rounds: JobRound[];
	artifacts: {
		spec?: string;
		build?: string;
		gate_log?: string;
		pr?: string;
	};
	timing: {
		created_at: string;
		started_at?: string;
		ended_at?: string;
		elapsed_ms?: number;
	};
	cost: {
		/** Estimated US dollars by model. An estimate at list prices, not a bill. */
		by_model: Record<string, number>;
		total_usd: number;
	};
	history: JobHistoryEntry[];
	/**
	 * Tamper-evidence over every other field. Recomputed on write, verified on
	 * read; a file that was edited by hand is refused rather than believed.
	 */
	chain: string;
}

/** A job id becomes a path, so it may not contain a separator or a dot-dot. */
export const JOB_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

/** A job file that grew past this is refused rather than parsed. */
export const MAX_JOB_BYTES = 1024 * 1024;

/**
 * Canonical JSON: object keys in sorted order, so the same content always
 * hashes the same way regardless of how it was written.
 */
function stableStringify(value: unknown): string {
	if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
	if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
	const entries = Object.entries(value as Record<string, unknown>)
		.filter(([, v]) => v !== undefined)
		.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
	return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableStringify(v)}`).join(",")}}`;
}

/**
 * The tamper-evidence over the whole file.
 *
 * It covers every field except itself, so editing `state` by hand - to skip the
 * pipeline - breaks it, and so does deleting a round. The point is that the job
 * file is the only record of the task: if it can be edited without detection
 * then it is a suggestion, not a record.
 */
export function computeChain(job: Omit<JobFile, "chain">): string {
	const { chain: _ignored, ...rest } = job as JobFile;
	return createHash("sha256").update(stableStringify(rest)).digest("hex");
}

/**
 * The shape a job file must have.
 *
 * A file that does not match is refused, not cast. The earlier version did
 * `JSON.parse(raw) as JobFile` and believed it, so a truncated file made
 * `appendRound` throw a TypeError about spread syntax - a crash, in a tool
 * whose whole job is to be the thing that does not crash.
 */
function validateJob(raw: unknown, path: string): JobFile {
	const fail = (why: string): never => {
		throw new Error(`factory: ${path} is not a valid job file (${why})`);
	};
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return fail("not an object");
	const j = raw as Record<string, unknown>;
	if (typeof j.id !== "string" || !JOB_ID_RE.test(j.id)) return fail("no usable id");
	if (typeof j.title !== "string") return fail("no title");
	if (typeof j.state !== "string" || !JOB_STATES.includes(j.state as JobState)) {
		return fail(`unknown state ${JSON.stringify(j.state)}`);
	}
	if (!Array.isArray(j.rounds)) return fail("rounds is not an array");
	if (!Array.isArray(j.history)) return fail("history is not an array");
	if (!j.timing || typeof j.timing !== "object") return fail("no timing");
	if (!j.cost || typeof j.cost !== "object") return fail("no cost");
	return raw as JobFile;
}

/**
 * The same job with its chain recomputed.
 *
 * Every function that returns a changed job goes through here, so the chain on
 * a job object is never stale. `writeJob` recomputes it anyway - it is the
 * authoritative writer - but a caller that inspects the returned object before
 * writing it should not see a chain that does not match.
 */
function withChain(job: JobFile): JobFile {
	return { ...job, chain: computeChain(job) };
}

/** The directory holding the job files. */
export function jobsDir(): string {
	return getDataSubDir("factory", "jobs");
}

/** The path of one job file. */
export function jobPath(id: string): string {
	if (!JOB_ID_RE.test(id)) {
		throw new Error(
			`factory: job id "${id}" is not usable as a file name (letters, digits, dot, dash, underscore; 1-128 chars)`,
		);
	}
	return join(jobsDir(), `${id}.json`);
}

/** The lock file beside a job file. Taking it IS claiming the task. */
export function jobLockPath(id: string): string {
	return `${jobPath(id)}.lock`;
}

/** Read one job, or null when there is none. */
export function readJob(id: string): JobFile | null {
	const path = jobPath(id);
	if (!existsSync(path)) return null;
	const size = statSync(path).size;
	if (size > MAX_JOB_BYTES) {
		throw new Error(
			`factory: ${path} is ${size} bytes, over the ${MAX_JOB_BYTES} limit; it is not a job file this tool wrote`,
		);
	}
	const raw = readFileSync(path, "utf8");
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch (err) {
		throw new Error(
			`factory: ${path} is not valid JSON (${(err as Error).message}); it is the only record of this task, so it is not overwritten`,
		);
	}
	const job = validateJob(parsed, path);
	const expected = computeChain(job);
	if (job.chain !== expected) {
		throw new Error(
			`factory: ${path} does not match its own checksum; it was edited outside the factory, so it is refused rather than trusted`,
		);
	}
	return job;
}

/**
 * Write a job file atomically.
 *
 * A torn write would leave a task with no record, and the next reader would
 * treat it as a task that never ran. So the new content goes to a private temp
 * file in the same directory and is renamed into place, which is atomic on the
 * same filesystem.
 */
export function writeJob(job: JobFile): string {
	const path = jobPath(job.id);
	const dir = jobsDir();
	if (!existsSync(dir)) mkdirSync(dir, { recursive: true, mode: 0o700 });
	// The chain is over the file as it will be written, so it is computed
	// before the write rather than after it.
	const withChain: JobFile = { ...job, chain: computeChain(job) };
	const tmp = join(dir, `.${job.id}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`);
	try {
		writeFileSync(tmp, `${JSON.stringify(withChain, null, 2)}\n`, { mode: 0o600 });
		renameSync(tmp, path);
	} finally {
		try {
			unlinkSync(tmp);
		} catch {}
	}
	return path;
}

/** A new job, in `intake`. */
export function createJob(input: {
	id: string;
	title: string;
	source?: string;
	now?: string;
}): JobFile {
	const at = input.now ?? new Date().toISOString();
	const job: Omit<JobFile, "chain"> = {
		id: input.id,
		title: input.title,
		source: input.source,
		state: "intake",
		rounds: [],
		artifacts: {},
		timing: { created_at: at, started_at: at },
		cost: { by_model: {}, total_usd: 0 },
		history: [{ at, from: null, to: "intake", by: input.source ?? "create" }],
	};
	return withChain(job as JobFile);
}

/**
 * The caller must be the worker holding the claim.
 *
 * Without this the lock guards nothing. Any process could advance, re-review or
 * re-price a task it had never claimed, and the record would show a move that
 * nobody who held the task made - which is the failure the durable job file
 * exists to prevent, one level down.
 */
export function requireHolder(job: JobFile, by: string): void {
	if (!job.claim) {
		throw new Error(`factory: task ${job.id} is not claimed; claim it before working on it`);
	}
	if (job.claim.worker !== by) {
		throw new Error(
			`factory: task ${job.id} is claimed by ${job.claim.worker}, not by ${by}; release it, or work under that name`,
		);
	}
}

/**
 * Move a task to a new state.
 *
 * Refuses an illegal move, and refuses any move while the task is waiting on a
 * person who has not answered. Both refusals name the move, because the reader
 * is a person trying to work out why their `factory advance` did nothing.
 *
 * Returns a new job; the input is not modified.
 */
export function transition(
	job: JobFile,
	to: JobState,
	by: string,
	opts: { now?: string; note?: string } = {},
): JobFile {
	requireHolder(job, by);
	const from = job.state;
	const allowed = LEGAL_TRANSITIONS[from];
	if (!allowed.includes(to)) {
		throw new Error(
			`factory: ${from} -> ${to} is not a legal move for task ${job.id} (allowed: ${allowed.length > 0 ? allowed.join(", ") : "none, the task is done"})`,
		);
	}
	if (job.block && !job.block.answer) {
		throw new Error(
			`factory: task ${job.id} is waiting on a person ("${job.block.question}"), so it cannot move from ${from} to ${to}`,
		);
	}
	const at = opts.now ?? new Date().toISOString();
	const timing = { ...job.timing };
	if (!timing.started_at) timing.started_at = at;
	if (to === "done") {
		timing.ended_at = at;
		const started = Date.parse(timing.started_at);
		const ended = Date.parse(at);
		if (Number.isFinite(started) && Number.isFinite(ended)) timing.elapsed_ms = ended - started;
	}
	return withChain({
		...job,
		state: to,
		timing,
		history: [...job.history, { at, from, to, by, note: opts.note }],
	});
}

/**
 * Claim a task.
 *
 * The lock is taken first and the claim is written second, so a second worker
 * cannot see a claimed task and start anyway: it fails on the lock, not on a
 * read. If the write then fails, the lock is released again, so a failed claim
 * does not leave the task locked to a worker that never took it.
 *
 * The lock's stale-owner takeover is inherited from the work queue: a worker
 * whose process died does not hold the task forever.
 */
export function claimJob(id: string, worker: string, opts: { now?: string } = {}): JobFile {
	const lock = jobLockPath(id);
	const job = readJob(id);
	if (!job) throw new Error(`factory: task ${id} does not exist`);
	if (job.block && !job.block.answer) {
		throw new Error(
			`factory: task ${id} is waiting on a person ("${job.block.question}") and cannot be claimed`,
		);
	}
	try {
		acquireLock(lock);
	} catch (err) {
		// The work queue's message names the work queue. This is a task claim.
		throw new Error(`factory: task ${id} cannot be claimed: ${(err as Error).message}`);
	}
	try {
		const fresh = readJob(id);
		if (!fresh) throw new Error(`factory: task ${id} does not exist`);
		if (fresh.claim && fresh.claim.pid !== process.pid) {
			throw new Error(
				`factory: task ${id} is already claimed by ${fresh.claim.worker} (pid ${fresh.claim.pid}, since ${fresh.claim.at})`,
			);
		}
		const at = opts.now ?? new Date().toISOString();
		const claimed: JobFile = withChain({
			...fresh,
			claim: { worker, pid: process.pid, at },
			history: [
				...fresh.history,
				{ at, from: fresh.state, to: fresh.state, by: worker, note: "claimed" },
			],
		});
		writeJob(claimed);
		// The lock is NOT released here. It is held for as long as the claim is,
		// and released by releaseJob. An earlier version released it at the end of
		// this call, which meant the lock guarded only the write and not the claim:
		// two workers could both read the task, both see no claim, and both write
		// one - last writer wins, and the first believes it holds the task. The
		// claim in the file is the record; the lock is what makes it exclusive.
		return claimed;
	} catch (err) {
		releaseLock(lock);
		throw err;
	}
}

/**
 * Release a task.
 *
 * The lock is released only if this process holds it, so a worker that never
 * claimed the task cannot release somebody else's. The recorded claim is
 * cleared on the same condition.
 */
export function releaseJob(id: string, opts: { now?: string } = {}): JobFile {
	const lock = jobLockPath(id);
	const job = readJob(id);
	if (!job) throw new Error(`factory: task ${id} does not exist`);
	const released = releaseLock(lock);
	if (!released) {
		throw new Error(
			`factory: task ${id} is not held by this process (${process.pid}); the lock was not released`,
		);
	}
	const at = opts.now ?? new Date().toISOString();
	const next: JobFile = withChain({
		...job,
		claim: undefined,
		history: [
			...job.history,
			{ at, from: job.state, to: job.state, by: job.claim?.worker ?? "release", note: "released" },
		],
	});
	writeJob(next);
	return next;
}

/** Record a review round. Rounds are appended, so the history of the task is complete. */
export function appendRound(
	job: JobFile,
	round: Omit<JobRound, "round" | "at"> & { at?: string },
	by: string,
): JobFile {
	requireHolder(job, by);
	const at = round.at ?? new Date().toISOString();
	return withChain({
		...job,
		rounds: [
			...job.rounds,
			{
				round: job.rounds.length + 1,
				reviewer: round.reviewer,
				verdict: round.verdict,
				findings: round.findings,
				at,
			},
		],
	});
}

/**
 * Ask a person a question and wait.
 *
 * The task keeps its state: it is blocked, not moved. A pipeline that moved the
 * task to a "needs-human" state would have to remember where to come back to,
 * and the place to come back to is the state it was already in.
 */
export function askHuman(
	job: JobFile,
	input: { question: string; reason: string; by: string; now?: string },
): JobFile {
	requireHolder(job, input.by);
	const at = input.now ?? new Date().toISOString();
	return withChain({
		...job,
		block: {
			question: input.question,
			reason: input.reason,
			asked_by: input.by,
			asked_at: at,
		},
		history: [...job.history, { at, from: job.state, to: job.state, by: input.by, note: "asked" }],
	});
}

/** Answer a question that was asked. The task can move again afterwards. */
export function answerHuman(
	job: JobFile,
	input: { answer: string; by: string; now?: string },
): JobFile {
	requireHolder(job, input.by);
	if (!job.block) throw new Error(`factory: task ${job.id} has no question to answer`);
	if (job.block.answer) {
		throw new Error(`factory: task ${job.id} was already answered by ${job.block.answered_by}`);
	}
	const at = input.now ?? new Date().toISOString();
	return withChain({
		...job,
		block: {
			...job.block,
			answer: input.answer,
			answered_by: input.by,
			answered_at: at,
		},
		history: [
			...job.history,
			{ at, from: job.state, to: job.state, by: input.by, note: "answered" },
		],
	});
}

/**
 * Record the estimated cost of a step.
 *
 * An estimate at list prices. It is what the work *would* have cost, which is
 * what makes two pipelines comparable - it is not a bill and nothing is charged.
 */
export function recordCost(job: JobFile, model: string, usd: number, by: string): JobFile {
	requireHolder(job, by);
	const byModel = { ...job.cost.by_model };
	byModel[model] = (byModel[model] ?? 0) + usd;
	const total = Object.values(byModel).reduce((a, b) => a + b, 0);
	return withChain({
		...job,
		cost: { by_model: byModel, total_usd: Math.round(total * 1e6) / 1e6 },
	});
}

/** Every task on disk, newest first. A malformed file is reported, not skipped. */
export function listJobs(): JobFile[] {
	const dir = jobsDir();
	if (!existsSync(dir)) return [];
	const out: JobFile[] = [];
	for (const name of readdirSync(dir)) {
		if (!name.endsWith(".json") || name.startsWith(".")) continue;
		const raw = readFileSync(join(dir, name), "utf8");
		out.push(JSON.parse(raw) as JobFile);
	}
	out.sort((a, b) => (b.timing.created_at > a.timing.created_at ? 1 : -1));
	return out;
}
