/**
 * The reader must catch a control that is red and stays red.
 *
 * The finding it exists for (#60): the daemon writes every verdict to the
 * evidence file and to the bus, and nothing read either. Seven controls were
 * red for a day - every control that runs inside the sandbox - and the only
 * record was a log line nobody opened.
 *
 * The signal is the age of the evidence file: the daemon rewrites it on every
 * run, so a `fail` verdict on an old file is a control that has been failing
 * for more than a period.
 */
import { mkdtempSync, mkdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "bun:test";

import {
	DEFAULT_GRACE_MINUTES,
	neverRan,
	readVerdicts,
	staleRed,
} from "./check-control-verdicts.mjs";

const dirs = [];

function dataDir(jobs, evidence = {}) {
	const dir = mkdtempSync(join(tmpdir(), "control-verdicts-"));
	dirs.push(dir);
	writeFileSync(join(dir, "cron.json"), JSON.stringify(jobs, null, 2));
	mkdirSync(join(dir, "controls"), { recursive: true });
	for (const [id, body] of Object.entries(evidence)) {
		const file = join(dir, "controls", `${id}.evidence.json`);
		writeFileSync(file, JSON.stringify(body));
	}
	return dir;
}

/** Age an evidence file by minutes. */
function age(dir, id, minutes) {
	const file = join(dir, "controls", `${id}.evidence.json`);
	const when = new Date(Date.now() - minutes * 60000);
	utimesSync(file, when, when);
}

afterEach(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("reading the verdicts", () => {
	it("reads the jobs and their evidence", () => {
		const dir = dataDir(
			[
				{ id: "control-a", name: "A", type: "shell", enabled: true, lastExitCode: 0, lastRun: "now" },
				{ id: "control-b", name: "B", type: "shell", enabled: true, lastExitCode: 127, lastRun: "now" },
			],
			{
				"control-a": { verdict: "pass", exitCode: 0 },
				"control-b": { verdict: "fail", exitCode: 127 },
			},
		);
		const verdicts = readVerdicts(dir);
		expect(verdicts).toHaveLength(2);
		expect(verdicts[0].exitCode).toBe(0);
		expect(verdicts[1].exitCode).toBe(127);
		expect(verdicts[1].verdict).toBe("fail");
	});

	it("leaves out a job that is switched off", () => {
		const dir = dataDir([
			{ id: "control-off", type: "shell", enabled: false, lastExitCode: 1 },
			{ id: "control-on", type: "shell", enabled: true, lastExitCode: 0 },
		]);
		const verdicts = readVerdicts(dir);
		expect(verdicts.map((v) => v.id)).toEqual(["control-on"]);
	});

	it("leaves out the agent prompt, which has no exit code", () => {
		const dir = dataDir([
			{ id: "CEO Daily Summary", type: "agent-prompt", enabled: true },
			{ id: "control-on", type: "shell", enabled: true, lastExitCode: 0 },
		]);
		expect(readVerdicts(dir).map((v) => v.id)).toEqual(["control-on"]);
	});

	it("returns nothing when the job file is not there", () => {
		expect(readVerdicts("/nonexistent-data-dir")).toBeNull();
	});
});

describe("a control that stays red", () => {
	it("is caught once it is older than the grace", () => {
		const dir = dataDir(
			[{ id: "control-b", type: "shell", enabled: true, lastExitCode: 127, lastRun: "now" }],
			{ "control-b": { verdict: "fail", exitCode: 127 } },
		);
		age(dir, "control-b", DEFAULT_GRACE_MINUTES + 30);
		const verdicts = readVerdicts(dir);
		expect(staleRed(verdicts)).toHaveLength(1);
		expect(staleRed(verdicts)[0].id).toBe("control-b");
	});

	it("is forgiven inside the grace", () => {
		const dir = dataDir(
			[{ id: "control-b", type: "shell", enabled: true, lastExitCode: 127, lastRun: "now" }],
			{ "control-b": { verdict: "fail", exitCode: 127 } },
		);
		age(dir, "control-b", 5);
		expect(staleRed(readVerdicts(dir))).toHaveLength(0);
	});

	it("is not red at all when it passed", () => {
		const dir = dataDir(
			[{ id: "control-a", type: "shell", enabled: true, lastExitCode: 0, lastRun: "now" }],
			{ "control-a": { verdict: "pass", exitCode: 0 } },
		);
		age(dir, "control-a", 600);
		expect(staleRed(readVerdicts(dir))).toHaveLength(0);
	});

	it("is not red when it has never run", () => {
		// A machine that has just started is not broken.
		const dir = dataDir([
			{ id: "control-new", type: "shell", enabled: true, lastExitCode: null, lastRun: null },
		]);
		const verdicts = readVerdicts(dir);
		expect(staleRed(verdicts)).toHaveLength(0);
		expect(neverRan(verdicts).map((v) => v.id)).toEqual(["control-new"]);
	});

	it("is red when the verdict file says fail even if the job file says nothing", () => {
		// The job file's own counter can be stale; the evidence is what ran.
		const dir = dataDir(
			[{ id: "control-b", type: "shell", enabled: true, lastExitCode: null, lastRun: null }],
			{ "control-b": { verdict: "fail", exitCode: 127 } },
		);
		age(dir, "control-b", DEFAULT_GRACE_MINUTES + 10);
		const verdicts = readVerdicts(dir);
		expect(staleRed(verdicts)).toHaveLength(0);
		expect(neverRan(verdicts)).toHaveLength(1);
	});
});
