#!/usr/bin/env bun
/**
 * A published compaction threshold must say what it was fitted on.
 *
 * The fitter refuses a corpus labelled by the harness's own behaviour, so a
 * threshold written by the fitter carries a judgement about the work. But the
 * artefact is a file in the repository, and a file can arrive by another road:
 * a hand edit, an older fitter, a merge from elsewhere. So the published
 * artefact is checked as well - it must name a judgement, and who made it.
 *
 * A threshold fitted on the harness's own behaviour answers "when does the
 * history fill the window", not "when is the history worth summarising", so a
 * line built on it is a number for the wrong question.
 *
 * Usage: bun scripts/check-compaction-label.mjs
 */
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

/**
 * The compaction's artefacts, relative to the working directory.
 *
 * The path is relative for the reason `check-micro-models.mjs` sets out at
 * length: `import.meta.url` comes back in a UNC form under a package.json
 * script, so the root it yields does not exist, and the check would find no
 * threshold and pass a published proxy threshold in CI.
 */
const CALIBRATION_DIR = "packages/decide/calibration";

export const EXIT_OK = 0;
export const EXIT_VIOLATION = 1;

/** The compaction's artefacts: the fitter writes them as compaction-<model>.json. */
export function compactionArtefacts(dir = CALIBRATION_DIR) {
	let names = [];
	try {
		names = readdirSync(dir).filter((n) => n.startsWith("compaction-") && n.endsWith(".json"));
	} catch {
		return [];
	}
	return names.sort().map((name) => {
		const path = join(dir, name);
		let artefact = null;
		let error = null;
		try {
			artefact = JSON.parse(readFileSync(path, "utf8"));
		} catch (err) {
			error = err instanceof Error ? err.message : String(err);
		}
		return { name, path, artefact, error };
	});
}

/** The reasons an artefact is not a threshold fitted on a judgement. */
export function violationsFor({ name, artefact, error }) {
	const out = [];
	if (error) {
		out.push(`${name}: the file cannot be read as JSON (${error})`);
		return out;
	}
	const label = artefact?.label;
	if (!label) {
		out.push(`${name}: it carries no label, so it was not fitted on a judgement`);
		return out;
	}
	if (label.kind !== "judgement") {
		out.push(
			`${name}: its label is a ${label.kind ?? "kindless"} (${label.column ?? "?"}), not a judgement about the work`,
		);
	}
	if (typeof label.by !== "string" || label.by.trim() === "") {
		out.push(`${name}: it does not say who made the judgement`);
	}
	return out;
}

/** The published artefacts and what is wrong with them. */
export function checkCalibration(dir = CALIBRATION_DIR) {
	const artefacts = compactionArtefacts(dir);
	return { artefacts, violations: artefacts.flatMap(violationsFor) };
}

async function main() {
	const { artefacts, violations } = checkCalibration();
	if (artefacts.length === 0) {
		process.stdout.write("[compaction-label] no compaction threshold is published\n");
		return EXIT_OK;
	}
	for (const artefact of artefacts) {
		const label = artefact.artefact?.label;
		process.stdout.write(
			`[compaction-label]   ${artefact.name}: ${label?.kind ?? "no label"}${
				label?.by ? ` by ${label.by}` : ""
			}\n`,
		);
	}
	if (violations.length > 0) {
		process.stderr.write(
			"[compaction-label] a published threshold was not fitted on a judgement about the work:\n",
		);
		for (const violation of violations) process.stderr.write(`  ${violation}\n`);
		return EXIT_VIOLATION;
	}
	process.stdout.write("[compaction-label] every published threshold names its judgement\n");
	return EXIT_OK;
}

if (import.meta.main) process.exit(await main());
