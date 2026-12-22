/**
 * The job file is the claim lock, so the test that matters most is the one that
 * fails when two workers can hold the same task - or when the file can be
 * edited behind the tool's back.
 *
 * Everything here runs against a temp data dir: the real one belongs to the
 * daemon, and a test that wrote into it would leave a task behind that nobody
 * asked for.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
	MAX_JOB_BYTES,
	answerHuman,
	appendRound,
	askHuman,
	claimJob,
	createJob,
	readJob,
	recordCost,
	releaseJob,
	transition,
	writeJob,
} from "./job";
import type { JobFile } from "./job";

let dir = "";
let before = "";

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "factory-jobs-"));
	before = process.env.EIGHT_DATA_DIR ?? "";
	process.env.EIGHT_DATA_DIR = dir;
});

afterEach(() => {
	if (before) process.env.EIGHT_DATA_DIR = before;
	else delete process.env.EIGHT_DATA_DIR;
	rmSync(dir, { recursive: true, force: true });
});

const T0 = "2026-11-10T00:00:00.000Z";
const T1 = "2026-11-10T00:10:00.000Z";
const T2 = "2026-11-10T00:20:00.000Z";

function seeded(id = "task-1") {
	const job = createJob({ id, title: "a task", source: "#1", now: T0 });
	writeJob(job);
	return job;
}

/** A job as the holder of it sees it: the claim is set, everything else is the same. */
function held(job: JobFile, worker = "worker-a"): JobFile {
	return { ...job, claim: { worker, pid: process.pid, at: T0 } };
}

describe("the pipeline moves only where it is allowed to", () => {
	it("starts in intake and records it", () => {
		const job = createJob({ id: "t", title: "x", now: T0 });
		expect(job.state).toBe("intake");
		expect(job.history).toHaveLength(1);
		expect(job.history[0].from).toBe(null);
		expect(job.history[0].to).toBe("intake");
	});

	it("refuses an illegal move and names it", () => {
		const job = held(seeded());
		expect(() => transition(job, "review", "worker-a", { now: T1 })).toThrow(
			/intake -> review is not a legal move/,
		);
	});

	it("refuses to move a task that is already done", () => {
		const job = held(seeded());
		const done = transition(job, "done", "worker-a", { now: T1 });
		expect(() => transition(done, "build", "worker-a", { now: T2 })).toThrow(/the task is done/);
	});

	it("walks the whole chain and records every move", () => {
		let job = held(seeded());
		for (const to of ["spec", "build", "gate", "review", "approve", "done"] as const) {
			job = transition(job, to, "worker-a", { now: T1 });
			expect(job.state).toBe(to);
		}
		expect(job.history).toHaveLength(7);
		expect(job.timing.ended_at).toBe(T1);
		expect(job.timing.elapsed_ms).toBe(600_000);
	});

	it("sends a failed gate back to build", () => {
		let job = held(seeded());
		job = transition(job, "spec", "worker-a", { now: T1 });
		job = transition(job, "build", "worker-a", { now: T1 });
		job = transition(job, "gate", "worker-a", { now: T1 });
		job = transition(job, "build", "worker-a", { now: T1, note: "gate failed" });
		expect(job.state).toBe("build");
		expect(job.history.at(-1)?.note).toBe("gate failed");
	});
});

describe("the claim gates every mutation", () => {
	it("refuses a move by a worker that does not hold the claim", () => {
		const job = held(seeded());
		expect(() => transition(job, "spec", "worker-b", { now: T1 })).toThrow(
			/claimed by worker-a, not by worker-b/,
		);
	});

	it("refuses a move on a task nobody has claimed", () => {
		const job = seeded();
		expect(() => transition(job, "spec", "worker-a", { now: T1 })).toThrow(/is not claimed/);
	});

	it("refuses a review round, a question and a cost from the wrong worker", () => {
		const job = held(seeded());
		expect(() =>
			appendRound(job, { reviewer: "r", verdict: "pass", findings: [] }, "worker-b"),
		).toThrow(/not by worker-b/);
		expect(() => askHuman(job, { question: "q", reason: "r", by: "worker-b" })).toThrow(
			/not by worker-b/,
		);
		expect(() => recordCost(job, "m", 1, "worker-b")).toThrow(/not by worker-b/);
	});

	it("lets the holder through", () => {
		const job = held(seeded());
		expect(transition(job, "spec", "worker-a", { now: T1 }).state).toBe("spec");
	});
});

describe("a task waiting on a person cannot move", () => {
	it("keeps its state when it asks", () => {
		const job = askHuman(held(seeded()), {
			question: "which font?",
			reason: "ambiguous",
			by: "worker-a",
			now: T1,
		});
		expect(job.state).toBe("intake");
		expect(job.block?.question).toBe("which font?");
		expect(job.block?.answer).toBeUndefined();
	});

	it("refuses to move until the question is answered", () => {
		const blocked = askHuman(held(seeded()), {
			question: "which font?",
			reason: "ambiguous",
			by: "worker-a",
			now: T1,
		});
		expect(() => transition(blocked, "spec", "worker-a", { now: T2 })).toThrow(
			/waiting on a person/,
		);
	});

	it("moves again once the question is answered", () => {
		const blocked = askHuman(held(seeded()), {
			question: "which font?",
			reason: "ambiguous",
			by: "worker-a",
			now: T1,
		});
		const answered = answerHuman(blocked, { answer: "whatever", by: "worker-a", now: T2 });
		expect(answered.block?.answer).toBe("whatever");
		expect(answered.block?.answered_by).toBe("worker-a");
		expect(transition(answered, "spec", "worker-a", { now: T2 }).state).toBe("spec");
	});

	it("refuses to claim a task that is waiting on a person", () => {
		const blocked = askHuman(held(seeded()), {
			question: "which font?",
			reason: "ambiguous",
			by: "worker-a",
			now: T1,
		});
		writeJob(blocked);
		expect(() => claimJob("task-1", "worker-b")).toThrow(/waiting on a person/);
	});
});

