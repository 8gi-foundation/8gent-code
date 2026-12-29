/**
 * The review gate, as properties.
 *
 * The review job used to swallow the reviewer's exit code (|| true), so a reviewer that
 * could not review still left the check GREEN - the gate looked enforced and enforced
 * nothing. That fix shipped with no test, because a change to a workflow YAML has no test
 * by default. The fix-regression ledger names it as one of the unguarded fixes.
 *
 * So: the properties the gate must hold, asserted against the workflow file itself. If
 * someone weakens the gate again, this fails - the fix cannot come back silently.
 *
 * The control is the point. Each property is also checked against a DELIBERATELY WEAKENED
 * copy of the workflow: the weakened copy must violate it. A property that no broken
 * version can fail is not a property.
 *
 * Usage: bun test tests/security/review-gate.property.test.ts
 */

import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parse } from "yaml";

const REPO = join(import.meta.dir, "..", "..");
const WORKFLOW = join(REPO, ".github", "workflows", "8gent-review.yml");

interface GateViolation {
	readonly property: string;
	readonly detail: string;
}

interface Step {
	readonly run?: string;
	readonly if?: unknown;
	readonly "continue-on-error"?: unknown;
}

/** The check of the verdict: from its `if` to its `fi`. */
const VERDICT_CHECK = /^[ \t]*if ! grep -q "\^VERDICT OK\$" \S+; then\n([\s\S]*?)^[ \t]*fi$/m;

/** The step that asks for the verdict. */
function verdictStep(text: string): Step | undefined {
	const jobs = parse(text).jobs as Record<string, { steps?: Step[] }>;
	return Object.values(jobs)
		.flatMap((j) => j.steps ?? [])
		.find((s) => /^\s*bun scripts\/require-review-verdict\.ts\b/m.test(s.run ?? ""));
}

/**
 * The properties the review gate must hold.
 *
 * Returned as a list of violations, so the same function serves the real workflow and the
 * weakened copies.
 */
function gateViolations(text: string): GateViolation[] {
	const violations: GateViolation[] = [];
	const lines = text.split("\n");

	// 1. The reviewer's exit code must not be swallowed. The line that runs the reviewer
	//    must not end in "|| true": that is exactly how a reviewer that could not review
	//    left the check green.
	const reviewLine = lines.find((l) => /8gent\.ts\s+review|\breview\s+--diff/.test(l));
	if (!reviewLine) {
		violations.push({
			property: "the reviewer is actually run",
			detail: "no line runs the reviewer",
		});
	} else if (/\|\|\s*true\s*$/.test(reviewLine)) {
		violations.push({
			property: "the reviewer's exit code is not swallowed",
			detail:
				"the review command ends in || true, so a reviewer that cannot review still passes the check",
		});
	}

	// 2. A missing verdict must fail the job. Not any "::error::" with any "exit 1": the check
	//    of the verdict itself, in the step that asks for the verdict. An empty diff has its own
	//    error, and that one must not stand in for this one.
	const verdict = verdictStep(text);
	if (!verdict) {
		violations.push({
			property: "a missing verdict fails the job",
			detail: "no step runs scripts/require-review-verdict.ts",
		});
	} else {
		const check = VERDICT_CHECK.exec(verdict.run ?? "")?.[1].split("\n") ?? [];
		const says = check.some((l) => /^\s*echo "::error::/.test(l));
		const stops = check.some((l) => /^\s*exit 1\s*$/.test(l));
		if (!says || !stops || verdict["continue-on-error"] || verdict.if)
			violations.push({
				property: "a missing verdict fails the job",
				detail: `the step that decides the verdict does not fail without one (says=${says}, stops=${stops})`,
			});
	}

	// 3. The API keys must not be at job level, where every step in the job can read
	//    them. A job-level env block is an "env:" at exactly four spaces of indentation;
	//    a step's env is deeper.
	lines.forEach((line, index) => {
		if (!/^ {4}env:\s*$/.test(line)) return;
		const window = lines.slice(index + 1, index + 6).join("\n");
		if (/_API_KEY/.test(window)) {
			violations.push({
				property: "the API keys are scoped to the step that needs them",
				detail: `a secret is in the job-level env block (line ${index + 1})`,
			});
		}
	});

	// 4. If error-exiting is turned off, it must be turned back on. A step that does
	//    "set +e" and never "set -e" ignores every later failure in that step.
	const disables = lines.findIndex((l) => /^\s*set \+e\s*$/.test(l));
	if (disables !== -1) {
		const restores = lines.slice(disables + 1).some((l) => /^\s*set -e\s*$/.test(l));
		if (!restores) {
			violations.push({
				property: "error-exiting is restored after it is turned off",
				detail: "set +e with no set -e after it",
			});
		}
	}

	return violations;
}

const real = readFileSync(WORKFLOW, "utf8");

/** A copy of the workflow with a secret moved to the job level, where every step reads it. */
function withJobLevelSecret(text: string): string {
	const jobEnv = [
		"    env:",
		"      OPENROUTER_API_KEY: ${{ secrets.OPENROUTER_API_KEY }}",
		"    steps:",
	].join("\n");
	return text.replace(/^ {4}steps:$/m, jobEnv);
}

describe("the review gate", () => {
	test("the real workflow holds every property", () => {
		expect(gateViolations(real)).toEqual([]);
	});

	describe("the controls: a weakened gate must violate the property", () => {
		test("swallowing the exit code is caught", () => {
			const weakened = real.replace(/^(\s*bun run bin\/8gent\.ts review.*)$/m, "$1 || true");
			expect(weakened).not.toBe(real); // the control really changed the file
			const names = gateViolations(weakened).map((v) => v.property);
			expect(names).toContain("the reviewer's exit code is not swallowed");
		});

		const caught = (weakened: string) => {
			expect(weakened).not.toBe(real); // the control really changed the file
			const names = gateViolations(weakened).map((v) => v.property);
			expect(names).toContain("a missing verdict fails the job");
		};

		test("removing the verdict check is caught, with every other error left in", () => {
			const weakened = real.replace(VERDICT_CHECK, "");
			expect(weakened).toMatch(/::error::[\s\S]*?^\s*exit 1$/m); // the others are still there
			caught(weakened);
		});

		test("a verdict check that says so but does not stop is caught", () => {
			caught(real.replace(VERDICT_CHECK, (m) => m.replace(/^\s*exit 1\n/m, "")));
		});

		test("a verdict step that may fail is caught", () => {
			caught(
				real.replace(/^( *)- name: Post review comment.*$/m, "$&\n$1  continue-on-error: true"),
			);
		});

		test("moving a secret to job level is caught", () => {
			const weakened = withJobLevelSecret(real);
			expect(weakened).not.toBe(real); // the control really changed the file
			const names = gateViolations(weakened).map((v) => v.property);
			expect(names).toContain("the API keys are scoped to the step that needs them");
		});

		test("leaving error-exiting off is caught", () => {
			const weakened = real.replace(/^\s*set -e\s*$/m, "");
			const names = gateViolations(weakened).map((v) => v.property);
			expect(names).toContain("error-exiting is restored after it is turned off");
		});
	});
});
