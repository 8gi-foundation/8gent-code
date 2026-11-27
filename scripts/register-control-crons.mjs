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
 *   7  a different data dir already holds these controls, so a write here
 *      would register jobs the daemon never reads - nothing written; point
 *      `EIGHT_DATA_DIR` at that dir, or pass `--force`
 *
 * Usage
 * -----
 *   node scripts/register-control-crons.mjs [--dry-run] [--json] [--force]
 */

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const EXIT_OK = 0;
export const EXIT_USAGE = 2;
export const EXIT_MALFORMED = 3;
export const EXIT_NO_DATA_DIR = 4;
export const EXIT_EMPTY = 5;
export const EXIT_DAEMON = 6;
export const EXIT_SPLIT_BRAIN = 7;

/** This repository's root, so the payload can name the wrapper by path. */
export const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

/**
 * Quote a string for the shell.
 *
 * The payload is a shell command, and the control's command is a shell
 * command inside it. Single quotes are the only quoting that needs no
 * escaping of its contents, so the only thing to escape is the single quote
 * itself.
 */
export function shellQuote(value) {
	return `'${String(value).replace(/'/g, `'\\''`)}'`;
}

/**
 * The governance controls, each already runnable via `package.json` or an
 * existing test file. Minutes are staggered across the hour on purpose.
 *
 * The seventh control is the one that makes the other six mean something. A
 * control's verdict is only worth reading if it says which commit it judged,
 * and `control-evidence.mjs` is what records that. It runs at :02, before the
 * others, so it judges the verdicts of the hour that just finished rather than
 * the ones that have not happened yet.
 *
 * It excludes itself: on a machine where these were registered a minute ago no
 * control has evidence yet, so a self-inclusive check could never pass.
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
	{
		id: "control-evidence-freshness",
		name: "control: evidence freshness",
		command: "node scripts/control-evidence.mjs --check --except control-evidence-freshness",
		expression: "2 * * * *",
	},
	{
		id: "control-ci-capabilities",
		name: "control: ci capabilities",
		command: "node scripts/check-ci-capabilities.mjs",
		expression: "8 * * * *",
	},
	{
		id: "control-runner-boundary",
		name: "control: runner boundary",
		command: "node scripts/check-runner-boundary.mjs",
		expression: "18 * * * *",
	},
	{
		// The clone must be able to push to exactly one declared target, and
		// to no other: the seat's lineage is reachable under six different
		// heads, and until the topology was declared a push to the wrong
		// remote - including the mirror of a public repository - was
		// accepted. The check reads the remotes git reports and the
		// declaration in config/git-topology.json; it never writes.
		id: "control-git-topology",
		name: "control: git topology",
		command: "node scripts/check-git-topology.mjs",
		expression: "12 * * * *",
	},
	{
		// The refinement history of the 8GM harness: every refinement the
		// harness has made of itself, with the trigger that proposed it and
		// the outcome it produced. It reads only the tree, so it runs inside
		// the sandbox like the rest.
		id: "control-refine-harness",
		name: "control: refinement history",
		command: "bun run check:refine-harness",
		expression: "48 * * * *",
	},
	{
		// The 8GM findings, held to their schema. A finding with no
		// citation is a hunch, and the harness's own rules say so; this is
		// the check that makes it true rather than promised.
		id: "control-8gm-findings",
		name: "control: 8gm findings",
		command: "bun run check:8gm-findings",
		expression: "52 * * * *",
	},
	{
		// The harness must not be empty. An emptied agent is a silently
		// broken agent: the packager copies it, the conformance check passes
		// it, and the harness runs it. Nothing looked at the file on disk
		// until it happened twice.
		id: "control-8gm-harness",
		name: "control: 8gm harness",
		command: "bun run check:8gm-harness",
		expression: "56 * * * *",
	},
	// NOT HERE: `scripts/restore-local-services.sh --check`.
	//
	// It is the only check that compares a runner on the machine with the
	// config the repository names, and the only one that reads the mode of the
	// registration secret. It was a report that could not fail - it printed
	// "DIFFERS from the repo" and exited 0 whatever it found - and it was
	// run by hand, so nothing ran it.
	//
	// It cannot be registered here. Every control runs inside the sandbox in
	// run-control.sh, and that sandbox exists to keep the registration secret
	// unreadable: it binds the repository tree and nothing else. The audit
	// registered as a control ran there, could not see a runner directory, and
	// reported five findings that were all true about the sandbox and false
	// about the machine. A permanently red control is worse than no control,
	// because it teaches everyone to read red as normal.
	//
	// The fix is a host-side lane for checks that must see the host - the
	// daemon runs on the host and is trusted, and it already records
	// lastExitCode for every job it runs. Until that lane exists, the
	// boundary between the repository and the machine is audited by hand.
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

/**
 * Every `cron.json` under a home root this machine could plausibly use.
 *
 * `dataDir()` mirrors the daemon and resolves exactly one path, which is right
 * for the daemon and blind to the fact that this box has two homes: a WSL daemon
 * reads `/home/<user>/.8gent`, a daemon started from Windows reads
 * `C:\Users\<user>\.8gent`, and those are different files on different
 * filesystems. Reaching the wrong one registers six jobs that never run, and the
 * script still reports success - the failure mode here is silence.
 */
export function homeRoots() {
	const found = [];
	for (const base of ["/home", "/mnt/c/Users"]) {
		if (!existsSync(base)) continue;
		let entries;
		try {
			entries = readdirSync(base);
		} catch {
			continue;
		}
		for (const entry of entries) {
			const candidate = join(base, entry, ".8gent", "cron.json");
			if (existsSync(candidate)) found.push(candidate);
		}
	}
	return found;
}

/**
 * Does a *different* data dir already hold the controls this run would register?
 *
 * Reported only when the target holds none of them. If both hold them there is
 * nothing to say, and if only the target does then the daemon is already reading
 * the right file. A sibling that fails to parse is skipped rather than fatal: the
 * point is to avoid a silent no-op, not to police the other file.
 */
export function shadowingControls(file, controls, candidates) {
	const names = new Set(controls.map((control) => control.name));
	if (readExisting(file).some((job) => names.has(job.name))) return [];
	const shadows = [];
	for (const candidate of candidates) {
		if (resolve(candidate) === resolve(file)) continue;
		let jobs;
		try {
			jobs = readExisting(candidate);
		} catch {
			continue;
		}
		const held = jobs.filter((job) => names.has(job.name)).length;
		if (held > 0) shadows.push({ path: candidate, controlJobs: held });
	}
	return shadows;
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
 * The host-side lane.
 *
 * Every entry in `CONTROLS` runs through `run-control.sh`, which unshares the
 * network and binds only the tree. That is right for a check that reads the
 * repository, and wrong for one that must read the machine: the audit needs
 * the runner directories, the process table, the tmux sessions and the
 * forge - and inside the sandbox it would report five findings that are all
 * true about the sandbox and false about the host. A permanently red control
 * is worse than no control.
 *
 * So these run as the daemon's own shell jobs, unsandboxed and with the
 * network, and they are named `host:` rather than `control:` so that the two
 * lanes are distinguishable in the job list, in `lastExitCode`, and in any
 * reading of the record.
 *
 * They are the checks the estate could not previously run at all: the audit
 * that compares the machine with the repo, and the milestone check that
 * compares the record with the trackers. Both were run by hand, which meant
 * they were run when somebody remembered.
 */
export const HOST_CHECKS = [
	{
		id: "host-restore-local-services",
		name: "host: machine matches the repo",
		command: `bash ${join(REPO_ROOT, "scripts", "restore-local-services.sh")} --check`,
		expression: "7 * * * *",
		// The audit reads three forges over the network and walks the whole
		// tree; the controls' 300s bound is not enough on a slow hour.
		timeoutSeconds: 900,
	},
	{
		// The reader: a control that is red and stays red has to be visible.
		// #60 says a control cannot report the failure of its own scheduler;
		// this one reads the verdicts the scheduler recorded, and fails when
		// one has been red for longer than a period.
		id: "host-check-control-verdicts",
		name: "host: no control red for longer than a period",
		command: `bun ${join(REPO_ROOT, "scripts", "check-control-verdicts.mjs")}`,
		expression: "33 * * * *",
		timeoutSeconds: 300,
	},
	{
		// M2's done-when is a number: tokens saved per session. This is the
		// rig that produces it, and it runs hourly so the number is a
		// reading rather than a promise. With no local model it reports
		// "not measured" and exits 2 - which is not a failure of the code
		// and not a saving of zero.
		id: "host-measure-decide-savings",
		name: "host: tokens saved per session",
		command: `bun ${join(REPO_ROOT, "scripts", "measure-decide-savings.mjs")}`,
		expression: "37 * * * *",
		timeoutSeconds: 300,
	},
	{
		id: "host-check-milestones",
		name: "host: milestones match the record",
		command: `bun ${join(REPO_ROOT, "scripts", "check-milestones.mjs")}`,
		expression: "27 * * * *",
		timeoutSeconds: 300,
	},
];

/**
 * How many jobs this registry owns: the sandboxed controls plus the
 * host-side checks. One number, so a caller counting jobs does not have to
 * know about the two lanes.
 */
export const REGISTERED_JOBS = CONTROLS.length + HOST_CHECKS.length;

/** One `CronJob` record for a host-side check, in the daemon's field order. */
export function toHostJob(check) {
	return {
		id: check.id,
		name: check.name,
		expression: check.expression,
		type: "shell",
		payload: check.command,
		enabled: true,
		lastRun: null,
		nextRun: null,
		lastExitCode: null,
		lastFailure: null,
		timeoutSeconds: check.timeoutSeconds ?? 300,
		recurring: true,
	};
}

/**
 * Attach an effect sentinel to each of our jobs.
 *
 * `CronJob` has no output field, so `check-loop-liveness.mjs` cannot answer
 * "did this job do anything" from the record alone. A job declares `sentinel`
 * — a path to an artifact — and the shell payload writes it only after the
 * command exits clean, so the marker means exactly what Hadoop's `_SUCCESS`
 * means: this finished, and it finished without an error.
 *
 * The marker used to be an empty file made by `touch`. An empty file says that
 * a control passed, and nothing about which code it judged: the same empty
 * file is the evidence for every commit the control has ever seen. So the
 * payload now asks `control-evidence.mjs` to record the verdict, and that
 * writes a JSON artefact naming the commit, the ref and the time. The legacy
 * `touch` file is removed by the same pass, so there is exactly one artefact
 * per control and no stale empty file left to be mistaken for evidence.
 *
 * The payload runs the control through `scripts/run-control.sh`, which puts it
 * inside an unprivileged sandbox. The controls run as the daemon's user, and
 * that user holds the daemon's token, the provider credentials and the
 * Forgejo runners' registration secrets. The sandbox gives the control the
 * toolchain, the tree and its own evidence directory - and none of that.
 *
 * The recorder runs whether the control passed or failed, and the job's exit
 * code is still the control's own. That keeps two questions apart: the
 * artefact says the control ran, the exit code says whether it worked. A
 * control that failed still produced a fact, and that fact is worth keeping -
 * if it left nothing behind, the freshness check would report it as missing
 * and one red control would become two.
 *
 * Applied as a post-pass so `toJob` stays pure. `control.command` is untouched,
 * which keeps the pinned command strings in the test equal to the ones the
 * product ships; only `payload` grows the wrapper.
 */
function withSentinels(jobs, dir) {
	const ours = new Map(CONTROLS.map((control) => [control.id, control]));
	return jobs.map((job) => {
		const control = job && typeof job === "object" ? ours.get(job.id) : undefined;
		if (!control) return job;
		const sentinel = join(dir, "controls", `${job.id}.evidence.json`);
		return {
			...job,
			payload: `bash ${join(REPO_ROOT, "scripts", "run-control.sh")} ${control.id} ${shellQuote(control.command)}`,
			sentinel,
		};
	});
}

/**
 * Fold the controls into the existing job list.
 *
 * `entries` are either control definitions or already-built jobs. A built job
 * carries an `id` and a `payload`; a definition carries `id` and `command`.
 * The two lanes hand this different things - the controls a definition, the
 * host checks a built job - and passing the wrong one used to turn the payload
 * into `undefined` in silence, which is how a job runs nothing at all and
 * still looks registered.
 *
 * Existing order is kept, missing jobs are appended, and any job whose id is
 * not ours is passed through untouched. Only the definition is ours to
 * rewrite; `lastRun`/`nextRun` belong to the daemon and survive.
 */
export function mergeJobs(existing, entries, dir) {
	const desired = withSentinels(
		entries.map((entry) =>
			entry && typeof entry.payload === "string" && typeof entry.command !== "string"
				? entry
				: toJob(entry),
		),
		dir,
	);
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
			const payload = typeof job?.payload === "string" ? job.payload : "(none)";
			console.log(`${prefix}would write ${job?.id}  ${job?.expression}  ${payload}`);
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
	siblings = null,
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

	// This box has two homes. Registering into the one the daemon does not read
	// reports six jobs registered and runs none of them, so refuse unless told.
	// An explicit `EIGHT_DATA_DIR` is a deliberate choice, so the guard covers only
	// paths that were resolved implicitly - which is where a wrong home comes from.
	const candidates = siblings ?? (process.env.EIGHT_DATA_DIR ? [] : homeRoots());
	let shadows = [];
	try {
		shadows = shadowingControls(file, controls, candidates);
	} catch {
		// An unreadable target is reported below as EXIT_MALFORMED; do not pre-empt it.
		shadows = [];
	}
	if (shadows.length > 0) {
		for (const shadow of shadows) {
			console.error(
				`[cron-register] ${shadow.path} already holds ${shadow.controlJobs} of these controls`,
			);
		}
		console.error(`[cron-register] but this run would write ${file}`);
		console.error("[cron-register] a daemon reading the other file would never see these jobs");
		console.error(
			"[cron-register] point EIGHT_DATA_DIR at it, or pass --force to write here anyway",
		);
		if (!dryRun && !force) return EXIT_SPLIT_BRAIN;
	}

	let existing;
	try {
		existing = readExisting(file);
	} catch (err) {
		console.error(`[cron-register] ${file} is not valid JSON: ${err.message}`);
		console.error("[cron-register] refusing to overwrite it; move it aside or fix it by hand");
		return EXIT_MALFORMED;
	}

	const merged = mergeJobs(existing, controls, dirname(file));
	// The host-side lane is appended after the controls and is deliberately
	// NOT wrapped by `withSentinels`: that wrapper puts the command inside
	// `run-control.sh`, whose sandbox is what these checks cannot run under.
	const withHost = mergeJobs(merged.jobs, HOST_CHECKS.map(toHostJob), dirname(file));
	const jobs = withSentinels(withHost.jobs, dirname(file));
	// One job list, so the counts add up: the first pass reports the controls,
	// and the second reports only the host checks it appended. Anything else
	// reports "2 added" for a run that added fourteen.
	const summary = {
		added: merged.summary.added + withHost.summary.added,
		updated: merged.summary.updated + withHost.summary.updated,
		unchanged: merged.summary.unchanged + withHost.summary.unchanged,
		// `untouched` is the property of the file, not of a lane: the second
		// pass sees the controls as foreign, so its count is an artefact.
		untouched: merged.summary.untouched,
	};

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
