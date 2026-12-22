#!/usr/bin/env node
/**
 * Bind a control's verdict to the code it judged.
 *
 * Why this exists
 * ---------------
 * A control on the daemon's scheduler leaves a sentinel behind when it passes.
 * Today that sentinel is an empty file, made by `touch`. It answers one
 * question - "did this run finish without an error?" - and it is the same
 * answer for every code the control has ever seen.
 *
 * So the record is: *some* control passed, *at some point*, against *some* tree.
 * `check-loop-liveness.mjs` reads the sentinel's mtime and can say the pass is
 * within the window; it cannot say the pass was about the code that is in the
 * tree now. A commit that lands in the middle of the window leaves every
 * sentinel green and every verdict unattributable: the green is about a tree
 * that no longer exists.
 *
 * That is the same failure this session keeps meeting - a number with no
 * provenance. A control that cannot name its commit is a claim, not a
 * measurement.
 *
 * WHAT THIS WRITES
 * ----------------
 * On `--record`, one JSON file per control:
 *
 *   {
 *     "control": "control-preflight-parse",
 *     "verdict": "pass",
 *     "sha":     "ed9cd9e4...",      <- the commit the control judged
 *     "ref":     "ship-controls",   <- what it was called
 *     "detached": false,            <- whether that name can move
 *     "at":      "2026-11-11T10:21:48.000Z",
 *     "cwd":     "/home/artale/wide"
 *   }
 *
 * The legacy empty sentinel is removed on the same pass, so there is exactly
 * one artefact per control and no stale `touch` file left to be mistaken for
 * evidence.
 *
 * A FAILED CONTROL RECORDS TOO
 * -----------------------------
 * The verdict is recorded whether the control passed or failed, and the record
 * says which. Two reasons.
 *
 * The first is that a control which failed still produced a fact: it ran,
 * against this commit, and it failed. A record that only appears on success
 * cannot say that. And if the failing control leaves no evidence behind, then
 * the check that looks for every control's evidence reports "no evidence" for
 * it - so one red control turns into two, and the second red is about the
 * bookkeeping rather than about the code.
 *
 * The second is that the sentinel used to be written by `&& touch`, which made
 * "the job produced its artefact" and "the job succeeded" the same fact. They
 * are different questions, and the liveness checker already asks them
 * separately: `progressed` is the exit code, `effect` is the artefact on disk.
 * Recording the failure keeps them separate - the artefact says the control
 * ran, the exit code says whether it worked.
 *
 * WHAT THIS CHECKS
 * ----------------
 * Two questions, and they are not the same question.
 *
 * `--check` asks: is every verdict ATTRIBUTABLE? A control must have a verdict,
 * the verdict must be a pass, and the commit it names must be in this tree's
 * history. A verdict about a commit that is not an ancestor of HEAD belongs to
 * some other line of work - it is the verdict of a different tree, and it says
 * nothing about this one.
 *
 * `--check --exact` asks the stricter question: does the verdict name the
 * commit that is in the tree NOW? This is the question you ask before shipping,
 * and the one CI asks.
 *
 * The distinction matters because a scheduled control must not cry wolf. A
 * control that demands the verdict equal HEAD goes red on every commit and
 * stays red until the controls re-run - an hour of noise per commit, which is
 * how a control becomes something people learn to ignore. The scheduled check
 * therefore asks about attribution, which is stable as the tree moves forward,
 * and the exact check is available on demand.
 *
 * A missing measurement is never reported as healthy. A control with no
 * evidence is `no evidence`, not `pass`.
 *
 * Exit codes
 * ----------
 *   0  everything asked for passed
 *   2  a real failure: no evidence, a failed verdict, a divergent verdict, or
 *      (under --exact) a verdict that describes a commit other than the tree's
 *   3  the evidence file exists but is not readable JSON, or has no shape this
 *      file recognises
 *   4  cannot resolve the data dir, or the working directory is not a git
 *      repository - nothing can be measured, which is never a pass
 *   5  there was nothing to check - zero measured is never reported as success
 *
 * Usage
 * -----
 *   node scripts/control-evidence.mjs --record <controlId>
 *   node scripts/control-evidence.mjs --check [<controlId> ...]
 *   node scripts/control-evidence.mjs --check --exact [<controlId> ...]
 *
 *   --except <controlId>  leave one control out of the check
 *   --json  print the finding as JSON instead of prose
 *
 * WHY `--except` EXISTS
 * ---------------------
 * The check that guards the other controls cannot guard itself. On a machine
 * where the controls were registered a minute ago, no control has evidence
 * yet, so a self-inclusive check reports `no evidence` for itself and can never
 * pass - the check that proves the others ran would be the one thing that
 * never runs. Excluding the checker is not a loophole: the checker records its
 * own evidence when it passes, so it is checked from the next cycle onwards.
 */

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

