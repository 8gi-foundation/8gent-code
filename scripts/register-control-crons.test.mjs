/**
 * The registration path must be safe to run on a live machine.
 *
 * It writes into the daemon's own `cron.json`, so the failure modes that
 * matter are not "does it produce jobs" but "does it destroy the file that is
 * already there". Every test below pins one of those: idempotency, refusing a
 * malformed file, leaving foreign jobs alone, and never writing on a dry run.
 */
import { afterEach, describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import {
	CONTROLS,
	EXIT_EMPTY,
	EXIT_MALFORMED,
	EXIT_NO_DATA_DIR,
	EXIT_USAGE,
	main,
} from "./register-control-crons.mjs";

const SCRIPT = fileURLToPath(new URL("./register-control-crons.mjs", import.meta.url));
const dirs = [];

/** A fresh, empty data dir per test, removed afterwards. */
function freshDir() {
	const dir = mkdtempSync(join(tmpdir(), "control-crons-"));
	dirs.push(dir);
	return dir;
}

afterEach(() => {
	while (dirs.length > 0) rmSync(dirs.pop(), { recursive: true, force: true });
});

function run(dataDir, ...args) {
	return spawnSync(process.execPath, [SCRIPT, ...args], {
		encoding: "utf8",
		env: { ...process.env, EIGHT_DATA_DIR: dataDir },
	});
}

function cronFile(dataDir) {
	return join(dataDir, "cron.json");
}

function readJobs(dataDir) {
	return JSON.parse(readFileSync(cronFile(dataDir), "utf8"));
}

const EXPECTED_IDS = [
	"control-preflight-parse",
	"control-check-foreign-runtimes",
	"control-check-invocations",
	"control-from-evidence",
	"control-instrument-invariants",
	"control-excluded-parse-check",
];

describe("register-control-crons", () => {
	it("creates six shell jobs on a clean data dir", () => {
		const dir = freshDir();
		const result = run(dir);
		expect(result.status).toBe(0);

		const jobs = readJobs(dir);
		expect(jobs).toHaveLength(6);
		expect(jobs.map((job) => job.id)).toEqual(EXPECTED_IDS);
		for (const job of jobs) {
			expect(job.type).toBe("shell");
			expect(job.enabled).toBe(true);
			expect(job.recurring).toBe(true);
			expect(job.payload.length).toBeGreaterThan(0);
			expect(job.name.length).toBeGreaterThan(0);
		}
	});

	it("staggers the six schedules across the hour", () => {
		const dir = freshDir();
		run(dir);
		const minutes = readJobs(dir).map((job) => job.expression);
		expect(new Set(minutes).size).toBe(6);
		for (const expression of minutes) expect(expression).toMatch(/^\d+ \* \* \* \*$/);
	});

	it("is byte-identical when run twice", () => {
		const dir = freshDir();
		expect(run(dir).status).toBe(0);
		const first = readFileSync(cronFile(dir), "utf8");
		expect(run(dir).status).toBe(0);
		expect(readFileSync(cronFile(dir), "utf8")).toBe(first);
	});

	it("keeps ids unique and stable across runs", () => {
		const dir = freshDir();
		run(dir);
		const first = readJobs(dir).map((job) => job.id);
		run(dir);
		const second = readJobs(dir).map((job) => job.id);
		expect(new Set(first).size).toBe(first.length);
		expect(second).toEqual(first);
	});

	it("leaves a foreign job untouched", () => {
		const dir = freshDir();
		const foreign = {
			id: "someone-elses-job",
			name: "nightly sweep",
			expression: "0 3 * * *",
			type: "shell",
			payload: "echo hi",
			enabled: false,
			lastRun: "2026-01-01T00:00:00.000Z",
			nextRun: null,
			recurring: true,
		};
		writeFileSync(cronFile(dir), JSON.stringify([foreign], null, 2), "utf8");

		const result = run(dir, "--json");
		expect(result.status).toBe(0);
		const summary = JSON.parse(result.stdout);
		expect(summary.added).toBe(6);
		expect(summary.untouched).toBe(1);

		const jobs = readJobs(dir);
		expect(jobs).toHaveLength(7);
		expect(jobs[0]).toEqual(foreign);
		expect(jobs[0].enabled).toBe(false);
	});

	it("exits 3 on malformed JSON and writes nothing", () => {
		const dir = freshDir();
		const garbage = '{"jobs": [ this is not json';
		writeFileSync(cronFile(dir), garbage, "utf8");

		const result = run(dir);
		expect(result.status).toBe(EXIT_MALFORMED);
		expect(readFileSync(cronFile(dir), "utf8")).toBe(garbage);
	});

	it("exits 3 when the top level is not an array", () => {
		const dir = freshDir();
		const object = JSON.stringify({ jobs: [] }, null, 2);
		writeFileSync(cronFile(dir), object, "utf8");

		expect(run(dir).status).toBe(EXIT_MALFORMED);
		expect(readFileSync(cronFile(dir), "utf8")).toBe(object);
	});

	it("writes nothing on --dry-run, and reports six to add", () => {
		const dir = freshDir();
		const result = run(dir, "--dry-run", "--json");
		expect(result.status).toBe(0);
		expect(existsSync(cronFile(dir))).toBe(false);

		const summary = JSON.parse(result.stdout);
		expect(summary.dryRun).toBe(true);
		expect(summary.added).toBe(6);
		expect(summary.jobs.map((job) => job.id)).toEqual(EXPECTED_IDS);
	});

	it("does not modify an existing file on --dry-run", () => {
		const dir = freshDir();
		run(dir);
		const before = readFileSync(cronFile(dir), "utf8");
		expect(run(dir, "--dry-run").status).toBe(0);
		expect(readFileSync(cronFile(dir), "utf8")).toBe(before);
	});

	it("exits 4 when the data dir cannot be created", () => {
		const dir = freshDir();
		// EIGHT_DATA_DIR points at a regular file, so cron.json cannot live under it.
		const blocker = join(dir, "blocker");
		writeFileSync(blocker, "not a directory", "utf8");
		expect(run(blocker).status).toBe(EXIT_NO_DATA_DIR);
	});

	it("exits 2 on an unknown flag", () => {
		const dir = freshDir();
		const result = run(dir, "--nope");
		expect(result.status).toBe(EXIT_USAGE);
		expect(existsSync(cronFile(dir))).toBe(false);
	});

	it("refuses an empty control list as success", () => {
		const dir = freshDir();
		// `main` returns the code instead of exiting, so the branch is reachable here.
		const code = main([], []);
		expect(code).toBe(EXIT_EMPTY);
		expect(code).not.toBe(0);
		expect(existsSync(cronFile(dir))).toBe(false);
	});

	it("declares the six controls the product actually ships", () => {
		expect(CONTROLS.map((control) => control.command)).toEqual([
			"bun run preflight:parse",
			"bun run check:foreign-runtimes",
			"bun test scripts/check-invocations.test.mjs",
			"bun test scripts/from-evidence.test.mjs",
			"bun test scripts/instrument-invariants.test.mjs",
			"bun test scripts/excluded-parse-check.test.mjs",
		]);
	});
});
