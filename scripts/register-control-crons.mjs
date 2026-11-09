/**
 * Register the six governance controls on the daemon's own scheduler.
 *
 * Why this exists
 * ---------------
 * `packages/daemon/cron.ts` ships a scheduler. Nothing is registered on it, so
 * every governance control only runs when a human pushes. This script is the
 * registration path: it writes the six controls into the scheduler's own
 * `cron.json` as `shell` jobs, so they run on a timetable with no human.
 *
 * Shape compatibility
 * -------------------
 * The records written here are `CronJob` records from `packages/daemon/cron.ts`.
 * That interface carries the shell command in `payload` (there is no `command`
 * field), and requires `lastRun`, `nextRun` and `recurring`, so those are
 * written too. Jobs are serialized with `JSON.stringify(jobs, null, 2)` - the
 * same call `saveJobs()` uses - so the daemon rewrites the file in the same
 * shape and the two never fight over format.
 *
 * The data dir is resolved here rather than imported from `packages/`, because
 * a script in `scripts/` must not depend on the product it exercises. The
 * resolution mirrors `cronPath()` in `packages/daemon/cron.ts`, which defers to
 * `getDataDir()` in `packages/daemon/data-dir.ts`:
 *
 *     EIGHT_DATA_DIR || join(os.homedir(), ".8gent")   ->   cron.json
 *
 * If that resolution changes, this comment is the pointer to the change.
 *
 * Idempotent, and it will not clobber
 * -----------------------------------
 * Jobs are matched by `id`. Ours are updated in place; jobs with any other id
 * are preserved byte-for-byte. Running the script twice produces an identical
 * file. Runtime state the daemon owns (`lastRun`, `nextRun`) is preserved
 * rather than reset, so re-registering does not erase a job's history.
 *
 * The schedules are staggered across the hour so six suites do not start in
 * the same minute and fight for the same CPU.
 *
 * The daemon owns cron.json
 * -------------------------
 * `packages/daemon/index.ts` keeps the job list in memory and rewrites
 * `cron.json` on every `saveJobs()`, so a write made while it runs is lost
 * within one scheduler tick. Before writing, this script looks for a running
 * `packages/daemon/index.ts` in `ps -eo args` on Linux and refuses when it
 * finds one - unless `--force` is passed. The check fails open: a missing or
 * unusable `ps` is not evidence of a running daemon and never blocks a write.
 * `--dry-run` writes nothing, so the guard does not apply to it.
 *
 * Exit codes
 * ----------
 *   0  registered / updated (or `--dry-run` reported, which writes nothing)
 *   2  usage error: unknown flag
 *   3  existing cron.json is not valid JSON - nothing written
 *   4  cannot resolve or create the data dir / cannot write cron.json
 *   5  nothing to register (empty control list) - never reported as success
 *   6  a daemon is running and would overwrite this write - nothing written;
 *      stop it and re-run, or pass `--force` to accept the overwrite
 *
 * Usage
 * -----
 *   node scripts/register-control-crons.mjs [--dry-run] [--json] [--force]
 */

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const EXIT_OK = 0;
export const EXIT_USAGE = 2;
export const EXIT_MALFORMED = 3;
export const EXIT_NO_DATA_DIR = 4;
export const EXIT_EMPTY = 5;
export const EXIT_DAEMON = 6;

/**
 * The six governance controls, each already runnable via `package.json` or an
 * existing test file. Minutes are staggered across the hour on purpose.
 */
export const CONTROLS = [
	{
		id: "control-preflight-parse",
		name: "control: preflight parse",
		command: "bun run preflight:parse",
		expression: "5 * * * *",
	},
	{
		id: "control-check-foreign-runtimes",
		name: "control: foreign runtimes",
		command: "bun run check:foreign-runtimes",
		expression: "15 * * * *",
	},
	{
		id: "control-check-invocations",
		name: "control: invocations",
		command: "bun test scripts/check-invocations.test.mjs",
		expression: "25 * * * *",
	},
	{
		id: "control-from-evidence",
		name: "control: from evidence",
		command: "bun test scripts/from-evidence.test.mjs",
		expression: "35 * * * *",
	},
	{
		id: "control-instrument-invariants",
		name: "control: instrument invariants",
		command: "bun test scripts/instrument-invariants.test.mjs",
		expression: "45 * * * *",
	},
	{
		id: "control-excluded-parse-check",
		name: "control: excluded parse check",
		command: "bun test scripts/excluded-parse-check.test.mjs",
		expression: "55 * * * *",
	},
];