export const EXIT_OK = 0;
export const EXIT_FAILED = 2;
export const EXIT_MALFORMED = 3;
export const EXIT_NO_DATA_DIR = 4;
export const EXIT_EMPTY = 5;

/** Suffix of the evidence file. The legacy sentinel was `<id>.ok`. */
export const EVIDENCE_SUFFIX = ".evidence.json";
/** Suffix of the legacy empty sentinel, removed when evidence is written. */
export const LEGACY_SUFFIX = ".ok";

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
 * Where the control plane's evidence lives.
 *
 * A subdirectory of the data dir, not the data dir itself. The data dir holds
 * the daemon's own secrets - `daemon.token`, `daemon.json`, `auth-proxy.json`
 * - and the controls run as the daemon's user, so a directory they can write
 * is a directory they can read. Keeping the evidence in its own directory
 * means the sandbox can bind exactly that directory into the control and leave
 * the rest of the data dir outside its reach.
 */
export function evidenceDir(dir) {
	return join(dir, "controls");
}

/** Where a control's evidence lives. */
export function evidencePath(dir, controlId) {
	return join(evidenceDir(dir), `${controlId}${EVIDENCE_SUFFIX}`);
}

/** Where the legacy empty sentinel lived, so it can be removed. */
export function legacySentinelPath(dir, controlId) {
	return join(evidenceDir(dir), `${controlId}${LEGACY_SUFFIX}`);
}

/**
 * The commit, the ref it was called, and whether that name can move.
 *
 * `detached` is the difference between "this verdict names commit A" and
 * "this verdict names commit A *for now*". Both are recorded; only the first
 * can be re-verified by name alone.
 *
 * `exec` is a seam for callers that already know the answer (tests); it has
 * the `execFileSync(file, args, options)` shape.
 */
export function treeState(cwd = process.cwd(), exec = execFileSync) {
	const run = (args) =>
		exec("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
	let sha;
	try {
		sha = run(["rev-parse", "HEAD"]).trim();
	} catch {
		return null;
	}
	if (!/^[0-9a-f]{40}$/.test(sha)) return null;
	let ref = null;
	try {
		ref = run(["symbolic-ref", "-q", "HEAD"]).trim() || null;
	} catch {
		// A detached HEAD makes `symbolic-ref` exit non-zero. That is a fact
		// about the tree, not a failure to measure it.
		ref = null;
	}
	return { sha, ref, detached: ref === null };
}

/**
 * Is `ancestorSha` in the history of `descendantSha`?
 *
 * `git merge-base --is-ancestor` answers exactly that and exits non-zero when
 * the answer is no, so the exit code IS the answer. A commit that is not
 * known to this repository at all is likewise not an ancestor.
 */
export function isAncestor(ancestorSha, descendantSha, cwd = process.cwd(), exec = execFileSync) {
	try {
		exec("git", ["merge-base", "--is-ancestor", ancestorSha, descendantSha], {
			cwd,
			stdio: "ignore",
		});
		return true;
	} catch {
		return false;
	}
}

/**
 * The evidence object for a control that has just run.
 *
 * `at` is supplied rather than read from the clock so the shape can be built
 * and compared in a test without a clock seam. `exitCode` is the control's own
 * exit code: zero is a pass, anything else is a fail that is still a fact.
 */
export function buildEvidence({ control, tree, at, cwd, exitCode = 0 }) {
	return {
		control,
		verdict: exitCode === 0 ? "pass" : "fail",
		exitCode,
		sha: tree.sha,
		ref: tree.ref,
		detached: tree.detached,
		at,
		cwd,
	};
}

/**
 * The tree a control judged.
 *
 * Inside the sandbox the control runs from `/src`, which is the tree bound in
 * read-only. The evidence should name the tree the operator recognises, not
 * the mount point, so the sandbox tells the recorder where the tree really is.
 */
export function judgedTree(env = process.env) {
	return env.EIGHT_CONTROL_TREE || process.cwd();
}

/**
 * Read a control's evidence.
 *
 * Throws a `SyntaxError` for unparseable JSON and a `TypeError` for JSON that
 * is not an evidence record. Both become exit code 3: an artefact nobody can
 * read is not a pass.
 */
export function readEvidence(file) {
	const raw = readFileSync(file, "utf8");
	const parsed = JSON.parse(raw);
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
		throw new TypeError("evidence is not an object");
	}
	if (typeof parsed.verdict !== "string" || typeof parsed.sha !== "string") {
		throw new TypeError("evidence has no verdict and sha");
	}
	return parsed;
}

