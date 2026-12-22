#!/usr/bin/env node
/**
 * Check that scheduled agent loops are alive, and say which axis is broken.
 *
 * Why this exists
 * ---------------
 * `packages/daemon/cron.ts` persists `lastRun`, `lastExitCode` and
 * `lastFailure` per job, and nothing reads them. An exit code of 0 only
 * proves a process ended without self-reporting failure: a job can stop being
 * scheduled, a job can run and fail, and a job can run and succeed while
 * producing no effect. Those are three independent questions:
 *
 *   1. ran        - did it run inside its period (freshness)?
 *   2. progressed - did the last run succeed (exit code + verbatim failure)?
 *   3. effect     - did it produce its declared artifact (`sentinel` on disk)?
 *
 * Every axis is reported for every job. An axis the record cannot answer is
 * reported as `unmeasured`, never as healthy: a missing measurement and a
 * passing measurement are different facts. The same rule kills the tempting
 * "did it exit 0?" check - exit status is one axis, not the answer.
 *
 * Freshness
 * ---------
 * The period comes from the job's cron `expression`: `m * * * *` is hourly,
 * `m h * * *` is daily, and a step form — minute field written `*` then
 * `/N` — is N minutes. A job is stale when
 * `now - lastRun` exceeds `period * 1.5 + 10 minutes`; the same window bounds
 * a declared sentinel's mtime. Anything else (ranges, lists, day-of-week,
 * `once:` one-shots) is reported as unmeasured rather than guessed at.
 *
 * `lastRun: null` is `never-run` - a distinct finding from `stale`. An
 * enabled job that never ran has already missed its first deadline, so both
 * are failures.
 *
 * Effect
 * ------
 * `CronJob` has no output field. A job opts in to the effect axis by carrying
 * `sentinel`: a path to the artifact that proves it did its work. The same
 * `_SUCCESS`-marker model Hadoop's `FileOutputCommitter` uses: an artifact on
 * disk is evidence; a log line is not. Relative sentinels resolve against the
 * data dir (the directory holding `cron.json`), because the daemon has no
 * stable working directory.
 *
 * Shape compatibility
 * -------------------
 * Records are `CronJob` from `packages/daemon/cron.ts`: the shell command is
 * in `payload` (there is no `command` field), and `lastExitCode` is only
 * written for `shell` jobs. Nothing is imported from `packages/`, because a
 * script in `scripts/` must not depend on the product it exercises. The data
 * dir is reproduced here, mirroring `getDataDir()` in
 * `packages/daemon/data-dir.ts`:
 *
 *     EIGHT_DATA_DIR || join(os.homedir(), ".8gent")   ->   cron.json
 *
 * If that resolution changes, this comment is the pointer to the change.
 *
 * Exit codes
 * ----------
 *   0  every enabled job passed: no axis reported never-run, stale, failed or
 *      missing. An axis the record cannot answer is printed as `unmeasured`
 *      for that job and is never counted as a pass.
 *   2  at least one real failure: never-run, stale, non-zero `lastExitCode`
 *      (or a recorded `lastFailure`), or a declared sentinel that is missing
 *      or older than the window. An unknown flag also exits 2: the caller
 *      asked for something this does not do.
 *   3  cron.json exists but is not valid JSON, or is not a JSON array
 *   4  cannot resolve the data dir, or cannot read the job file
 *   5  zero enabled jobs - zero measured is never reported as success
 *
 * Usage
 * -----
 *   node scripts/check-loop-liveness.mjs [--json]
 */

import { existsSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const EXIT_OK = 0;
export const EXIT_FAILED = 2;
export const EXIT_MALFORMED = 3;
export const EXIT_NO_DATA_DIR = 4;
export const EXIT_EMPTY = 5;

/** Deadline = one and a half periods plus a flat grace, in minutes. */
const PERIOD_SLACK = 1.5;
const GRACE_MINUTES = 10;

const AXES = ["ran", "progressed", "effect"];
const PLAIN_NUMBER = /^\d{1,2}$/;
const STEPPED = /^\*\/(\d+)$/;

/**
 * Data dir, mirroring `getDataDir()`: `EIGHT_DATA_DIR`, else `~/.8gent`.
 * Throws when neither resolves - the caller turns that into exit code 4.
 */
export function dataDir(env = process.env, home = homedir()) {
	const override = env.EIGHT_DATA_DIR;
	if (override) return override;
	if (!home) throw new Error("no EIGHT_DATA_DIR and no home directory");
	return join(home, ".8gent");
}

/** Path of the scheduler's job file, mirroring `cronPath()`. */
export function cronPath(env = process.env, home = homedir()) {
	return join(dataDir(env, home), "cron.json");
}

/**
 * Read the job list. A missing file is an empty list; anything that is not a
 * JSON array throws a `SyntaxError`, which the caller turns into exit code 3.
 */
export function readJobs(file) {
	if (!existsSync(file)) return [];
	const raw = readFileSync(file, "utf8");
	const parsed = JSON.parse(raw);
	if (!Array.isArray(parsed)) throw new SyntaxError("top level is not a JSON array");
	return parsed;
}

/**
 * Minutes between scheduled runs, for the plain forms this checker supports.
 * Returns null when the expression is outside them: an unsupported schedule
 * is a hole in the measurement, not a guess.
 */
export function periodMinutes(expression) {
	if (typeof expression !== "string") return null;
	if (expression.startsWith("once:")) return null;
	const parts = expression.trim().split(/\s+/);
	if (parts.length !== 5) return null;
	const [minute, hour, day, month, weekday] = parts;
	if (day !== "*" || month !== "*" || weekday !== "*") return null;

	const stepped = STEPPED.exec(minute);
	if (stepped) {
		const step = Number.parseInt(stepped[1], 10);
		if (!Number.isInteger(step) || step < 1 || step > 60 || hour !== "*") return null;
		return step;
	}

	if (!PLAIN_NUMBER.test(minute)) return null;
	if (Number.parseInt(minute, 10) > 59) return null;
	if (hour === "*") return 60;
	if (!PLAIN_NUMBER.test(hour)) return null;
	if (Number.parseInt(hour, 10) > 23) return null;
	return 24 * 60;
}

/** The freshness window for an expression, or null when it cannot be derived. */
export function freshnessWindow(expression) {
	const period = periodMinutes(expression);
	if (period === null) return null;
	return { periodMinutes: period, thresholdMinutes: period * PERIOD_SLACK + GRACE_MINUTES };
}

function parseInstant(value) {
	if (typeof value !== "string") return null;
	const date = new Date(value);
	return Number.isNaN(date.getTime()) ? null : date;
}

function minutesSince(date, now) {
	return (now.getTime() - date.getTime()) / 60_000;
}

function fmtMinutes(minutes) {
	if (!Number.isFinite(minutes)) return "unknown";
	if (minutes < 1) return `${Math.round(minutes * 60)}s`;
	if (minutes < 120) return `${Math.round(minutes)}m`;
	return `${(minutes / 60).toFixed(1)}h`;
}

/** Axis 1: did it run inside its period? */
export function ranAxis(job, now) {
	if (job.lastRun === null || job.lastRun === undefined) {
		return {
			status: "never-run",
			detail: "lastRun is null: the job has never completed a run",
		};
	}
	const last = parseInstant(job.lastRun);
	if (!last) {
		return {
			status: "unmeasured",
			detail: `lastRun is not a valid timestamp: ${JSON.stringify(job.lastRun)}`,
		};
	}
	const window = freshnessWindow(job.expression);
	if (!window) {
		return {
			status: "unmeasured",
			detail: `cannot derive a period from expression ${JSON.stringify(job.expression)}`,
		};
	}
	const age = minutesSince(last, now);
	const windowText =
		`${fmtMinutes(window.thresholdMinutes)} ` +
		`(period ${fmtMinutes(window.periodMinutes)} * ${PERIOD_SLACK} + ${GRACE_MINUTES}m grace)`;
	if (age > window.thresholdMinutes) {
		return { status: "stale", detail: `last ran ${fmtMinutes(age)} ago, window is ${windowText}` };
	}
	return { status: "healthy", detail: `last ran ${fmtMinutes(age)} ago, window is ${windowText}` };
}

/**
 * Axis 2: did the last run succeed?
 *
 * `lastExitCode !== null && lastExitCode !== 0` is the definition, but a
 * recorded `lastFailure` is a failure even when no exit code accompanies it:
 * `cron.ts` writes `lastFailure` for thrown errors on webhook and
 * agent-prompt jobs, which never get an exit code. Both are surfaced, the
 * failure verbatim.
 */
export function progressedAxis(job) {
	const recorded = job.lastFailure;
	const failure = typeof recorded === "string" && recorded !== "" ? recorded : null;
	const code = job.lastExitCode ?? null;
	if (failure !== null || (code !== null && code !== 0)) {
		const why = [];
		if (code !== null) why.push(`lastExitCode ${code}`);
		else why.push("no exit code recorded");
		if (failure !== null) why.push(`lastFailure: ${failure}`);
		return {
			status: "failed",
			detail: why.join(", "),
			lastExitCode: code,
			lastFailure: failure,
		};
	}
	if (code === null) {
		return {
			status: "unmeasured",
			detail:
				job.type === "shell"
					? "no exit code recorded yet"
					: `cron.ts records an exit code only for shell jobs, not ${JSON.stringify(job.type)}`,
			lastExitCode: null,
			lastFailure: null,
		};
	}
	return { status: "healthy", detail: "lastExitCode 0", lastExitCode: 0, lastFailure: null };
}

/** Axis 3: did the job leave its declared artifact, recent enough to matter? */
export function effectAxis(job, { now, dataDirPath }) {
	const declared = job.sentinel;
	if (typeof declared !== "string" || declared.trim() === "") {
		return {
			status: "unmeasured",
			detail: "no sentinel declared: nothing on disk can prove this job had an effect",
			sentinel: null,
		};
	}
	const sentinel = isAbsolute(declared) ? declared : join(dataDirPath, declared);
	if (!existsSync(sentinel)) {
		return {
			status: "missing",
			detail: `declared sentinel does not exist: ${sentinel}`,
			sentinel,
		};
	}
	let stat;
	try {
		stat = statSync(sentinel);
	} catch (err) {
		return {
			status: "unmeasured",
			detail: `sentinel exists but cannot be stat'ed: ${err.message}: ${sentinel}`,
			sentinel,
		};
	}
	const window = freshnessWindow(job.expression);
	if (!window) {
		return {
			status: "unmeasured",
			detail: `sentinel exists but there is no period to judge its mtime against: ${sentinel}`,
			sentinel,
		};
	}
	const age = minutesSince(stat.mtime, now);
	const windowText = `${fmtMinutes(window.thresholdMinutes)} (same window as lastRun)`;
	if (age > window.thresholdMinutes) {
		return {
			status: "stale",
			detail: `sentinel mtime is ${fmtMinutes(age)} old, window is ${windowText}: ${sentinel}`,
			sentinel,
		};
	}
	return {
		status: "healthy",
		detail: `sentinel mtime is ${fmtMinutes(age)} old, window is ${windowText}: ${sentinel}`,
		sentinel,
	};
}

/** All three axes for one job, plus the flat list of what actually failed. */
export function evaluateJob(job, options) {
	const axes = {
		ran: ranAxis(job, options.now),
		progressed: progressedAxis(job),
		effect: effectAxis(job, options),
	};
	const failures = [];
	if (axes.ran.status === "never-run" || axes.ran.status === "stale") {
		failures.push(`ran: ${axes.ran.detail}`);
	}
	if (axes.progressed.status === "failed") {
		failures.push(`progressed: ${axes.progressed.detail}`);
	}
	if (axes.effect.status === "missing" || axes.effect.status === "stale") {
		failures.push(`effect: ${axes.effect.detail}`);
	}
	return {
		id: typeof job.id === "string" ? job.id : "(no id)",
		name: typeof job.name === "string" ? job.name : "(no name)",
		expression: job.expression ?? null,
		type: job.type ?? null,
		axes,
		status: failures.length === 0 ? "ok" : "failed",
		failures,
	};
}

/** Evaluate every enabled job. Jobs that are off are not measured at all. */
export function evaluate(jobs, options) {
	const enabled = jobs.filter((job) => job && typeof job === "object" && job.enabled === true);
	const entries = enabled.map((job) => evaluateJob(job, options));
	const failed = entries.filter((entry) => entry.status === "failed").length;
	return {
		enabled: enabled.length,
		jobs: entries,
		ok: entries.length - failed,
		failed,
	};
}

function exitCodeFor(result) {
	if (result.enabled === 0) return EXIT_EMPTY;
	if (result.failed > 0) return EXIT_FAILED;
	return EXIT_OK;
}

function printTable(entries) {
	const header = ["JOB", "RAN", "PROGRESSED", "EFFECT", "STATUS"];
	const rows = entries.map((job) => [
		job.id,
		job.axes.ran.status,
		job.axes.progressed.status,
		job.axes.effect.status,
		job.status,
	]);
	const widths = header.map((title, index) =>
		Math.max(title.length, ...rows.map((row) => row[index].length)),
	);
	const line = (row) =>
		row
			.map((value, index) => value.padEnd(widths[index]))
			.join("  ")
			.trimEnd();
	console.log(line(header));
	for (const row of rows) console.log(line(row));

	for (const job of entries) {
		for (const axis of AXES) {
			const value = job.axes[axis];
			if (value.status === "healthy") continue;
			const mark = value.status === "unmeasured" ? "·" : "!";
			console.log(`  ${mark} ${job.id} ${axis}: ${value.status} - ${value.detail}`);
		}
	}
}

function report(file, result, { now, json, code }) {
	if (json) {
		const payload = {
			cronPath: file,
			now: now.toISOString(),
			exitCode: code,
			totals: { enabled: result.enabled, ok: result.ok, failed: result.failed },
			jobs: result.jobs,
		};
		process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
		return;
	}

	console.log(`[loop-liveness] ${file}`);
	if (result.enabled === 0) {
		console.log("[loop-liveness] 0 enabled jobs: nothing measured, nothing is healthy");
		console.log(`[loop-liveness] exit ${code}`);
		return;
	}
	printTable(result.jobs);
	console.log(
		`[loop-liveness] ${result.enabled} enabled jobs: ${result.ok} ok, ${result.failed} failed`,
	);
	console.log(`[loop-liveness] exit ${code}`);
}

/** Run the checker. Returns the exit code; never calls `process.exit`. */
export function main(argv = process.argv.slice(2), env = process.env, home = homedir()) {
	const unknown = argv.filter((arg) => arg !== "--json");
	if (unknown.length > 0) {
		console.error(`[loop-liveness] unknown argument: ${unknown.join(" ")}`);
		console.error("[loop-liveness] usage: check-loop-liveness.mjs [--json]");
		return EXIT_FAILED;
	}
	const json = argv.includes("--json");

	let file;
	try {
		file = cronPath(env, home);
	} catch (err) {
		console.error(`[loop-liveness] cannot resolve data dir: ${err.message}`);
		return EXIT_NO_DATA_DIR;
	}

	let jobs;
	try {
		jobs = readJobs(file);
	} catch (err) {
		if (err instanceof SyntaxError) {
			console.error(`[loop-liveness] ${file} is not valid JSON: ${err.message}`);
			console.error("[loop-liveness] fix the file by hand; nothing was assumed healthy");
			return EXIT_MALFORMED;
		}
		console.error(`[loop-liveness] cannot read ${file}: ${err.message}`);
		return EXIT_NO_DATA_DIR;
	}

	const now = new Date();
	const result = evaluate(jobs, { now, dataDirPath: dirname(file) });
	const code = exitCodeFor(result);
	report(file, result, { now, json, code });
	return code;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
	// `exitCode` rather than `process.exit()`: the write of a large `--json`
	// report is asynchronous on a pipe, and `process.exit()` can truncate it.
	process.exitCode = main();
}
