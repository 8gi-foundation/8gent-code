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
		ok(["create", "t1", "--title", "a task"]);
		for (const to of ["spec", "build", "gate", "review", "approve", "done"]) {
			ok(["advance", "t1", "--to", to]);
		}
		const { code, out } = run(["show", "t1", "--json"]);
		expect(code).toBe(0);
		const job = JSON.parse(out);
		expect(job.state).toBe("done");
		expect(job.history.length).toBe(7);
	});

	it("refuses an illegal move and says what was allowed", () => {
		ok(["create", "t1", "--title", "a task"]);
		const { code, out } = run(["advance", "t1", "--to", "review"]);
		expect(code).toBe(3);
		expect(out).toContain("not a legal move");
		expect(out).toContain("allowed");
	});

	it("records cost per model", () => {
		ok(["create", "t1", "--title", "a task"]);
		ok(["cost", "t1", "--model", "qwen3.8:27b-mlx", "--usd", "0.25"]);
		ok(["cost", "t1", "--model", "qwen3.8:27b-mlx", "--usd", "0.75"]);
		const job = JSON.parse(ok(["show", "t1", "--json"]));
		expect(job.cost.by_model["qwen3.8:27b-mlx"]).toBe(1);
		expect(job.cost.total_usd).toBe(1);
	});

	it("appends review rounds", () => {
		ok(["create", "t1", "--title", "a task"]);
		ok(["round", "t1", "--reviewer", "haiku", "--verdict", "fail", "--finding", "readability gap"]);
		ok(["round", "t1", "--reviewer", "haiku", "--verdict", "pass"]);
		const job = JSON.parse(ok(["show", "t1", "--json"]));
		expect(job.rounds.length).toBe(2);
		expect(job.rounds[0].round).toBe(1);
		expect(job.rounds[1].round).toBe(2);
	});

	it("blocks a task on a question and releases it when answered", () => {
		ok(["create", "t1", "--title", "a task"]);
		ok(["ask", "t1", "--question", "which font?", "--reason", "ambiguous"]);
		const { code, out } = run(["advance", "t1", "--to", "spec"]);
		expect(code).toBe(3);
		expect(out).toContain("waiting on a person");
		ok(["answer", "t1", "--answer", "whatever", "--by", "james"]);
		ok(["advance", "t1", "--to", "spec"]);
	});
});

describe("the claim is the lock", () => {
	it("records the claim and releases it", () => {
		ok(["create", "t1", "--title", "a task"]);
		const claimed = ok(["claim", "t1", "--worker", "worker-a"]);
		expect(claimed).toContain("claimed by worker-a");
		const released = ok(["release", "t1"]);
		expect(released).not.toContain("claimed by");
	});

	it("refuses a second worker while the first holds it", () => {
		ok(["create", "t1", "--title", "a task"]);
		ok(["claim", "t1", "--worker", "worker-a"]);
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