describe("the claim is the lock", () => {
	it("records the claim", () => {
		seeded();
		const claimed = claimJob("task-1", "worker-a", { now: T1 });
		expect(claimed.claim?.worker).toBe("worker-a");
		expect(claimed.claim?.pid).toBe(process.pid);
		expect(readJob("task-1")?.claim?.worker).toBe("worker-a");
	});

	it("refuses a second worker while the first holds it", () => {
		seeded();
		claimJob("task-1", "worker-a", { now: T1 });
		// The lock is held for as long as the claim is, so the second worker is
		// refused by the lock rather than by reading the claim field.
		expect(() => claimJob("task-1", "worker-b")).toThrow(/cannot be claimed/);
	});

	it("holds the lock for as long as the claim lasts", () => {
		seeded();
		claimJob("task-1", "worker-a", { now: T1 });
		expect(existsSync(join(dir, "factory", "jobs", "task-1.json.lock"))).toBe(true);
		releaseJob("task-1", { now: T2 });
		expect(existsSync(join(dir, "factory", "jobs", "task-1.json.lock"))).toBe(false);
	});

	it("refuses a job file that was edited to drop the claim", () => {
		// Removing the claim by hand is exactly the tamper the chain exists to
		// catch, so it is refused - the claim cannot be laundered out of the file.
		seeded();
		claimJob("task-1", "worker-a", { now: T1 });
		const path = join(dir, "factory", "jobs", "task-1.json");
		const raw = JSON.parse(readFileSync(path, "utf8"));
		delete raw.claim;
		writeFileSync(path, JSON.stringify(raw));
		expect(() => readJob("task-1")).toThrow(/does not match its own checksum/);
	});

	it("releases the claim and lets the next worker take it", () => {
		seeded();
		claimJob("task-1", "worker-a", { now: T1 });
		const released = releaseJob("task-1", { now: T2 });
		expect(released.claim).toBeUndefined();
		expect(() => claimJob("task-1", "worker-b")).not.toThrow();
	});

	it("refuses a release by a process that does not hold the lock", () => {
		seeded();
		claimJob("task-1", "worker-a", { now: T1 });
		rmSync(join(dir, "factory", "jobs", "task-1.json.lock"), { force: true });
		expect(() => releaseJob("task-1")).toThrow(/not held by this process/);
	});
});

describe("the file is the record, and it cannot be edited behind the tool's back", () => {
	it("refuses a job file whose shape is wrong, instead of crashing on it", () => {
		mkdirSync(join(dir, "factory", "jobs"), { recursive: true });
		writeFileSync(join(dir, "factory", "jobs", "bad.json"), '{"id":"bad","state":"intake"}');
		expect(() => readJob("bad")).toThrow(/not a valid job file/);
		// The earlier version cast this to a JobFile and believed it, so
		// appendRound threw "Spread syntax requires ...iterable" - a crash, in the
		// tool whose whole job is to be the thing that does not crash.
	});

	it("refuses a job file that was edited by hand", () => {
		seeded();
		const path = join(dir, "factory", "jobs", "task-1.json");
		const raw = JSON.parse(readFileSync(path, "utf8"));
		raw.state = "done";
		raw.rounds = [];
		writeFileSync(path, JSON.stringify(raw));
		expect(() => readJob("task-1")).toThrow(/does not match its own checksum/);
	});

	it("refuses a job file that is not valid JSON, and does not overwrite it", () => {
		mkdirSync(join(dir, "factory", "jobs"), { recursive: true });
		const path = join(dir, "factory", "jobs", "broken.json");
		writeFileSync(path, "{ not json");
		expect(() => readJob("broken")).toThrow(/not valid JSON/);
		expect(existsSync(path)).toBe(true);
	});

	it("refuses a job file that grew past the limit", () => {
		mkdirSync(join(dir, "factory", "jobs"), { recursive: true });
		const path = join(dir, "factory", "jobs", "huge.json");
		writeFileSync(path, "x".repeat(MAX_JOB_BYTES + 10));
		expect(() => readJob("huge")).toThrow(/over the .* limit/);
	});
});

describe("the record is complete", () => {
	it("appends review rounds with increasing numbers", () => {
		let job = held(seeded());
		job = appendRound(
			job,
			{ reviewer: "haiku", verdict: "fail", findings: ["readability"], at: T1 },
			"worker-a",
		);
		job = appendRound(
			job,
			{ reviewer: "haiku", verdict: "pass", findings: [], at: T2 },
			"worker-a",
		);
		expect(job.rounds).toHaveLength(2);
		expect(job.rounds[0].round).toBe(1);
		expect(job.rounds[1].round).toBe(2);
	});

	it("accumulates estimated cost per model", () => {
		let job = held(seeded());
		job = recordCost(job, "qwen3.8:27b-mlx", 0.25, "worker-a");
		job = recordCost(job, "qwen3.8:27b-mlx", 0.75, "worker-a");
		job = recordCost(job, "minimax/minimax-m3", 1.5, "worker-a");
		expect(job.cost.by_model["qwen3.8:27b-mlx"]).toBe(1);
		expect(job.cost.total_usd).toBe(2.5);
	});

	it("refuses a job id that would escape the jobs directory", () => {
		expect(() => readJob("../../etc/passwd")).toThrow(/not usable as a file name/);
	});
});
