#!/usr/bin/env node
/**
 * Every workflow job must be runnable by a runner this factory actually has.
 *
 * Why this exists
 * ---------------
 * The forge's runner is a container executor. That is deliberate: the host
 * executor reads `runner/.runner` and `ADMIN-CREDENTIALS.txt`, so the container
 * is the boundary that keeps a job away from the daemon token, the provider
 * keys and the runner's own secret.
 *
 * The boundary has a consequence that the workflows did not account for. A job
 * that runs `docker build` or `docker run` needs a Docker daemon INSIDE the
 * job. The container executor does not provide one - there is no socket mounted
 * and no daemon to talk to - so those jobs fail with the forge's own message:
 *
 *     ::error::Docker daemon is not reachable on the hosted runner.
 *
 * And a job that asks for `macos-latest`, `windows-latest` or
 * `ubuntu-24.04-arm` waits forever, because no runner on this forge
 * advertises those labels. It never runs and never fails; it just sits in the
 * queue, so a run that is "waiting" may be waiting for a runner that will
 * never exist.
 *
 * Both are facts about the runner, not about the code in the job, and both are
 * visible in the repository now: the runner configs live in `ci/runner/configs`
 * and the workflows live in `.github/workflows`. So the mismatch can be
 * MEASURED rather than described.
 *
 * WHAT THIS CHECKS
 * ----------------
 * For every job in every workflow:
 *
 *   1. does it ask for a label that one of our runner configs advertises?
 *   2. does it need a Docker daemon inside the job?
 *   3. is it gated to GitHub with `if: github.server_url == ...`?
 *
 * A job that is gated to GitHub is not a gap: on GitHub it runs on a hosted
 * runner that has a daemon, and on this forge it is explicitly skipped rather
 * than failing. A gated job is the FIX, and this check is what tells you which
 * jobs still need it.
 *
 * A job whose `runs-on` is a matrix expression this file cannot resolve is
 * reported as UNMEASURED, never as a pass and never as a gap. A missing
 * measurement is not a healthy one.
 *
 * Exit codes
 * ----------
 *   0  every job can be run here, or is explicitly gated to GitHub
 *   2  at least one job cannot be run here and is not gated
 *   3  a workflow file could not be read, or a runner config could not be read
 *   4  the runner configs could not be found at all - the measurement would be
 *      empty, and an empty measurement is never a pass
 *
 * Usage
 * -----
 *   node scripts/check-ci-capabilities.mjs [--json]
 */

import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const EXIT_OK = 0;
export const EXIT_FAILED = 2;
export const EXIT_MALFORMED = 3;
export const EXIT_NO_CONFIG = 4;

/** Repo root, from this file's own location. */
export const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

/** Where the runner configs live - the labels this factory's forge advertises. */
export const RUNNER_CONFIG_DIR = join(REPO_ROOT, "ci", "runner", "configs");
/** Where the workflows live. */
export const WORKFLOW_DIR = join(REPO_ROOT, ".github", "workflows");

/**
 * The label names a runner config advertises.
 *
 * The label line looks like `ubuntu-latest:docker://<image>`. The name is
 * what a workflow asks for; the image is what the job gets. Only the name
 * matters here.
 *
 * A label that names an executor other than the container one is reported, so
 * a host executor cannot be introduced quietly.
 */
export function parseRunnerLabels(text) {
	const labels = [];
	for (const line of text.split("\n")) {
		const match = /^\s*-\s*([A-Za-z0-9_.-]+):\s*(.+?)\s*$/.exec(line);
		if (!match) continue;
		const [, name, target] = match;
		const executor = target.split(":")[0];
		labels.push({ name, executor, target });
	}
	return labels;
}

/** Read every runner config's labels. */
export function readRunnerLabels(dir = RUNNER_CONFIG_DIR) {
	if (!existsSync(dir)) return null;
	const labels = [];
	for (const file of readdirSync(dir).filter((name) => name.endsWith(".yml")).sort()) {
		for (const label of parseRunnerLabels(readFileSync(join(dir, file), "utf8"))) {
			labels.push({ ...label, source: file });
		}
	}
	return labels;
}

/**
 * Split a workflow into its jobs.
 *
 * The YAML here is plain: `jobs:` at the top level, then each job at two
 * spaces of indent, then its steps. This is not a general YAML parser and does
 * not pretend to be - it reads the shape these files actually have, and a file
 * it cannot read is an error rather than an empty result.
 *
 * Each job keeps its own raw text, because the things this file needs to know
 * are not always on one line: a step's body can be a `run: |` block whose
 * `docker` command sits on a continuation line.
 */
