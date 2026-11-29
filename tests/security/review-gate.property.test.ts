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

const REPO = join(import.meta.dir, "..", "..");
const WORKFLOW = join(REPO, ".github", "workflows", "8gent-review.yml");

export interface GateViolation {
	readonly property: string;
	readonly detail: string;
}

/**
 * The properties the review gate must hold.
 *
 * Returned as a list of violations, so the same function serves the real workflow and the
 * weakened copies.
 */
export function gateViolations(text: string): GateViolation[] {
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
			detail: "the review command ends in || true, so a reviewer that cannot review still passes the check",
		});
	}

	// 2. A missing verdict must fail the job. The workflow needs a check that errors and
	//    exits non-zero when the verdict is absent.
	const errorsOnFailure = lines.filter((l) => l.includes("::error::")).length;
	const exitsOnFailure = lines.filter((l) => /^\s*exit 1\s*$/.test(l)).length;
	if (errorsOnFailure === 0 || exitsOnFailure === 0) {
		violations.push({
			property: "a missing verdict fails the job",
			detail: `no ::error:: and exit 1 pair found (errors=${errorsOnFailure}, exits=${exitsOnFailure})`,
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
	const jobEnv = ["    env:", "      OPENROUTER_API_KEY: ${{ secrets.OPENROUTER_API_KEY }}", "    steps:"].join("\n");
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

		test("removing the verdict check is caught", () => {
			const weakened = real
				.replace(/^\s*echo "::error::.*$/m, "")
				.replace(/^\s*exit 1$/m, "");
			const names = gateViolations(weakened).map((v) => v.property);
			expect(names).toContain("a missing verdict fails the job");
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