/**
 * Data dir, mirroring `getDataDir()`: `EIGHT_DATA_DIR`, else `~/.8gent`.
 * Throws when neither resolves - the caller turns that into exit code 4.
 */
export function dataDir(env = process.env) {
	const override = env.EIGHT_DATA_DIR;
	if (override) return override;
	const home = homedir();
	if (!home) throw new Error("no EIGHT_DATA_DIR and no home directory");
	return join(home, ".8gent");
}

/** Path of the scheduler's job file, mirroring `cronPath()`. */
export function cronPath(env = process.env) {
	return join(dataDir(env), "cron.json");
}

/** Process whose in-memory job list wins over anything we write here. */
const DAEMON_ENTRY = "packages/daemon/index.ts";

/**
 * Is the daemon running?
 *
 * The daemon rewrites `cron.json` on every `saveJobs()`, so writing while it
 * runs destroys the write within one tick. Linux exposes the full command line
 * for every process through `ps -eo args`; a line mentioning the daemon entry
 * point means it holds the file. The check fails open: if `ps` is missing or
 * fails, that is not evidence of a daemon and the write proceeds.
 *
 * `exec` is a seam for callers that already know the answer (tests); it has
 * the `execFileSync(file, args, options)` shape and returns stdout as a string.
 */
export function isDaemonRunning(exec = execFileSync) {
	try {
		const output = exec("ps", ["-eo", "args"], {
			encoding: "utf8",
			// A busy machine can carry a lot of command lines; the default 1 MiB
			// buffer would trip, fail open, and silently disarm the guard.
			maxBuffer: 16 * 1024 * 1024,
		});
		return output.split("\n").some((line) => line.includes(DAEMON_ENTRY));
	} catch {
		return false;
	}
}

/**
 * Read the existing job list. A missing file is an empty list; a file that is
 * not a JSON array throws, which the caller turns into exit code 3.
 */
export function readExisting(file) {
	if (!existsSync(file)) return [];
	const raw = readFileSync(file, "utf8");
	const parsed = JSON.parse(raw);
	if (!Array.isArray(parsed)) throw new SyntaxError("top level is not a JSON array");
	return parsed;
}

/** One `CronJob` record for a control, in the daemon's field order. */
export function toJob(control) {
	return {
		id: control.id,
		name: control.name,
		expression: control.expression,
		type: "shell",
		payload: control.command,
		enabled: true,
		lastRun: null,
		nextRun: null,
		lastExitCode: null,
		lastFailure: null,
		// The slowest control suite takes ~90s; 300s bounds a hung run without
		// failing a slow machine. A control that exceeds it is broken, and a
		// killed run is a fact someone can act on - unlike an open-ended hang.
		timeoutSeconds: control.timeoutSeconds ?? 300,
		recurring: true,
	};
}

/**
 * Attach an effect sentinel to each of our jobs.
 *
 * `CronJob` has no output field, so `check-loop-liveness.mjs` cannot answer
 * "did this job do anything" from the record alone. A job declares `sentinel`
 * — a path to an artifact — and the shell payload touches it only after the
 * command exits clean, so the marker means exactly what Hadoop's `_SUCCESS`
 * means: this finished, and it finished without an error.
 *
 * Applied as a post-pass so `toJob` stays pure. `control.command` is untouched,
 * which keeps the six pinned command strings in the test equal to the six the
 * product ships; only `payload` grows the marker.
 */
function withSentinels(jobs, dir) {
	const ours = new Map(CONTROLS.map((control) => [control.id, control]));
	return jobs.map((job) => {
		const control = job && typeof job === "object" ? ours.get(job.id) : undefined;
		if (!control) return job;
		const sentinel = `${dir}/${job.id}.ok`;
		return {
			...job,
			payload: `${control.command} && touch ${JSON.stringify(sentinel)}`,
			sentinel,
		};
	});
}

/**
 * Fold the controls into the existing job list.
 *
 * Existing order is kept, missing jobs are appended, and any job whose id is
 * not ours is passed through untouched. Only the definition is ours to
 * rewrite; `lastRun`/`nextRun` belong to the daemon and survive.
 */
