/**
 * A run that spans a daemon tick keeps its result in cron.json.
 *
 * Every tick re-reads cron.json. If that re-read swapped in new job objects, a
 * run still in flight would write lastExitCode, lastFailure, lastRun and
 * enabled=false to the old object, and the save would write the stale row.
 */
import { afterEach, beforeEach, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { startCron, stopCron } from "./cron";

let root: string;
const saved = { d: process.env.EIGHT_DATA_DIR, j: process.env.EIGHT_JOBS_DIR };
const realSetInterval = globalThis.setInterval;
beforeEach(() => {
	root = fs.mkdtempSync(path.join(os.tmpdir(), "cronspan-"));
	process.env.EIGHT_DATA_DIR = root;
	process.env.EIGHT_JOBS_DIR = path.join(root, "jobs");
});
afterEach(() => {
	globalThis.setInterval = realSetInterval;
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

test("a run that spans a tick keeps its result in cron.json", async () => {
	const file = path.join(root, "cron.json");
	const row = {
		id: "span",
		name: "span",
		expression: "* * * * *", // due on every tick, and no catchup period
		type: "shell",
		payload: "sleep 0.5; echo why >&2; exit 4",
		enabled: true,
		lastRun: null,
		nextRun: null,
		recurring: false,
	};
	fs.writeFileSync(file, JSON.stringify([row]), { mode: 0o600 });

	let tick: (() => void) | undefined;
	(globalThis as { setInterval: unknown }).setInterval = (fn: () => void) => {
		tick = fn;
		return 0;
	};
	await startCron();
	globalThis.setInterval = realSetInterval;
	expect(tick).toBeDefined();

	tick?.(); // the run starts
	await Bun.sleep(150);
	// Another writer edits the row mid-run, so it is not due again, then the next tick.
	fs.writeFileSync(file, JSON.stringify([{ ...row, expression: "0 0 1 1 *" }]), { mode: 0o600 });
	tick?.();

	let onDisk: Record<string, unknown> | undefined;
	for (let i = 0; i < 100; i++) {
		await Bun.sleep(30);
		onDisk = JSON.parse(fs.readFileSync(file, "utf8"))[0];
		if (onDisk?.lastRun) break;
	}
	expect(onDisk?.lastRun).toBeString();
	expect(onDisk?.lastExitCode).toBe(4);
	expect(onDisk?.lastFailure).toBe("exited 4: why");
	expect(onDisk?.enabled).toBe(false);
	expect(onDisk?.expression).toBe("0 0 1 1 *"); // the other writer's edit is kept too
});
