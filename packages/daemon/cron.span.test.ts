/**
 * A run that spans a daemon tick keeps its result in cron.json.
 *
 * Every tick re-reads cron.json. If that re-read swapped in new job objects, a
 * run still in flight would write lastExitCode, lastFailure, lastRun and
 * enabled=false to the old object, and the save would write the stale row.
 *
 * The scenario runs in a child process with HOME, EIGHT_HOME and the data dir
 * in a temp folder: a real tick also ticks saved routines, whose store is a
 * process-wide singleton, so in this process it would read the owner's
 * ~/.8gent and pin the singleton for every later test file.
 */
import { afterEach, beforeEach, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

let root: string;
beforeEach(() => {
	root = fs.mkdtempSync(path.join(os.tmpdir(), "cronspan-"));
});
afterEach(() => {
	fs.rmSync(root, { recursive: true, force: true });
});

const child = (cronModule: string) => `
let tick;
globalThis.setInterval = (fn) => { tick = fn; return 0; };
const { startCron, stopCron } = await import(${JSON.stringify(cronModule)});
const fs = await import("node:fs");
const file = process.env.EIGHT_DATA_DIR + "/cron.json";
const row = JSON.parse(fs.readFileSync(file, "utf8"))[0];
await startCron();
tick(); // the run starts
await Bun.sleep(150);
// Another writer edits the row mid-run, so it is not due again, then the next tick.
fs.writeFileSync(file, JSON.stringify([{ ...row, expression: "0 0 1 1 *" }]), { mode: 0o600 });
tick();
for (let i = 0; i < 100; i++) {
	await Bun.sleep(30);
	if (JSON.parse(fs.readFileSync(file, "utf8"))[0].lastRun) break;
}
stopCron();
process.exit(0);
`;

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

	const proc = Bun.spawn([process.execPath, "-e", child(path.join(import.meta.dir, "cron.ts"))], {
		cwd: root,
		env: {
			...process.env,
			HOME: root,
			EIGHT_HOME: root,
			EIGHT_DATA_DIR: root,
			EIGHT_JOBS_DIR: path.join(root, "jobs"),
		},
		stdout: "pipe",
		stderr: "pipe",
	});
	const [out, err, code] = await Promise.all([
		new Response(proc.stdout).text(),
		new Response(proc.stderr).text(),
		proc.exited,
	]);
	expect(code, `${out}\n${err}`).toBe(0);

	const onDisk = JSON.parse(fs.readFileSync(file, "utf8"))[0];
	expect(onDisk.lastRun).toBeString();
	expect(onDisk.lastExitCode).toBe(4);
	expect(onDisk.lastFailure).toBe("exited 4: why");
	expect(onDisk.enabled).toBe(false);
	expect(onDisk.expression).toBe("0 0 1 1 *"); // the other writer's edit is kept too
}, 15_000);
