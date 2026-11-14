/**
 * The findings checker must catch a finding that cannot be acted on.
 *
 * The point of the schema is that a finding is machine-checkable: it has an
 * author, a claim that could be false, at least one citation naming a path
 * and a SHA, and a verdict that says what it gates. A finding that does not
 * match is prose wearing a finding's clothes.
 */
import { describe, expect, it } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { checkFinding, checkFindings } from "./check-8gm-findings.mjs";

const SCHEMA = JSON.parse(
	readFileSync(join(import.meta.dir, "..", "config", "8gm-findings.schema.json"), "utf8"),
);

const VALID = {
	id: "f-0a1b2c",
	agent: "8gm-design-critic",
	claim: "the coupling rule is declared but no workflow runs it",
	citations: [{ path: "architecture.rules.json", sha: "12def442f8" }],
	verdict: "block",
};

describe("a finding against the schema", () => {
	it("accepts a complete finding", () => {
		expect(checkFinding(VALID, SCHEMA)).toEqual([]);
	});

	it("catches a finding with no citation", () => {
		const problems = checkFinding({ ...VALID, citations: [] }, SCHEMA);
		expect(problems.join(" ")).toContain("citations");
	});

	it("catches a finding whose citation has no SHA", () => {
		const problems = checkFinding({ ...VALID, citations: [{ path: "packages/x.ts" }] }, SCHEMA);
		expect(problems.join(" ")).toContain("citations");
	});

	it("catches a finding with no author", () => {
		const problems = checkFinding({ ...VALID, agent: "someone-else" }, SCHEMA);
		expect(problems.join(" ")).toContain("agent");
	});

	it("catches a finding with no verdict", () => {
		const problems = checkFinding({ ...VALID, verdict: "maybe" }, SCHEMA);
		expect(problems.join(" ")).toContain("verdict");
	});

	it("catches a claim too short to be false", () => {
		const problems = checkFinding({ ...VALID, claim: "bad" }, SCHEMA);
		expect(problems.join(" ")).toContain("claim");
	});

	it("catches a missing field", () => {
		const { verdict, ...withoutVerdict } = VALID;
		expect(checkFinding(withoutVerdict, SCHEMA).join(" ")).toContain("has no verdict");
	});
});

describe("the ledger", () => {
	it("passes on an empty ledger", () => {
		const result = checkFindings(join(import.meta.dir, "..", "config", "8gm-findings.json"));
		expect(result.error).toBe(null);
		expect(result.problems).toEqual([]);
	});

	it("catches two findings that share an id", () => {
		const dir = mkdtempSync(join(tmpdir(), "8gm-findings-"));
		try {
			const path = join(dir, "findings.json");
			writeFileSync(path, JSON.stringify({ version: 1, findings: [VALID, VALID] }));
			const result = checkFindings(
				path,
				join(import.meta.dir, "..", "config", "8gm-findings.schema.json"),
			);
			expect(result.problems.join(" ")).toContain("share this id");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("reports a ledger it cannot read rather than passing it", () => {
		const result = checkFindings("/nonexistent/findings.json");
		expect(result.error).not.toBe(null);
	});
});
