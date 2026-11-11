/**
 * The CLI is the only thing that writes a job file, so the tests are about the
 * two properties that matter: it refuses an illegal move, and it refuses a
 * second worker on a task the first one holds.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { main, run } from "../../bin/factory.js";

let dir = "";
let before = "";

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "factory-cli-"));
	before = process.env.EIGHT_DATA_DIR ?? "";
	process.env.EIGHT_DATA_DIR = dir;
});

afterEach(() => {
	if (before) process.env.EIGHT_DATA_DIR = before;
	else delete process.env.EIGHT_DATA_DIR;
	rmSync(dir, { recursive: true, force: true });
});

function ok(args: string[]): string {
	const { code, out } = run(args);
	expect(code).toBe(0);
	return out;
}

/** Create a task and claim it, which is what every later command needs. */
function claimed(id = "t1", worker = "worker-a"): string {
	ok(["create", id, "--title", "a task"]);
	ok(["claim", id, "--worker", worker]);
	return id;
}

describe("the spine writes and reads", () => {
	it("creates, shows and lists a task", () => {
		ok(["create", "t1", "--title", "a task", "--source", "#7"]);
		const out = ok(["show", "t1"]);
		expect(out).toContain("t1");
		expect(out).toContain("a task");
		expect(ok(["list"])).toContain("t1");
	});

	it("refuses to create the same task twice", () => {
		ok(["create", "t1", "--title", "a task"]);
		const { code, out } = run(["create", "t1", "--title", "again"]);
		expect(code).toBe(3);
		expect(out).toContain("already exists");
	});

	it("walks the pipeline and records each move", () => {
		const id = claimed();
		for (const to of ["spec", "build", "gate", "review", "approve", "done"]) {
			ok(["advance", id, "--to", to, "--by", "worker-a"]);
		}
		const { code, out } = run(["show", id, "--json"]);
		expect(code).toBe(0);
		const job = JSON.parse(out);
		expect(job.state).toBe("done");
		expect(job.history.length).toBe(8);
	});

	it("refuses an illegal move and says what was allowed", () => {
		const id = claimed();
		const { code, out } = run(["advance", id, "--to", "review", "--by", "worker-a"]);
		expect(code).toBe(3);
		expect(out).toContain("not a legal move");
		expect(out).toContain("allowed");
	});

	it("records cost per model", () => {
		const id = claimed();
		ok(["cost", id, "--model", "qwen3.8:27b-mlx", "--usd", "0.25", "--by", "worker-a"]);
		ok(["cost", id, "--model", "qwen3.8:27b-mlx", "--usd", "0.75", "--by", "worker-a"]);
		const job = JSON.parse(ok(["show", id, "--json"]));
		expect(job.cost.by_model["qwen3.8:27b-mlx"]).toBe(1);
		expect(job.cost.total_usd).toBe(1);
	});

	it("appends review rounds", () => {
		const id = claimed();
		ok([
			"round",
			id,
			"--reviewer",
			"haiku",
			"--verdict",
			"fail",
			"--finding",
			"readability gap",
			"--by",
			"worker-a",
		]);
		ok(["round", id, "--reviewer", "haiku", "--verdict", "pass", "--by", "worker-a"]);
		const job = JSON.parse(ok(["show", id, "--json"]));
		expect(job.rounds.length).toBe(2);
		expect(job.rounds[0].round).toBe(1);
		expect(job.rounds[1].round).toBe(2);
	});

	it("blocks a task on a question and releases it when answered", () => {
		const id = claimed();
		ok(["ask", id, "--question", "which font?", "--reason", "ambiguous", "--by", "worker-a"]);
		const blocked = run(["advance", id, "--to", "spec", "--by", "worker-a"]);
		expect(blocked.code).toBe(3);
		expect(blocked.out).toContain("waiting on a person");
		ok(["answer", id, "--answer", "whatever", "--by", "worker-a"]);
		ok(["advance", id, "--to", "spec", "--by", "worker-a"]);
	});
});

describe("the claim gates every mutation", () => {
	it("refuses a move by a worker that does not hold the claim", () => {
		const id = claimed();
		const { code, out } = run(["advance", id, "--to", "spec", "--by", "worker-b"]);
		expect(code).toBe(3);
		expect(out).toContain("not by worker-b");
	});

	it("refuses a move on a task nobody has claimed", () => {
		ok(["create", "t1", "--title", "a task"]);
		const { code, out } = run(["advance", "t1", "--to", "spec", "--by", "worker-a"]);
		expect(code).toBe(3);
		expect(out).toContain("is not claimed");
	});

	it("refuses a review round, a question and a cost from the wrong worker", () => {
		const id = claimed();
		expect(
			run(["round", id, "--reviewer", "r", "--verdict", "pass", "--by", "worker-b"]).code,
		).toBe(3);
		expect(run(["ask", id, "--question", "q", "--reason", "r", "--by", "worker-b"]).code).toBe(3);
		expect(run(["cost", id, "--model", "m", "--usd", "1", "--by", "worker-b"]).code).toBe(3);
	});

	it("requires --by, because a lock with an implicit identity is advisory", () => {
		const id = claimed();
		const { code, out } = run(["advance", id, "--to", "spec"]);
		expect(code).toBe(2);
		expect(out).toContain("--by is required");
	});
});

describe("the claim is the lock", () => {
	it("records the claim and releases it", () => {
		const id = claimed();
		expect(ok(["show", id])).toContain("claimed by worker-a");
		expect(ok(["release", id])).not.toContain("claimed by");
	});

	it("refuses a second worker while the first holds it", () => {
		claimed();
		const { code, out } = run(["claim", "t1", "--worker", "worker-b"]);
		expect(code).toBe(3);
		expect(out).toContain("cannot be claimed");
	});
});

describe("usage", () => {
	it("prints the usage for no command", () => {
		const { code, out } = run([]);
		expect(code).toBe(0);
		expect(out).toContain("usage: factory");
	});

	it("refuses an unknown command with the usage", () => {
		const { code, out } = run(["nonsense"]);
		expect(code).toBe(2);
		expect(out).toContain("unknown command");
	});

	it("reports a missing task as 3, not a crash", () => {
		const { code, out } = run(["show", "nope"]);
		expect(code).toBe(3);
		expect(out).toContain("no task nope");
	});

	it("exits with the code it returns", () => {
		expect(main(["show", "nope"])).toBe(3);
	});
});
