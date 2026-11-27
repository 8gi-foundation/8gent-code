/**
 * The registration path must be safe to run on a live machine.
 *
 * It writes into the daemon's own `cron.json`, so the failure modes that
 * matter are not "does it produce jobs" but "does it destroy the file that is
 * already there". Every test below pins one of those: idempotency, refusing a
 * malformed file, leaving foreign jobs alone, and never writing on a dry run.
 */
import { afterAll, afterEach, describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";

import {
	CONTROLS,
	EXIT_DAEMON,
	EXIT_EMPTY,
	EXIT_MALFORMED,
	EXIT_NO_DATA_DIR,
	EXIT_SPLIT_BRAIN,
	EXIT_USAGE,
	HOST_CHECKS,
	REGISTERED_JOBS,
	isDaemonRunning,
	main,
	shadowingControls,
	shellQuote,
} from "./register-control-crons.mjs";

const SCRIPT = fileURLToPath(new URL("./register-control-crons.mjs", import.meta.url));
const dirs = [];
// `ps` shims outlive individual tests (the quiet one is cached), so they get
// their own list and are removed once, at the end of the file.
const shimDirs = [];

// The guard reads `ps`, which tests fake by putting a script first on PATH.
const posixIt = process.platform === "win32" ? it.skip : it;

/** A fresh, empty data dir per test, removed afterwards. */
function freshDir() {
	const dir = mkdtempSync(join(tmpdir(), "control-crons-"));
	dirs.push(dir);
	return dir;
}

afterEach(() => {
	while (dirs.length > 0) rmSync(dirs.pop(), { recursive: true, force: true });
});

afterAll(() => {
	while (shimDirs.length > 0) rmSync(shimDirs.pop(), { recursive: true, force: true });
});

function runWith(env, dataDir, ...args) {
	return spawnSync(process.execPath, [SCRIPT, ...args], {
		encoding: "utf8",
		env: { ...process.env, EIGHT_DATA_DIR: dataDir, ...env },
	});
}

/**
 * A `ps` shim that prints one command line, so the guard's real detection path
 * is exercised without needing (or forbidding) an actual daemon.
 */
function psShim(line) {
	const bin = mkdtempSync(join(tmpdir(), "control-crons-bin-"));
	shimDirs.push(bin);
	const file = join(bin, "ps");
	writeFileSync(file, `#!/bin/sh\necho ${JSON.stringify(line)}\n`, "utf8");
	chmodSync(file, 0o755);
	return { PATH: `${bin}${delimiter}${process.env.PATH ?? ""}` };
}

/** `ps` that reports no daemon: the spawn tests must not race a live one. */
let quietPs;
function noDaemon() {
	if (process.platform === "win32") return {};
	quietPs ??= psShim("  1  1 ? 00:00:00 init");
	return quietPs;
}

function run(dataDir, ...args) {
	return runWith(noDaemon(), dataDir, ...args);
}

/** Run `fn` with `EIGHT_DATA_DIR` pointed at `dir`, then put the env back. */
function withDataDir(dir, fn) {
	const had = Object.hasOwn(process.env, "EIGHT_DATA_DIR");
	const before = process.env.EIGHT_DATA_DIR;
	process.env.EIGHT_DATA_DIR = dir;
	try {
		return fn();
	} finally {
		if (had) process.env.EIGHT_DATA_DIR = before;
		else delete process.env.EIGHT_DATA_DIR;
	}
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
	"control-evidence-freshness",
	"control-ci-capabilities",
	"control-runner-boundary",
	"control-git-topology",
	"control-refine-harness",
	"control-8gm-findings",
	"control-8gm-harness",
	// The host lane: checks that must see the machine and the network, which
	// the control sandbox removes. Appended after the controls on purpose.
	"host-restore-local-services",
	"host-check-control-verdicts",
	"host-measure-decide-savings",
	"host-check-milestones",
];

describe("register-control-crons", () => {
	it("creates one shell job per control on a clean data dir", () => {
		const dir = freshDir();
		const result = run(dir);
		expect(result.status).toBe(0);

		const jobs = readJobs(dir);
		expect(jobs).toHaveLength(REGISTERED_JOBS);
		expect(jobs.map((job) => job.id)).toEqual(EXPECTED_IDS);
		for (const job of jobs) {
			expect(job.type).toBe("shell");
			expect(job.enabled).toBe(true);
			expect(job.recurring).toBe(true);
			expect(job.payload.length).toBeGreaterThan(0);
			expect(job.name.length).toBeGreaterThan(0);
		}
	});

	it("runs every control inside the sandbox and records the verdict", () => {
		const dir = freshDir();
		run(dir);
		// The host lane is deliberately outside the sandbox: those checks must
		// see the machine and the network, which the sandbox removes. Every
		// control is inside it, and no control may be outside.
		const controls = HOST_CHECKS.map((check) => check.id);
		for (const job of readJobs(dir)) {
			if (controls.includes(job.id)) {
				expect(job.payload).not.toContain("scripts/run-control.sh");
				continue;
			}
			expect(job.payload).toContain("scripts/run-control.sh");
			expect(job.payload).toContain(job.id);
			expect(job.sentinel).toBe(join(dir, "controls", `${job.id}.evidence.json`));
		}
	});

	it("quotes the control's command so the shell cannot misread it", () => {
		expect(shellQuote("bun run preflight:parse")).toBe("'bun run preflight:parse'");
		expect(shellQuote("echo 'x'")).toBe(`'echo '\\''x'\\'''`);
	});

	it("staggers every schedule across the hour", () => {
		const dir = freshDir();
		run(dir);
		const minutes = readJobs(dir).map((job) => job.expression);
		expect(new Set(minutes).size).toBe(REGISTERED_JOBS);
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
		expect(summary.added).toBe(REGISTERED_JOBS);
		expect(summary.untouched).toBe(1);

		const jobs = readJobs(dir);
		expect(jobs).toHaveLength(REGISTERED_JOBS + 1);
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

	it("writes nothing on --dry-run, and reports every control to add", () => {
		const dir = freshDir();
		const result = run(dir, "--dry-run", "--json");
		expect(result.status).toBe(0);
		expect(existsSync(cronFile(dir))).toBe(false);

		const summary = JSON.parse(result.stdout);
		expect(summary.dryRun).toBe(true);
		expect(summary.added).toBe(REGISTERED_JOBS);
		expect(summary.jobs.map((job) => job.id)).toEqual(EXPECTED_IDS);
	});

	it("does not modify an existing file on --dry-run", () => {
		const dir = freshDir();
		run(dir);
		const before = readFileSync(cronFile(dir), "utf8");
		expect(run(dir, "--dry-run").status).toBe(0);
		expect(readFileSync(cronFile(dir), "utf8")).toBe(before);
	});

	it("exits 6 when a daemon is detected, and writes nothing", () => {
		const dir = freshDir();
		const code = withDataDir(dir, () => main([], CONTROLS, () => true));
		expect(code).toBe(EXIT_DAEMON);
		expect(existsSync(cronFile(dir))).toBe(false);
	});

	it("writes through a detected daemon when --force is passed", () => {
		const dir = freshDir();
		const code = withDataDir(dir, () => main(["--force"], CONTROLS, () => true));
		expect(code).toBe(0);
		expect(readJobs(dir).map((job) => job.id)).toEqual(EXPECTED_IDS);
	});

	it("does not block --dry-run on a detected daemon", () => {
		const dir = freshDir();
		const code = withDataDir(dir, () => main(["--dry-run"], CONTROLS, () => true));
		expect(code).toBe(0);
		expect(existsSync(cronFile(dir))).toBe(false);
	});

	it("fails open when ps cannot be run", () => {
		expect(
			isDaemonRunning(() => {
				throw new Error("spawn ps ENOENT");
			}),
		).toBe(false);
	});

	it("reads a running daemon out of ps output", () => {
		expect(isDaemonRunning(() => "bun packages/daemon/index.ts\n")).toBe(true);
		expect(isDaemonRunning(() => "nginx: worker process\n")).toBe(false);
	});

	posixIt("refuses a CLI run whose `ps` reports a daemon", () => {
		const dir = freshDir();
		const result = runWith(psShim("  1  1 ? 00:00:00 bun packages/daemon/index.ts"), dir);
		expect(result.status).toBe(EXIT_DAEMON);
		expect(existsSync(cronFile(dir))).toBe(false);
		expect(result.stderr).toContain("--force");
	});

	posixIt("lets a CLI run with --force through a detected daemon", () => {
		const dir = freshDir();
		const result = runWith(
			psShim("  1  1 ? 00:00:00 bun packages/daemon/index.ts"),
			dir,
			"--force",
		);
		expect(result.status).toBe(0);
		expect(readJobs(dir)).toHaveLength(REGISTERED_JOBS);
	});

	posixIt("lets a CLI --dry-run through a detected daemon", () => {
		const dir = freshDir();
		const result = runWith(
			psShim("  1  1 ? 00:00:00 bun packages/daemon/index.ts"),
			dir,
			"--dry-run",
		);
		expect(result.status).toBe(0);
		expect(existsSync(cronFile(dir))).toBe(false);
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

	it("reports a second run as unchanged, not updated", () => {
		const dir = freshDir();
		expect(run(dir).status).toBe(0);
		const payload = JSON.parse(run(dir, "--json").stdout);
		expect(payload.added).toBe(0);
		expect(payload.updated).toBe(0);
		expect(payload.unchanged).toBe(REGISTERED_JOBS);
	});

	it("declares every control the product actually ships", () => {
		expect(CONTROLS.map((control) => control.command)).toEqual([
			"bun run preflight:parse",
			"bun run check:foreign-runtimes",
			"bun test scripts/check-invocations.test.mjs",
			"bun test scripts/from-evidence.test.mjs",
			"bun test scripts/instrument-invariants.test.mjs",
			"bun test scripts/excluded-parse-check.test.mjs",
			"node scripts/control-evidence.mjs --check --except control-evidence-freshness",
			"node scripts/check-ci-capabilities.mjs",
			"node scripts/check-runner-boundary.mjs",
			"node scripts/check-git-topology.mjs",
			"bun run check:refine-harness",
			"bun run check:8gm-findings",
			"bun run check:8gm-harness",
		]);
	});
});

/**
 * This box has two homes. A WSL daemon reads `/home/<user>/.8gent/cron.json`; a
 * daemon started from Windows reads `C:\Users\<user>\.8gent\cron.json`. Writing
 * the controls into the one the daemon does not read registers jobs that never
 * run, and the script would report success - so the guard exists to turn a silent
 * no-op into a refusal.
 */
describe("split-brain guard", () => {
	/** A `cron.json` that already holds the controls, as the live file does. */
	function withControls(path) {
		const jobs = CONTROLS.map((control) => ({
			id: control.id,
			name: control.name,
			expression: control.expression,
		}));
		writeFileSync(path, JSON.stringify(jobs));
	}

	it("names a sibling that already holds the controls", () => {
		const target = join(freshDir(), "cron.json");
		const other = join(freshDir(), "cron.json");
		withControls(other);
		expect(shadowingControls(target, CONTROLS, [other])).toEqual([
			{ path: other, controlJobs: CONTROLS.length },
		]);
	});

	it("stays quiet when the target already holds them", () => {
		const target = join(freshDir(), "cron.json");
		const other = join(freshDir(), "cron.json");
		withControls(target);
		withControls(other);
		expect(shadowingControls(target, CONTROLS, [other])).toEqual([]);
	});

	it("ignores a sibling holding only foreign jobs", () => {
		const target = join(freshDir(), "cron.json");
		const other = join(freshDir(), "cron.json");
		writeFileSync(other, JSON.stringify([{ id: "ceo", name: "CEO Daily Summary" }]));
		expect(shadowingControls(target, CONTROLS, [other])).toEqual([]);
	});

	it("ignores a sibling that fails to parse", () => {
		const target = join(freshDir(), "cron.json");
		const other = join(freshDir(), "cron.json");
		writeFileSync(other, "{ not json");
		expect(shadowingControls(target, CONTROLS, [other])).toEqual([]);
	});

	it("never reports the target as its own sibling", () => {
		const target = join(freshDir(), "cron.json");
		withControls(target);
		expect(shadowingControls(target, CONTROLS, [target])).toEqual([]);
	});

	it("refuses to write the file the daemon will not read", () => {
		const dir = freshDir();
		const other = join(freshDir(), "cron.json");
		withControls(other);
		const code = withDataDir(dir, () => main([], CONTROLS, () => false, [other]));
		expect(code).toBe(EXIT_SPLIT_BRAIN);
		expect(existsSync(join(dir, "cron.json"))).toBe(false);
	});

	it("writes anyway when --force is passed", () => {
		const dir = freshDir();
		const other = join(freshDir(), "cron.json");
		withControls(other);
		const code = withDataDir(dir, () => main(["--force"], CONTROLS, () => false, [other]));
		expect(code).toBe(0);
		expect(existsSync(join(dir, "cron.json"))).toBe(true);
	});

	it("lets a dry run through, since it writes nothing", () => {
		const dir = freshDir();
		const other = join(freshDir(), "cron.json");
		withControls(other);
		const code = withDataDir(dir, () => main(["--dry-run"], CONTROLS, () => false, [other]));
		expect(code).toBe(0);
		expect(existsSync(join(dir, "cron.json"))).toBe(false);
	});

	it("does not pre-empt a malformed target with the split-brain code", () => {
		const dir = freshDir();
		const other = join(freshDir(), "cron.json");
		withControls(other);
		writeFileSync(join(dir, "cron.json"), "{ not json");
		const code = withDataDir(dir, () => main([], CONTROLS, () => false, [other]));
		expect(code).toBe(EXIT_MALFORMED);
	});
});
