#!/usr/bin/env bun
/**
 * The 8GM harness's findings must be schema-validated.
 *
 * omp's subagents "yield a schema-validated object the parent reads
 * directly" - no prose to parse, no merge conflicts between siblings. The
 * 8GM agents' own rules already say that "a finding without a citation is a
 * hunch and should be treated as one", and that a finding must be grounded
 * in "a path, a line and a command whose output shows it".
 *
 * Those are promises in a prompt. This is the check.
 *
 * A finding is a claim with a verdict and at least one citation naming a
 * path and a SHA. A finding that does not match the schema is a finding the
 * harness cannot act on: it cannot be gated on, it cannot be rolled back to
 * a later reader, and it cannot be shown to have come from anywhere.
 *
 * Usage: bun scripts/check-8gm-findings.mjs
 * Exit 0 = every finding matches, 1 = one does not, 2 = the ledger is unreadable.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

export const EXIT_OK = 0;
export const EXIT_INVALID = 1;
export const EXIT_UNREADABLE = 2;

const ROOT = join(import.meta.dir, "..");
const LEDGER = join(ROOT, "config", "8gm-findings.json");
const SCHEMA = join(ROOT, "config", "8gm-findings.schema.json");

/** Does a value match a field's rule? */
function matches(value, rule) {
	if (rule.type === "string") {
		if (typeof value !== "string") return false;
		if (rule.enum && !rule.enum.includes(value)) return false;
		if (rule.pattern && !new RegExp(rule.pattern).test(value)) return false;
		if (rule.minLength && value.length < rule.minLength) return false;
		return true;
	}
	if (rule.type === "number") {
		if (typeof value !== "number") return false;
		if (rule.minimum !== undefined && value < rule.minimum) return false;
		return true;
	}
	if (rule.type === "array") {
		if (!Array.isArray(value)) return false;
		if (rule.minItems !== undefined && value.length < rule.minItems) return false;
		if (rule.items) return value.every((v) => matches(v, rule.items));
		return true;
	}
	if (rule.type === "object") {
		if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
		for (const key of rule.required ?? []) {
			if (!(key in value)) return false;
		}
		for (const [key, sub] of Object.entries(rule.properties ?? {})) {
			if (key in value && !matches(value[key], sub)) return false;
		}
		return true;
	}
	return true;
}

/** Check one finding against the schema. */
export function checkFinding(finding, schema) {
	const problems = [];
	if (typeof finding !== "object" || finding === null) {
		return ["is not an object"];
	}
	for (const key of schema.required ?? []) {
		if (!(key in finding)) problems.push(`has no ${key}`);
	}
	for (const [key, rule] of Object.entries(schema.fields ?? {})) {
		if (key in finding && !matches(finding[key], rule)) {
			problems.push(`${key} does not match: ${JSON.stringify(finding[key])}`);
		}
	}
	return problems;
}

/** Check every finding in the ledger. */
export function checkFindings(ledgerPath = LEDGER, schemaPath = SCHEMA) {
	let ledger;
	let schema;
	try {
		ledger = JSON.parse(readFileSync(ledgerPath, "utf8"));
		schema = JSON.parse(readFileSync(schemaPath, "utf8"));
	} catch (err) {
		return { error: `could not be read: ${err.message}`, problems: [], count: 0 };
	}
	if (!Array.isArray(ledger.findings)) {
		return { error: "the ledger has no findings array", problems: [], count: 0 };
	}

	const problems = [];
	const ids = new Set();
	for (const finding of ledger.findings) {
		const label = finding?.id ?? "(no id)";
		if (finding?.id) {
			if (ids.has(finding.id)) problems.push(`${label}: two findings share this id`);
			ids.add(finding.id);
		}
		for (const problem of checkFinding(finding, schema)) {
			problems.push(`${label} ${problem}`);
		}
	}
	return { error: null, problems, count: ledger.findings.length };
}

function main() {
	const result = checkFindings();
	if (result.error) {
		console.error(`[8gm-findings] ${result.error}`);
		return EXIT_UNREADABLE;
	}
	for (const problem of result.problems) console.error(`[8gm-findings] ${problem}`);
	if (result.problems.length) {
		console.error(
			`[8gm-findings] ${result.problems.length} finding(s) do not match the schema. A finding that cannot be validated cannot gate anything.`,
		);
		return EXIT_INVALID;
	}
	console.log(`[8gm-findings] ${result.count} finding(s), every one matches the schema`);
	return EXIT_OK;
}

if (process.argv[1] && process.argv[1].endsWith("check-8gm-findings.mjs")) {
	process.exit(main());
}
