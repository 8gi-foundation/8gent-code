import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { addJob, getJobs, getNextDueJob, removeJob, startCron, stopCron } from "./cron";
import * as routines from "./routines-tick";

let root: string;
const saved = { d: process.env.EIGHT_DATA_DIR, j: process.env.EIGHT_JOBS_DIR };
beforeEach(() => {
	root = fs.mkdtempSync(path.join(os.tmpdir(), "cronrow-"));
	process.env.EIGHT_DATA_DIR = root;
	process.env.EIGHT_JOBS_DIR = path.join(root, "jobs");
});
afterEach(() => {
	stopCron();
	for (const [k, v] of [
		["EIGHT_DATA_DIR", saved.d],
		["EIGHT_JOBS_DIR", saved.j],
	] as const) {
		if (v === undefined) delete process.env[k];
		else process.env[k] = v;
	}
	fs.rmSync(root, { recursive: true, force: true });
});

const write = (rows: unknown) =>
	fs.writeFileSync(path.join(root, "cron.json"), JSON.stringify(rows));
const read = () => JSON.parse(fs.readFileSync(path.join(root, "cron.json"), "utf8"));
// What the chat command writes today: another shape, with no expression.
const typed = { id: "abc", name: "water", schedule: "*/30", command: "echo hi", enabled: true };
const good = {
	id: "ok",
	name: "ok",
	expression: "*/5 * * * *",
	type: "shell",
	payload: "exit 0",
	enabled: true,
	lastRun: new Date(Date.now() - 3_600_000).toISOString(),
	nextRun: null,
	recurring: true,
};

test("a row it cannot read is skipped, said once, and kept, and the good row after it still runs", async () => {
	write([typed, null, "x", { ...typed, name: "seven", expression: 7 }, good]);
	const log = spyOn(console, "log").mockImplementation(() => {});
	try {
		await startCron();
		expect(getNextDueJob()?.name ?? "ok").toBe("ok");
		const said = log.mock.calls
			.map((c) => String(c[0]))
			.filter((l) => l.includes("cannot read the time"));
		expect(said).toHaveLength(1);
		expect(said[0]).toContain("skipped 4 in cron.json");
		expect(said[0]).toContain('"water"');
	} finally {
		log.mockRestore();
	}
	const rows = read();
	expect(rows).toHaveLength(5);
	expect(rows[0]).toEqual(typed);
	expect(rows[4].lastRun).not.toBe(good.lastRun);
	expect(rows[4].lastExitCode).toBe(0);
	expect(getJobs().find((j) => j.id === "ok")?.name).toBe("ok"); // the start-up looks rows up like this
	expect(removeJob("abc")).toBe(true);
});

test("the clock goes on past a row it cannot read, one added later too", async () => {
	write([]);
	let tick = () => {};
	const timer = spyOn(globalThis, "setInterval").mockImplementation(((fn: () => void) => {
		tick = fn;
		return 0;
	}) as unknown as typeof setInterval);
	try {
		await startCron();
	} finally {
		timer.mockRestore();
	}
	addJob(typed as never);
	// the clock also runs saved routines, whose one manager outlives this file: not part of this test
	const others = spyOn(routines, "tickRoutines").mockResolvedValue();
	try {
		expect(() => tick()).not.toThrow();
		expect(others).toHaveBeenCalledTimes(1);
	} finally {
		others.mockRestore();
	}
	expect(getNextDueJob()).toBeNull();
});

test("a file with only readable rows says nothing about it", async () => {
	write([{ ...good, enabled: false }]);
	const log = spyOn(console, "log").mockImplementation(() => {});
	try {
		await startCron();
		expect(log.mock.calls.some((c) => String(c[0]).includes("cannot read"))).toBe(false);
	} finally {
		log.mockRestore();
	}
});
