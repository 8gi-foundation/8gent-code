#!/usr/bin/env bun
/**
 * A control that is red and stays red must be visible to somebody.
 *
 * The estate writes every control's verdict to two places: the evidence file
 * under `~/.8gent/controls/`, and the bus. Neither had a reader. Seven
 * controls were red for a day - every control that runs inside the sandbox -
 * and the only record was a log line nobody opened.
 *
 * So this is the reader. It reads the job file and the evidence, and it fails
 * when a job is red **and has been red for longer than one period**.
 *
 * ## Why the age of the evidence is the signal
 *
 * The daemon rewrites a control's evidence file on every run, whether the
 * control passed or failed. So the time on the evidence file is the time of
 * the last run. An evidence file that says `fail` and is two hours old is a
 * control that has been failing since before the last period - and nothing
 * about that is a transient.
 *
 * One period of grace, because a control that fails once is a fact and a
 * control that fails every period is a decision someone has to make.
 *
 * ## What it deliberately does not do
 *
 * It does not judge the controls, and it does not read their output. It reads
 * their verdict. A control that is wrong is a different finding - this one is
 * about a control being *right and unheard*.
 */
import { existsSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export const EXIT_OK = 0;
export const EXIT_RED = 1;
export const EXIT_UNREADABLE = 2;

/** How long a control may stay red before it is a finding. One period. */
export const DEFAULT_GRACE_MINUTES = 70;

/**
 * The jobs the daemon runs, and the verdicts it recorded.
 *
 * `cron.json` says what runs and what the last run returned; the evidence
 * file says when that run happened, and says it again on disk.
 */
export function readVerdicts(dataDir = join(homedir(), ".8gent")) {
	const cronFile = join(dataDir, "cron.json");
	if (!existsSync(cronFile)) return null;
	let jobs;
	try {
		jobs = JSON.parse(readFileSync(cronFile, "utf8"));
	} catch {
		return null;
	}
	if (!Array.isArray(jobs)) return null;

	const controlsDir = join(dataDir, "controls");
	const verdicts = [];
	for (const job of jobs) {
		if (!job || typeof job.id !== "string") continue;
		if (job.enabled === false) continue;
		// The daily summary is an agent prompt, not a control: it has no exit
		// code and no evidence, and there is nothing for it to be red about.
		if (job.type !== "shell") continue;
		const evidence = join(controlsDir, `${job.id}.evidence.json`);
		let ageMinutes = null;
		let verdict = null;
		if (existsSync(evidence)) {
			try {
				ageMinutes = (Date.now() - statSync(evidence).mtimeMs) / 60000;
				const parsed = JSON.parse(readFileSync(evidence, "utf8"));
				verdict = parsed.verdict ?? null;
			} catch {
				ageMinutes = null;
			}
		}
		// A job that is not a sandboxed control leaves no evidence file - the
		// host lane does not run through `run-control.sh` - and then the age
		// comes from the job file's own last run. Without that, a host job
		// that has been red for a week reads as "unknown age" and never
		// counts as stale.
		if (ageMinutes === null && job.lastRun) {
			const when = Date.parse(job.lastRun);
			if (Number.isFinite(when)) ageMinutes = (Date.now() - when) / 60000;
		}
		verdicts.push({
			id: job.id,
			name: job.name ?? job.id,
			exitCode: job.lastExitCode ?? null,
			lastRun: job.lastRun ?? null,
			verdict,
			ageMinutes,
		});
	}
	return verdicts;
}

/**
 * The controls that are red and have been red for longer than the grace.
 *
 * A control that has never run is not red; the freshness check's job is to
 * notice that, and a duplicate here would report a machine that had just
 * started as broken.
 */
export function staleRed(verdicts, graceMinutes = DEFAULT_GRACE_MINUTES, now = Date.now()) {
	const stale = [];
	for (const v of verdicts) {
		if (v.exitCode === null || v.exitCode === 0) continue;
		if (v.ageMinutes === null) continue;
		if (v.ageMinutes <= graceMinutes) continue;
		stale.push(v);
	}
	return stale;
}

/** The controls that have never run at all. */
export function neverRan(verdicts) {
	return verdicts.filter((v) => v.exitCode === null && v.lastRun === null);
}

async function main() {
	const dataDir = process.argv.includes("--data-dir")
		? process.argv[process.argv.indexOf("--data-dir") + 1]
		: join(homedir(), ".8gent");
	const grace = process.argv.includes("--grace")
		? Number(process.argv[process.argv.indexOf("--grace") + 1])
		: DEFAULT_GRACE_MINUTES;

	const verdicts = readVerdicts(dataDir);
	if (verdicts === null) {
		console.error(`[control-verdicts] the job file at ${dataDir}/cron.json could not be read`);
		return EXIT_UNREADABLE;
	}

	const stale = staleRed(verdicts, grace);
	const red = verdicts.filter((v) => v.exitCode !== null && v.exitCode !== 0);
	for (const v of red) {
		const age = v.ageMinutes === null ? "unknown age" : `${Math.round(v.ageMinutes)} minutes`;
		console.log(
			`[control-verdicts] ${v.id}: exit ${v.exitCode}, last run ${age} ago${
				stale.includes(v) ? " - RED FOR LONGER THAN ONE PERIOD" : ""
			}`,
		);
	}
	if (stale.length) {
		console.error(
			`[control-verdicts] ${stale.length} control(s) have been red for more than ${grace} minutes: ` +
				stale.map((v) => v.id).join(", "),
		);
		return EXIT_RED;
	}
	console.log(
		`[control-verdicts] ${verdicts.length} control(s), ${red.length} red, none for longer than ${grace} minutes`,
	);
	return EXIT_OK;
}

if (process.argv[1] && process.argv[1].endsWith("check-control-verdicts.mjs")) {
	process.exit(await main());
}