export function mergeJobs(existing, controls) {
	const desired = controls.map(toJob);
	const byId = new Map(desired.map((job) => [job.id, job]));
	const placed = new Set();
	const seenOnce = new Set();
	const jobs = [];
	const summary = { added: 0, updated: 0, unchanged: 0, untouched: 0 };

	for (const job of existing) {
		if (!job || typeof job !== "object" || typeof job.id !== "string") {
			jobs.push(job);
			summary.untouched += 1;
			continue;
		}
		const want = byId.get(job.id);
		if (!want) {
			jobs.push(job);
			summary.untouched += 1;
			continue;
		}
		// A hand-edited file can already carry our id twice; keep the first only.
		if (seenOnce.has(job.id)) continue;
		seenOnce.add(job.id);
		placed.add(job.id);
		const next = {
			...want,
			lastRun: job.lastRun ?? null,
			nextRun: job.nextRun ?? null,
			lastExitCode: job.lastExitCode ?? null,
			lastFailure: job.lastFailure ?? null,
		};
		if (JSON.stringify(next) === JSON.stringify(job)) {
			jobs.push(job);
			summary.unchanged += 1;
		} else {
			jobs.push(next);
			summary.updated += 1;
		}
	}

	for (const job of desired) {
		if (placed.has(job.id)) continue;
		jobs.push(job);
		summary.added += 1;
	}

	return { jobs, summary };
}

function report(file, jobs, summary, { dryRun, json }) {
	if (json) {
		const payload = {
			cronPath: file,
			dryRun,
			added: summary.added,
			updated: summary.updated,
			unchanged: summary.unchanged,
			untouched: summary.untouched,
			jobs,
		};
		process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
		return;
	}
	const prefix = dryRun ? "[cron-register] dry run: " : "[cron-register] ";
	console.log(`${prefix}${file}`);
	console.log(
		`${prefix}added ${summary.added}, updated ${summary.updated}, unchanged ${summary.unchanged}, untouched ${summary.untouched}`,
	);
	if (dryRun) {
		for (const job of jobs) {
			console.log(`${prefix}would write ${job.id}  ${job.expression}  ${job.payload}`);
		}
	}
	const changed = summary.added + summary.updated;
	console.log(
		`${prefix}${dryRun ? "would register" : "registered"} ${changed} of ${jobs.length} jobs`,
	);
}

/** Run the registrar. Returns the exit code; never calls `process.exit`. */
export function main(
	argv = process.argv.slice(2),
	controls = CONTROLS,
	daemonCheck = isDaemonRunning,
) {
	const known = new Set(["--dry-run", "--json", "--force"]);
	const unknown = argv.filter((arg) => !known.has(arg));
	if (unknown.length > 0) {
		console.error(`[cron-register] unknown argument: ${unknown.join(" ")}`);
		console.error(
			"[cron-register] usage: register-control-crons.mjs [--dry-run] [--json] [--force]",
		);
		return EXIT_USAGE;
	}
	const dryRun = argv.includes("--dry-run");
	const json = argv.includes("--json");
	const force = argv.includes("--force");

	// An empty control list is a bug upstream, never a success.
	if (controls.length === 0) {
		console.error("[cron-register] refusing: control list is empty, nothing would run");
		return EXIT_EMPTY;
	}

	// A dry run writes nothing, so a live daemon cannot undo it - never block it.
	if (!dryRun && !force && daemonCheck()) {
		console.error("[cron-register] refusing: a daemon is running and holds cron.json in memory");
		console.error("[cron-register] the daemon rewrites it from memory on every tick");
		console.error("[cron-register] so this write would be lost within one tick");
		console.error("[cron-register] stop the daemon (Ctrl-C it, or kill packages/daemon/index.ts)");
		console.error("[cron-register] and re-run, or pass --force if you accept the overwrite");
		return EXIT_DAEMON;
	}

	let file;
	try {
		file = cronPath();
	} catch (err) {
		console.error(`[cron-register] cannot resolve data dir: ${err.message}`);
		return EXIT_NO_DATA_DIR;
	}

	let existing;
	try {
		existing = readExisting(file);
	} catch (err) {
		console.error(`[cron-register] ${file} is not valid JSON: ${err.message}`);
		console.error("[cron-register] refusing to overwrite it; move it aside or fix it by hand");
		return EXIT_MALFORMED;
	}

	const merged = mergeJobs(existing, controls);
	const jobs = withSentinels(merged.jobs, dirname(file));
	const summary = merged.summary;

	if (!dryRun) {
		try {
			mkdirSync(dirname(file), { recursive: true });
			writeFileSync(file, JSON.stringify(jobs, null, 2), "utf8");
		} catch (err) {
			console.error(`[cron-register] cannot write ${file}: ${err.message}`);
			return EXIT_NO_DATA_DIR;
		}
	}

	report(file, jobs, summary, { dryRun, json });
	return EXIT_OK;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
	process.exit(main());
}