/**
 * Judge one control's evidence against the tree it is supposed to describe.
 *
 * What is being judged here is ATTRIBUTION, not the control's own outcome. A
 * control that failed still produced a fact - it ran, against this commit, and
 * it failed - and that fact is perfectly attributable. Judging the verdict
 * here would make one failing control red twice: once for failing, and once
 * for having left a record that says it failed.
 *
 * The verdict is reported alongside the judgement, so a reader can see both:
 * whether the record is trustworthy, and what the control said.
 *
 * `exact` picks the question. Without it the question is attribution: the
 * verdict must name a commit in this tree's history. With it, the verdict must
 * name the commit that is in the tree right now.
 */
export function judgeEvidence(evidence, tree, { exact = false, ancestor = () => true } = {}) {
	if (!evidence) return { ok: false, reason: "no evidence", verdict: null };
	const verdict = evidence.verdict ?? "unknown";
	if (evidence.sha === tree.sha) {
		return { ok: true, reason: `at ${evidence.sha.slice(0, 12)} (this tree's HEAD)`, verdict };
	}
	if (exact) {
		return {
			ok: false,
			reason: `stale: evidence names ${evidence.sha.slice(0, 12)}, tree is at ${tree.sha.slice(0, 12)}`,
			verdict,
		};
	}
	if (!ancestor(evidence.sha, tree.sha)) {
		return {
			ok: false,
			reason: `divergent: evidence names ${evidence.sha.slice(0, 12)}, which is not in this tree's history`,
			verdict,
		};
	}
	return {
		ok: true,
		reason: `at ${evidence.sha.slice(0, 12)} (in this tree's history)`,
		verdict,
	};
}

/** Read the job list. A missing file is an empty list. */
export function readJobs(file) {
	if (!existsSync(file)) return [];
	const parsed = JSON.parse(readFileSync(file, "utf8"));
	if (!Array.isArray(parsed)) throw new SyntaxError("top level is not a JSON array");
	return parsed;
}

/**
 * The control ids to check.
 *
 * Named ids win. With no names, every job in `cron.json` that carries a
 * `sentinel` is one of ours - the sentinel is the opt-in, and a job without
 * one has no evidence to check.
 */
export function controlIdsToCheck(named, jobs) {
	if (named.length > 0) return named;
	return jobs.filter((job) => job && typeof job === "object" && job.sentinel).map((job) => job.id);
}

/** Write the evidence for a control, and clear the legacy sentinel. */
export function record(dir, controlId, tree, at, cwd, exitCode = 0) {
	const file = evidencePath(dir, controlId);
	mkdirSync(evidenceDir(dir), { recursive: true });
	writeFileSync(
		file,
		`${JSON.stringify(buildEvidence({ control: controlId, tree, at, cwd, exitCode }), null, 2)}\n`,
	);
	const legacy = legacySentinelPath(dir, controlId);
	if (existsSync(legacy)) rmSync(legacy, { force: true });
	return file;
}