export function parseWorkflowJobs(text) {
	const lines = text.split("\n");
	const jobsStart = lines.findIndex((line) => /^jobs:\s*$/.test(line));
	if (jobsStart < 0) throw new SyntaxError("no jobs: section");
	const jobs = [];
	let current = null;
	for (let i = jobsStart + 1; i < lines.length; i += 1) {
		const line = lines[i];
		const header = /^ {2}([A-Za-z0-9_-]+):\s*$/.exec(line);
		if (header) {
			current = {
				name: header[1],
				runsOn: null,
				gated: false,
				uses: null,
				body: [],
			};
			jobs.push(current);
			continue;
		}
		if (!current) continue;
		current.body.push(line);
		const runsOn = /^\s+runs-on:\s*(.+?)\s*$/.exec(line);
		if (runsOn) {
			current.runsOn = runsOn[1];
			continue;
		}
		const uses = /^\s+uses:\s*(.+?)\s*$/.exec(line);
		if (uses) {
			current.uses = uses[1];
			continue;
		}
		const gate = /^\s+if:\s*(.+?)\s*$/.exec(line);
		if (!gate) continue;
		if (/github\.server_url/.test(gate[1])) {
			current.gated = true;
			continue;
		}
		// A folded condition (`if: >-`) keeps its expression on the following,
		// more-indented lines, so the gate can be there rather than on the
		// `if:` line itself.
		if (/^[>|]/.test(gate[1].trim())) {
			for (let k = i + 1; k < lines.length && /^\s{6,}\S/.test(lines[k]); k += 1) {
				if (/github\.server_url/.test(lines[k])) {
					current.gated = true;
					break;
				}
			}
		}
	}
	for (const job of jobs) {
		job.text = job.body.join("\n");
		job.needsDocker = jobUsesDocker(job.text);
	}
	return jobs;
}

/**
 * Does this job run the docker CLI?
 *
 * The whole job body is scanned, not just the lines that start with `run:`,
 * because a step body is often a `run: |` block and the command is on the
 * line after it. Comment lines are skipped: a workflow header that describes
 * the docker commands it used to run is not a job that runs them.
 */
