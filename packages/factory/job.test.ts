/**
 * The job file is the claim lock, so the test that matters most is the one
 * that fails when two workers can hold the same task.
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
	answerHuman,
	appendRound,
	askHuman,
	claimJob,
	createJob,
	jobPath,
	listJobs,
	readJob,
	recordCost,
	releaseJob,
	transition,
	writeJob,
} from "./job";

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

describe("the pipeline moves only where it is allowed to", () => {
	it("starts in intake and records it", () => {
		const job = createJob({ id: "t", title: "x", now: T0 });
		expect(job.state).toBe("intake");
		expect(job.history).toHaveLength(1);
		expect(job.history[0].from).toBe(null);
		expect(job.history[0].to).toBe("intake");
	});

	it("refuses an illegal move and names it", () => {
		const job = seeded();
		expect(() => transition(job, "review", "me", { now: T1 })).toThrow(
			/intake -> review is not a legal move/,
		);
	});

	it("refuses to move a task that is already done", () => {
		const job = seeded();
		const done = transition(job, "done", "me", { now: T1 });
		expect(() => transition(done, "build", "me", { now: T2 })).toThrow(/the task is done/);
	});

	it("walks the whole chain and records every move", () => {
		let job = seeded();
		for (const to of ["spec", "build", "gate", "review", "approve", "done"] as const) {
			job = transition(job, to, "me", { now: T1 });
			expect(job.state).toBe(to);
		}
		expect(job.history).toHaveLength(7);
		expect(job.timing.ended_at).toBe(T1);
		expect(job.timing.elapsed_ms).toBe(600_000);
	});

	it("sends a failed gate back to build", () => {
		let job = seeded();
		job = transition(job, "spec", "me", { now: T1 });
		job = transition(job, "build", "me", { now: T1 });
		job = transition(job, "gate", "me", { now: T1 });
		job = transition(job, "build", "me", { now: T1, note: "gate failed" });
		expect(job.state).toBe("build");
		expect(job.history.at(-1)?.note).toBe("gate failed");
	});
});

describe("a task waiting on a person cannot move", () => {
	it("keeps its state when it asks", () => {
		const job = askHuman(seeded(), {
			question: "which font?",
			reason: "ambiguous",
			by: "intake",
			now: T1,
		});
		expect(job.state).toBe("intake");
		expect(job.block?.question).toBe("which font?");
		expect(job.block?.answer).toBeUndefined();
	});

	it("refuses to move until the question is answered", () => {
		const blocked = askHuman(seeded(), {
			question: "which font?",
			reason: "ambiguous",
			by: "intake",
			now: T1,
		});
		expect(() => transition(blocked, "spec", "me", { now: T2 })).toThrow(/waiting on a person/);
	});

	it("moves again once the question is answered", () => {
		const blocked = askHuman(seeded(), {
			question: "which font?",
			reason: "ambiguous",
			by: "intake",
			now: T1,
		});
		const answered = answerHuman(blocked, { answer: "whatever", by: "james", now: T2 });
		expect(answered.block?.answer).toBe("whatever");
		expect(answered.block?.answered_by).toBe("james");
		expect(transition(answered, "spec", "me", { now: T2 }).state).toBe("spec");
	});

	it("refuses a second answer to the same question", () => {
		const blocked = askHuman(seeded(), {
			question: "which font?",
			reason: "ambiguous",
			by: "intake",
			now: T1,
		});
		const answered = answerHuman(blocked, { answer: "whatever", by: "james", now: T2 });
		expect(() => answerHuman(answered, { answer: "no", by: "james", now: T2 })).toThrow(
			/already answered/,
		);
	});

	it("refuses to claim a task that is waiting on a person", () => {
		const blocked = askHuman(seeded(), {
			question: "which font?",
			reason: "ambiguous",
			by: "intake",
			now: T1,
		});
		writeJob(blocked);
		expect(() => claimJob("task-1", "worker-a")).toThrow(/waiting on a person/);
	});
});

describe("the claim is the lock, and it is what stops a double-dispatch", () => {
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
		expect(() => claimJob("task-1", "worker-b")).toThrow(/cannot be claimed/);
	});

	it("refuses a second worker even when the file still shows no claim", () => {
		// The lock is what decides, not the field: a worker that crashed between
		// taking the lock and writing the claim must still stop the next one.
		seeded();
		claimJob("task-1", "worker-a", { now: T1 });
		const raw = JSON.parse(readFileSync(jobPath("task-1"), "utf8"));
		// JSON.stringify drops an undefined value, so the claim is gone from the file
		// without a `delete` on the parsed object.
		writeFileSync(jobPath("task-1"), JSON.stringify({ ...raw, claim: undefined }));
		expect(() => claimJob("task-1", "worker-b")).toThrow(/cannot be claimed/);
	});

	it("refuses a task that does not exist", () => {
		expect(() => claimJob("nope", "worker-a")).toThrow(/does not exist/);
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
		// Take the lock away from under the process that owns it.
		rmSync(`${jobPath("task-1")}.lock`, { force: true });
		expect(() => releaseJob("task-1")).toThrow(/not held by this process/);
	});
});

describe("the record is complete and the file is not corruptible by accident", () => {
	it("appends review rounds with increasing numbers", () => {
		let job = seeded();
		job = appendRound(job, {
			reviewer: "haiku",
			verdict: "fail",
			findings: ["readability"],
			at: T1,
		});
		job = appendRound(job, { reviewer: "haiku", verdict: "pass", findings: [], at: T2 });
		expect(job.rounds).toHaveLength(2);
		expect(job.rounds[0].round).toBe(1);
		expect(job.rounds[1].round).toBe(2);
	});

	it("accumulates estimated cost per model", () => {
		let job = seeded();
		job = recordCost(job, "qwen3.8:27b-mlx", 0.25);
		job = recordCost(job, "qwen3.8:27b-mlx", 0.75);
		job = recordCost(job, "minimax/minimax-m3", 1.5);
		expect(job.cost.by_model["qwen3.8:27b-mlx"]).toBe(1);
		expect(job.cost.total_usd).toBe(2.5);
	});

	it("refuses a job id that would escape the jobs directory", () => {
		expect(() => jobPath("../../etc/passwd")).toThrow(/not usable as a file name/);
		expect(() => jobPath("a/b")).toThrow(/not usable as a file name/);
	});

	it("refuses to read a malformed job file rather than overwriting it", () => {
		seeded();
		mkdirSync(join(dir, "factory", "jobs"), { recursive: true });
		writeFileSync(jobPath("broken"), "{ not json");
		expect(() => readJob("broken")).toThrow(/not valid JSON/);
		expect(existsSync(jobPath("broken"))).toBe(true);
	});

	it("lists the tasks on disk", () => {
		seeded("task-1");
		seeded("task-2");
		const jobs = listJobs();
		expect(jobs.map((j) => j.id).sort()).toEqual(["task-1", "task-2"]);
	});
});
