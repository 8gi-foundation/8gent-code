/**
 * The prompt-budget instrument's own tests. A measurement tool that cannot be wrong is a report, so these cover the
 * three ways this one could lie:
 *
 *   1. counting the wrong number of bytes (UTF-8, not string length)
 *   2. calling a segment "enforced" because its name appears in its own file
 *   3. reporting a clean result when it read nothing at all
 */

import { describe, expect, test } from "bun:test";
import {
	BYTES_PER_TOKEN,
	buildReport,
	classify,
	evidenceFor,
	formatReport,
	measureSegments,
	staleCandidates,
	tokensFor,
} from "./prompt-budget.ts";

describe("bytes and tokens", () => {
	test("tokens follow the audit's ratio, so the numbers are comparable", () => {
		expect(BYTES_PER_TOKEN).toBe(4);
		expect(tokensFor(19_700)).toBe(4_925);
		expect(tokensFor(0)).toBe(0);
	});

	test("bytes are UTF-8, not string length", () => {
		// an em dash and a curly quote are 3 and 2 bytes; a string-length count would undercount both
		const rows = measureSegments({ A: "—", B: "“" });
		const a = rows.find((r) => r.name === "A");
		const b = rows.find((r) => r.name === "B");
		expect(a?.bytes).toBe(3);
		expect(b?.bytes).toBe(3);
		expect("—".length).toBe(1);
	});

	test("refuses to report on nothing", () => {
		expect(() => measureSegments({})).toThrow();
		expect(() => tokensFor(Number.NaN)).toThrow();
		expect(() => tokensFor(-1)).toThrow();
	});

	test("segments come back biggest first, so the pruner looks at the right end", () => {
		const rows = measureSegments({ small: "x", big: "x".repeat(100), mid: "x".repeat(10) });
		expect(rows.map((r) => r.name)).toEqual(["big", "mid", "small"]);
	});
});

describe("evidence: naming is not enforcement", () => {
	test("a segment named by a test counts", () => {
		expect(evidenceFor("RULES_SEGMENT", 'expect(RULES_SEGMENT).toContain("never rm -rf")')).toBeGreaterThan(0);
	});

	test("a segment named by nothing is unreferenced - the negative control", () => {
		expect(evidenceFor("BMAD_SEGMENT", "expect(true).toBe(true)")).toBe(0);
		expect(classify(0)).toBe("unreferenced");
	});

	test("the identifier and its distinctive word each count once, and a different segment counts zero", () => {
		// word-bounded on purpose: VALIDATION inside VALIDATION_PROMPT is not a second mention
		const corpus = "VALIDATION_PROMPT is used here; VALIDATION also appears alone";
		expect(evidenceFor("VALIDATION_PROMPT", corpus)).toBe(2);
		// and a segment whose only shared word is generic (PROMPT) matches nothing
		expect(evidenceFor("PLANNING_PROMPT", corpus)).toBe(0);
	});

	test("a generic word is not evidence: PROMPT alone never counts", () => {
		expect(evidenceFor("PLANNING_PROMPT", "the PROMPT was long")).toBe(0);
		expect(evidenceFor("PLANNING_PROMPT", "the PLANNING was long")).toBe(1);
	});
});

describe("the report", () => {
	const segments = {
		BIG_ENFORCED_SEGMENT: "x".repeat(4000),
		BIG_SILENT_SEGMENT: "y".repeat(2000),
		SMALL_ENFORCED_SEGMENT: "z".repeat(100),
	};
	const corpus = "BIG_ENFORCED_SEGMENT SMALL_ENFORCED_SEGMENT";

	test("totals add up and shares are of the whole", () => {
		const r = buildReport(segments, corpus);
		expect(r.totalBytes).toBe(6100);
		expect(r.totalTokens).toBe(tokensFor(6100));
		const sum = r.rows.reduce((n, row) => n + row.share, 0);
		expect(sum).toBeCloseTo(1, 10);
	});

	test("the unreferenced total is the pruner's target, and it is not zero", () => {
		const r = buildReport(segments, corpus);
		expect(r.unreferencedBytes).toBe(2000);
		expect(r.unreferencedTokens).toBe(500);
		// a report that says everything is enforced should be treated as a broken instrument, not good news
		expect(r.unreferencedBytes).toBeLessThan(r.totalBytes);
	});

	test("stale candidates are ranked by what they cost, biggest first", () => {
		const r = buildReport(segments, corpus);
		const names = staleCandidates(r).map((s) => s.name);
		expect(names).toEqual(["BIG_SILENT_SEGMENT"]);
	});

	test("the rendered report names both totals", () => {
		const text = formatReport(buildReport(segments, corpus));
		expect(text).toContain("static doctrine");
		expect(text).toContain("nothing enforces");
		expect(text).toContain("BIG_SILENT_SEGMENT");
	});
});
