/**
 * A liveness checker that cannot say "unmeasured" is a liveness checker that
 * lies. These tests pin the failure modes that `exit 0` hides: a job that
 * stopped running, a job that ran and failed, a job whose artifact never
 * appeared, and a job the record cannot judge at all.
 *
 * Every test runs the real CLI against a temporary data dir, so the exit
 * codes are the ones an operator or a cron wrapper will see.
 */
import { afterEach, describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import {
	EXIT_EMPTY,
	EXIT_FAILED,
	EXIT_MALFORMED,
	EXIT_NO_DATA_DIR,
	EXIT_OK,
	main,
	periodMinutes,
} from "./check-loop-liveness.mjs";

const SCRIPT = fileURLToPath(new URL("./check-loop-liveness.mjs", import.meta.url));
const MINUTE = 60_000;
const dirs = [];

/** A fresh data dir per test, removed afterwards. */
function freshDir() {
	const dir = mkdtempSync(join(tmpdir(), "loop-liveness-"));
	dirs.push(dir);
	return dir;
}

afterEach(() => {
	while (dirs.length > 0) rmSync(dirs.pop(), { recursive: true, force: true });
});

function run(dir, ...args) {
	return spawnSync(process.execPath, [SCRIPT, ...args], {
		encoding: "utf8",
		env: { ...process.env, EIGHT_DATA_DIR: dir },
	});
}

function cronFile(dir) {
	return join(dir, "cron.json");
}

function writeJobs(dir, jobs) {
	writeFileSync(cronFile(dir), JSON.stringify(jobs, null, 2), "utf8");
}

function writeRaw(dir, text) {
	writeFileSync(cronFile(dir), text, "utf8");
}

/** A `CronJob` that is fresh, succeeded, and declares no sentinel. */
function job(overrides = {}) {
	return {
		id: "loop-hourly",
		name: "loop: hourly",
		expression: "5 * * * *",
		type: "shell",
		payload: "true",
		enabled: true,
		lastRun: new Date(Date.now() - 5 * MINUTE).toISOString(),
		nextRun: null,
		recurring: true,
		lastExitCode: 0,
		lastFailure: null,
		...overrides,
	};
}

describe("periodMinutes", () => {
	it("derives a period from the plain forms", () => {
		expect(periodMinutes("5 * * * *")).toBe(60);
		expect(periodMinutes("0 3 * * *")).toBe(1440);
		expect(periodMinutes("*/15 * * * *")).toBe(15);
	});

	it("returns null instead of guessing at other expressions", () => {
		expect(periodMinutes("0 3 * * 1")).toBeNull();
		expect(periodMinutes("5,35 * * * *")).toBeNull();
		expect(periodMinutes("once:2026-11-09T03:00:00Z")).toBeNull();
		expect(periodMinutes("*/90 * * * *")).toBeNull();
	});
});

describe("check-loop-liveness", () => {
	it("exits 0 when every measured axis passes", () => {
		const dir = freshDir();
		const sentinel = join(dir, "loop.marker");
		writeFileSync(sentinel, "ok", "utf8");
		writeJobs(dir, [job({ sentinel })]);

		const result = run(dir, "--json");
		expect(result.status).toBe(EXIT_OK);

		const report = JSON.parse(result.stdout);
		expect(report.exitCode).toBe(EXIT_OK);
		expect(report.jobs).toHaveLength(1);
		const [entry] = report.jobs;
		expect(Object.keys(entry.axes).sort()).toEqual(["effect", "progressed", "ran"]);
		expect(entry.axes.ran.status).toBe("healthy");
		expect(entry.axes.progressed.status).toBe("healthy");
		expect(entry.axes.effect.status).toBe("healthy");
	});

	it("exits 2 and names the job when it is stale", () => {
		const dir = freshDir();
		writeJobs(dir, [
			job({
				id: "loop-stale",
				expression: "*/5 * * * *",
				lastRun: new Date(Date.now() - 120 * MINUTE).toISOString(),
			}),
		]);

		const result = run(dir);
		expect(result.status).toBe(EXIT_FAILED);
		expect(result.stdout).toContain("loop-stale");
		expect(result.stdout).toContain("stale");

		const report = JSON.parse(run(dir, "--json").stdout);
		expect(report.jobs[0].axes.ran.status).toBe("stale");
	});

	it("exits 2 on a failed run and surfaces lastFailure verbatim", () => {
		const dir = freshDir();
		const failure = "exited 1: command not found";
		writeJobs(dir, [job({ id: "loop-broken", lastExitCode: 1, lastFailure: failure })]);

		const result = run(dir, "--json");
		expect(result.status).toBe(EXIT_FAILED);
		expect(result.stdout).toContain(failure);

		const report = JSON.parse(result.stdout);
		expect(report.jobs[0].axes.progressed.status).toBe("failed");
		expect(report.jobs[0].axes.progressed.lastFailure).toBe(failure);
	});

	it("reports lastRun null as never-run, distinct from stale", () => {
		const dir = freshDir();
		writeJobs(dir, [
			job({ id: "loop-never", lastRun: null, lastExitCode: null }),
			job({
				id: "loop-stale",
				expression: "*/5 * * * *",
				lastRun: new Date(Date.now() - 120 * MINUTE).toISOString(),
			}),
		]);

		const result = run(dir, "--json");
		expect(result.status).toBe(EXIT_FAILED);

		const report = JSON.parse(result.stdout);
		const byId = new Map(report.jobs.map((entry) => [entry.id, entry]));
		expect(byId.get("loop-never").axes.ran.status).toBe("never-run");
		expect(byId.get("loop-stale").axes.ran.status).toBe("stale");
		expect(byId.get("loop-never").axes.ran.status).not.toBe(byId.get("loop-stale").axes.ran.status);
	});

	it("exits 2 when a declared sentinel is missing", () => {
		const dir = freshDir();
		const sentinel = join(dir, "missing.marker");
		writeJobs(dir, [job({ id: "loop-sentinel", sentinel })]);

		const result = run(dir);
		expect(result.status).toBe(EXIT_FAILED);
		expect(result.stdout).toContain(sentinel);

		const report = JSON.parse(run(dir, "--json").stdout);
		expect(report.jobs[0].axes.effect.status).toBe("missing");
	});

	it("reports the effect axis as unmeasured when no sentinel is declared", () => {
		const dir = freshDir();
		writeJobs(dir, [job({ id: "loop-unmeasured" })]);

		const result = run(dir, "--json");
		expect(result.status).toBe(EXIT_OK);
		const [entry] = JSON.parse(result.stdout).jobs;
		expect(entry.axes.effect.status).toBe("unmeasured");
		expect(entry.axes.effect.detail).toContain("sentinel");

		const human = run(dir);
		expect(human.stdout).toContain("unmeasured");
	});

	it("exits 3 when cron.json is not valid JSON", () => {
		const dir = freshDir();
		writeRaw(dir, "{ not json");
		const result = run(dir);
		expect(result.status).toBe(EXIT_MALFORMED);
		expect(result.stderr).toContain("not valid JSON");
	});

	it("exits 3 when cron.json is not a JSON array", () => {
		const dir = freshDir();
		writeRaw(dir, JSON.stringify({ jobs: [] }));
		const result = run(dir);
		expect(result.status).toBe(EXIT_MALFORMED);
	});

	it("exits 5 when no job is enabled", () => {
		const dir = freshDir();
		writeJobs(dir, [job({ enabled: false }), job({ id: "loop-off", enabled: false })]);

		const result = run(dir);
		expect(result.status).toBe(EXIT_EMPTY);
		expect(result.stdout).toContain("0 enabled jobs");
	});

	it("exits 4 when the data dir cannot be resolved", () => {
		expect(main(["--json"], {}, "")).toBe(EXIT_NO_DATA_DIR);
	});
});