export function jobUsesDocker(jobText) {
	for (const line of jobText.split("\n")) {
		if (/^\s*#/.test(line)) continue;
		if (/\bdocker\s+(build|run|info|ps|exec|compose|pull|create)\b/.test(line)) return true;
	}
	return false;
}

/**
 * The platform values a matrix job asks for, when they are written out.
 *
 * `runs-on: ${{ matrix.os }}` names no platform by itself, and the key is not
 * always `os` - one job asks for `matrix.runner`. So the key is read from the
 * expression, and then the matrix can list its values three ways, all of which
 * appear in these workflows:
 *
 *     os: [ubuntu-latest, windows-latest]
 *     os:
 *       - ubuntu-latest
 *     include:
 *       - os: ubuntu-latest
 *
 * When the matrix does not name them, the job is unmeasured.
 */
export function parseMatrixValues(text, key = "os") {
	const inline = new RegExp(`^\\s+${key}:\\s*\\[([^\\]]*)\\]\\s*$`, "m").exec(text);
	if (inline) {
		return inline[1]
			.split(",")
			.map((part) => part.trim().replace(/^["']|["']$/g, ""))
			.filter(Boolean);
	}
	const values = [];
	for (const line of text.split("\n")) {
		if (/^\s*#/.test(line)) continue;
		const listItem = new RegExp(`^\\s*-\\s*${key}:\\s*(.+?)\\s*$`).exec(line);
		if (listItem) values.push(listItem[1].replace(/^["']|["']$/g, ""));
	}
	// A plain list under the key - the value is on the following lines.
	const plainBlock = new RegExp(`^\\s+${key}:\\s*\\n((?:\\s+-\\s*[^\\s:]+.*\\n?)+)`, "m").exec(text);
	if (plainBlock && values.length === 0) {
		for (const line of plainBlock[1].split("\n")) {
			const item = /^\s+-\s*([^\s#]+)\s*$/.exec(line);
			if (item) values.push(item[1].replace(/^["']|["']$/g, ""));
		}
	}
	if (values.length > 0) return [...new Set(values)];

	// An `include:` list, where the key can sit on its own line under the
	// item: `- target: linux-x64` then `runner: ubuntu-latest`. Reading the
	// key per item is what makes that shape work.
	const include = /^\s+include:\s*$/m.exec(text);
	if (!include) return [];
	const rest = text.slice(include.index + include[0].length);
	const item = /^\s*-\s+/;
	let current = null;
	const items = [];
	for (const line of rest.split("\n")) {
		if (/^\s*#/.test(line)) continue;
		if (item.test(line)) {
			current = [line];
			items.push(current);
			continue;
		}
		if (current && /^\s+\S/.test(line)) current.push(line);
		else if (/^\s{0,4}\S/.test(line)) current = null;
	}
	for (const lines of items) {
		for (const line of lines) {
			const match = new RegExp(`^\\s*(?:-\\s*)?${key}:\\s*[\"']?([^\"'\\s]+)`).exec(line);
			if (match) {
				values.push(match[1]);
				break;
			}
		}
	}
	return [...new Set(values)];
}

/** The matrix key a `runs-on` expression asks for, e.g. `os` or `runner`. */
export function matrixKey(runsOn) {
	const match = /\$\{\{\s*matrix\.([A-Za-z0-9_-]+)\s*\}\}/.exec(runsOn ?? "");
	return match ? match[1] : null;
}

/** Backwards-compatible alias: the values of an `os` matrix. */
export function parseMatrixOs(text) {
	return parseMatrixValues(text, "os");
}

/**
 * What a job asks for, once the matrix is resolved.
 *
 * A `runs-on` that is still an expression after the matrix is applied is
 * unmeasured: this file does not guess.
 *
 * A job with no `runs-on` at all is unmeasured too. That is usually a
 * reusable-workflow call, which has no runner of its own and is not a gap.
 */
export function requestedLabels(job, workflowText) {
	const value = job.runsOn ?? "";
	if (value.trim() === "") return { labels: [], measured: false };
	const key = matrixKey(value);
	if (!key) return { labels: [value], measured: true };
	const wanted = parseMatrixValues(workflowText, key);
	if (wanted.length === 0) return { labels: [], measured: false };
	return { labels: wanted, measured: true };
}

/**
 * Judge every job against the labels the runners advertise.
 *
 * The findings are the gaps: a job that asks for a label nobody advertises,
 * and a job that needs a daemon inside a container that has none.
 */
export function checkCapabilities(jobs, labels, workflowText = "") {
	const advertised = new Set(labels.map((label) => label.name));
	const hosts = labels.filter((label) => label.executor !== "docker");
	const findings = [];
	for (const job of jobs) {
		if (job.gated) continue;
		const { labels: wanted, measured } = requestedLabels(job, workflowText);
		if (!measured) {
			// A reusable-workflow call runs somewhere else by design; saying
			// "unmeasured" about it would be noise.
			if (job.uses) continue;
			findings.push({
				job: job.name,
				kind: "unmeasured",
				detail: "runs-on is a matrix this file cannot resolve",
			});
			continue;
		}
		for (const label of wanted) {
			if (!advertised.has(label)) {
				findings.push({
					job: job.name,
					kind: "no-runner",
					detail: `no runner on this forge advertises "${label}"`,
				});
			}
		}
		if (job.needsDocker) {
			findings.push({
				job: job.name,
				kind: "no-daemon",
				detail: "runs docker inside the job; the container executor has no daemon there",
			});
		}
	}
	for (const host of hosts) {
		findings.push({
			job: host.source,
			kind: "host-executor",
			detail: `"${host.name}" uses the ${host.executor} executor, not the container one`,
		});
	}
	return findings;
}

/** Read every workflow's jobs. */
export function readWorkflowJobs(dir = WORKFLOW_DIR) {
	if (!existsSync(dir)) return null;
	const out = [];
	for (const file of readdirSync(dir).filter((name) => name.endsWith(".yml")).sort()) {
		const text = readFileSync(join(dir, file), "utf8");
		for (const job of parseWorkflowJobs(text)) out.push({ ...job, file, text });
	}
	return out;
}

/** Run the check. Returns the exit code; never calls `process.exit`. */
export function main(argv = process.argv.slice(2)) {
	const json = argv.includes("--json");
	const labels = readRunnerLabels();
	if (!labels || labels.length === 0) {
		console.error("[ci-capabilities] no runner configs found - nothing was measured");
		return EXIT_NO_CONFIG;
	}
	let workflows;
	try {
		workflows = readWorkflowJobs();
	} catch (err) {
		console.error(`[ci-capabilities] cannot read the workflows: ${err.message}`);
		return EXIT_MALFORMED;
	}
	if (!workflows) {
		console.error("[ci-capabilities] no workflows found");
		return EXIT_MALFORMED;
	}

	const advertised = [...new Set(labels.map((label) => label.name))].sort();
	const findings = [];
	for (const workflow of workflows) {
		for (const finding of checkCapabilities([workflow], labels, workflow.text)) {
			findings.push({ ...finding, workflow: workflow.file });
		}
	}

	if (json) {
		process.stdout.write(`${JSON.stringify({ advertised, findings }, null, 2)}\n`);
	} else {
		console.log(`[ci-capabilities] runners advertise: ${advertised.join(", ")}`);
		if (findings.length === 0) {
			console.log("[ci-capabilities] every job can be run here, or is gated to GitHub");
		}
		for (const finding of findings) {
			console.log(
				`[ci-capabilities] ${finding.workflow} :: ${finding.job}: ${finding.detail}`,
			);
		}
	}
	return findings.length > 0 ? EXIT_FAILED : EXIT_OK;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
	process.exit(main());
}