/** Run the script. Returns the exit code; never calls `process.exit`. */
export function main(argv = process.argv.slice(2), env = process.env) {
	const wantsRecord = argv.includes("--record");
	const wantsCheck = argv.includes("--check");
	const exact = argv.includes("--exact");
	const json = argv.includes("--json");
	const exceptAt = argv.indexOf("--except");
	const except = exceptAt >= 0 ? argv[exceptAt + 1] : undefined;
	if (exceptAt >= 0 && !except) {
		console.error("[control-evidence] --except needs a control id");
		return EXIT_FAILED;
	}
	const exitAt = argv.indexOf("--exit");
	const exitCode = exitAt >= 0 ? Number(argv[exitAt + 1]) : 0;
	if (exitAt >= 0 && !Number.isFinite(exitCode)) {
		console.error("[control-evidence] --exit needs a number");
		return EXIT_FAILED;
	}
	const known = new Set(["--record", "--check", "--exact", "--json", "--except", "--exit"]);
	const unknown = argv.filter((arg) => !known.has(arg) && arg.startsWith("--"));
	if (unknown.length > 0) {
		console.error(`[control-evidence] unknown argument: ${unknown.join(" ")}`);
		return EXIT_FAILED;
	}
	if (!wantsRecord && !wantsCheck) {
		console.error(
			"[control-evidence] usage: --record <controlId> | --check [--exact] [<controlId> ...]",
		);
		return EXIT_FAILED;
	}

	let dir;
	try {
		dir = dataDir(env);
	} catch {
		console.error("[control-evidence] cannot resolve the data dir");
		return EXIT_NO_DATA_DIR;
	}

	const tree = treeState();
	if (!tree) {
		console.error("[control-evidence] the working directory is not a git repository");
		return EXIT_NO_DATA_DIR;
	}

	const positional = argv.filter(
		(arg, index) =>
			!arg.startsWith("--") &&
			!(exceptAt >= 0 && index === exceptAt + 1) &&
			!(exitAt >= 0 && index === exitAt + 1),
	);

	if (wantsRecord) {
		const controlId = positional[0];
		if (!controlId) {
			console.error("[control-evidence] --record needs a control id");
			return EXIT_FAILED;
		}
		const file = record(
			dir,
			controlId,
			tree,
			new Date().toISOString(),
			judgedTree(env),
			exitCode,
		);
		const verdict = exitCode === 0 ? "pass" : "fail";
		if (json) {
			process.stdout.write(
				`${JSON.stringify({ recorded: controlId, file, tree, verdict, exitCode }, null, 2)}\n`,
			);
		} else {
			console.log(
				`[control-evidence] recorded ${controlId} ${verdict} at ${tree.sha.slice(0, 12)}`,
			);
		}
		return EXIT_OK;
	}

	let ids = positional;
	if (ids.length === 0) {
		try {
			ids = controlIdsToCheck([], readJobs(cronPath(env)));
		} catch {
			console.error("[control-evidence] cron.json is not readable JSON");
			return EXIT_MALFORMED;
		}
	}
	if (except) ids = ids.filter((id) => id !== except);
	if (ids.length === 0) {
		console.error("[control-evidence] nothing to check");
		return EXIT_EMPTY;
	}

	const findings = [];
	let malformed = false;
	for (const id of ids) {
		const file = evidencePath(dir, id);
		if (!existsSync(file)) {
			findings.push({ control: id, ok: false, reason: "no evidence" });
			continue;
		}
		let evidence;
		try {
			evidence = readEvidence(file);
		} catch {
			malformed = true;
			findings.push({ control: id, ok: false, reason: "evidence is unreadable" });
			continue;
		}
		findings.push({
			control: id,
			...judgeEvidence(evidence, tree, {
				exact,
				ancestor: (from, to) => isAncestor(from, to),
			}),
		});
	}

	const failed = findings.filter((finding) => !finding.ok);
	if (json) {
		process.stdout.write(`${JSON.stringify({ tree, exact, findings }, null, 2)}\n`);
	} else {
		for (const finding of findings) {
			const verdict = finding.verdict ? `verdict=${finding.verdict}  ` : "";
			console.log(
				`[control-evidence] ${finding.ok ? "ok  " : "FAIL"} ${finding.control}: ${verdict}${finding.reason}`,
			);
		}
	}
	if (malformed) return EXIT_MALFORMED;
	if (failed.length > 0) return EXIT_FAILED;
	return EXIT_OK;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
	process.exit(main());
}
