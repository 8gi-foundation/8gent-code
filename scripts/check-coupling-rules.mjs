#!/usr/bin/env bun
/**
 * The coupling rule, as a control: it fails on a violation that is NEW.
 *
 * `architecture.rules.json` says which packages must not import which, and
 * `packages/ast-index/arch-rules.ts` checks those rules. The check was never
 * run by anything, so the rule held nothing.
 *
 * It cannot simply be run as it stands, because the tree is red: a forbidden
 * import and a cycle outside the baseline. Wiring a red check into CI makes
 * every commit fail, which is a way of ensuring nobody reads it. So the
 * violations that exist today are recorded in the rules file, named, with a
 * reason and a date by which they must go - and this script fails when the
 * set of violations GROWS.
 *
 * The key of a violation is the part that names what is wrong, not the part
 * that describes it. "permissions must not import eight" is the violation;
 * which file does the importing is a detail that changes when the code moves,
 * and a baseline that breaks when a file is renamed is a baseline people turn
 * off.
 *
 * Usage: bun scripts/check-coupling-rules.mjs
 * Exit 0 = no new violation, 1 = a new violation, 2 = the rules could not be read.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { checkRules, packageEdges } from "../packages/ast-index/arch-rules.ts";

export const EXIT_OK = 0;
export const EXIT_NEW_VIOLATION = 1;
export const EXIT_UNREADABLE = 2;

const ROOT = join(import.meta.dir, "..");
const RULES_PATH = join(ROOT, "architecture.rules.json");
const PACKAGES = join(ROOT, "packages");

/**
 * The stable name of a violation.
 *
 * A forbidden import is named by the pair of packages. A cycle is named by the
 * packages that are new to it - the group they cycle with is the baseline,
 * and the baseline moves; the new ones are the fact.
 */
export function violationKey(violation) {
	const forbidden = /^forbidden: (\S+) must not import (\S+)/.exec(violation);
	if (forbidden) return `forbidden:${forbidden[1]}->${forbidden[2]}`;
	const cycle = /^new cycle: (.+?) now in a cycle with/.exec(violation);
	if (cycle) {
		const added = cycle[1]
			.split(",")
			.map((s) => s.trim())
			.filter(Boolean)
			.sort();
		return `cycle:${added.join(",")}`;
	}
	return violation.trim();
}

/**
 * Split the violations into the ones the record knows about and the ones it
 * does not.
 *
 * A recorded violation is TOLERATED, not ignored: it is printed, with the
 * reason it is tolerated and the date it must be gone by. A recorded
 * violation that has stopped happening is reported too - a record of a
 * violation that no longer exists is a record that has not been kept.
 */
export function partition(violations, known) {
	const knownKeys = new Map();
	for (const entry of known) knownKeys.set(entry.key, entry);
	const fresh = [];
	const tolerated = [];
	const stale = [];
	for (const violation of violations) {
		const key = violationKey(violation);
		const entry = knownKeys.get(key);
		if (entry) tolerated.push({ key, violation, entry });
		else fresh.push({ key, violation });
	}
	for (const [key, entry] of knownKeys) {
		if (!violations.some((v) => violationKey(v) === key)) stale.push({ key, entry });
	}
	return { fresh, tolerated, stale };
}

/** Read the rules, run the check, and partition the result. */
export function checkCoupling() {
	let rules;
	try {
		rules = JSON.parse(readFileSync(RULES_PATH, "utf8"));
	} catch (err) {
		return { error: `the rules file could not be read: ${err.message}`, fresh: [], tolerated: [], stale: [] };
	}
	const known = Array.isArray(rules.knownViolations) ? rules.knownViolations : [];
	let edges;
	try {
		edges = packageEdges(PACKAGES);
	} catch (err) {
		return { error: `the package graph could not be built: ${err.message}`, fresh: [], tolerated: [], stale: [] };
	}
	const violations = checkRules(edges, rules);
	const { fresh, tolerated, stale } = partition(violations, known);
	return { error: null, violations, fresh, tolerated, stale };
}

function main() {
	const result = checkCoupling();
	if (result.error) {
		console.error(`[coupling-rules] ${result.error}`);
		return EXIT_UNREADABLE;
	}
	for (const t of result.tolerated) {
		console.log(
			`[coupling-rules] known violation, tolerated: ${t.violation}` +
				`\n    recorded ${t.entry.since || "?"}${t.entry.review ? `, must be gone by ${t.entry.review}` : ""}` +
				`${t.entry.why ? `\n    why: ${t.entry.why}` : ""}`,
		);
	}
	for (const s of result.stale) {
		console.log(
			`[coupling-rules] the record names a violation that no longer happens: ${s.key}` +
				`\n    remove it from knownViolations - a record that is not kept is a record nobody reads`,
		);
	}
	for (const f of result.fresh) {
		console.error(`[coupling-rules] NEW violation: ${f.violation}`);
	}
	if (result.fresh.length) {
		console.error(
			`[coupling-rules] ${result.fresh.length} new violation(s). To fix: remove the import, or if the coupling is intended, add it to knownViolations in architecture.rules.json with why it is allowed and by when it must go.`,
		);
		return EXIT_NEW_VIOLATION;
	}
	console.log(
		`[coupling-rules] ${result.violations.length} violation(s), ${result.fresh.length} new, ${result.tolerated.length} known - the rule holds`,
	);
	return EXIT_OK;
}

if (process.argv[1] && process.argv[1].endsWith("check-coupling-rules.mjs")) {
	process.exit(main());
}
