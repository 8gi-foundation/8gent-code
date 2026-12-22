/**
 * The two artifacts' properties. The interesting ones are the negatives: what the ledger refuses
 * to claim, and what the claims file marks as inference.
 */
import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { KNOWN_CHECKS, SKIPPED_SURFACES, coverageLedger, needsValidationMarkdown, writeLedger } from "./doctor-ledger";
import type { EnvCheck } from "./doctor-environment";
import type { Need } from "./needs-human";

const pass = (name: EnvCheck["name"], detail = "ok"): EnvCheck => ({ name, pass: true, detail });
const fail = (name: EnvCheck["name"], detail: string): EnvCheck => ({ name, pass: false, detail });
const unknown = (name: EnvCheck["name"], detail: string): EnvCheck => ({ name, pass: null, detail });

const need: Need = {
	what: "the forge cannot be reached",
	evidence: "http://localhost:3000/o/r - no route (ECONNREFUSED)",
	why: "topology",
	reason: "a container's route is a network decision",
	options: ["mirror networking", "a stable name", "move the forge"],
};

describe("the coverage ledger", () => {
	test("every check that ran is recorded with its status and its own detail", () => {
		const l = coverageLedger([pass("workspace", "/w (a git repository)"), fail("forge", "no route")], [], "T");
		expect(l.checked).toEqual([
			{ name: "workspace", status: "pass", detail: "/w (a git repository)" },
			{ name: "forge", status: "fail", detail: "no route" },
		]);
		expect(l.runAt).toBe("T");
	});

	// The claim this artifact exists to bound: a run that skipped a check must say so.
	test("a known check that did not run is listed as NOT CHECKED, not omitted", () => {
		const l = coverageLedger([pass("workspace")], [], "T");
		expect(l.notChecked).toContain("forge");
		expect(l.notChecked).toContain("privilege");
		expect(l.notChecked).not.toContain("workspace");
	});

	test("the control: a full run has nothing in notChecked", () => {
		const all = KNOWN_CHECKS.map((n) => pass(n));
		expect(coverageLedger(all, [], "T").notChecked).toEqual([]);
	});

	test("an indeterminate check is recorded as unknown, never as pass", () => {
		const l = coverageLedger([unknown("forge", "could not determine")], [], "T");
		expect(l.checked[0].status).toBe("unknown");
	});

	test("every deliberately skipped surface carries a reason, and none is also a check", () => {
		expect(SKIPPED_SURFACES.length).toBeGreaterThan(0);
		for (const s of SKIPPED_SURFACES) {
			expect(s.why.trim().length).toBeGreaterThan(20);
			expect(s.surface.trim().length).toBeGreaterThan(3);
		}
		const checked = new Set<string>(KNOWN_CHECKS);
		for (const s of SKIPPED_SURFACES) expect(checked.has(s.surface)).toBe(false);
	});

	test("the ledger is serialisable and stable - it is an artifact, not a log line", () => {
		const l = coverageLedger([pass("workspace")], [need], "T");
		expect(JSON.parse(JSON.stringify(l))).toEqual(l);
	});
});

describe("needs-validation", () => {
	test("the scope is stated before the findings, so a quiet report cannot read as a clean one", () => {
		const checks = [pass("workspace")];
		const md = needsValidationMarkdown(coverageLedger(checks, [], "T"), checks, []);
		expect(md).toContain("Not checked in this run:");
		expect(md).toContain("says nothing about them either way");
		expect(md.indexOf("Not checked")).toBeLessThan(md.indexOf("## What needs a human"));
	});

	test("each need carries its evidence, its reason and its options", () => {
		const checks = [fail("forge", "no route")];
		const md = needsValidationMarkdown(coverageLedger(checks, [need], "T"), checks, [need]);
		expect(md).toContain(need.evidence);
		expect(md).toContain(need.reason);
		expect(md).toContain("mirror networking");
		expect(md).toContain("(topology)");
	});

	test("an empty list is written as a claim, not as silence", () => {
		const checks = [pass("workspace")];
		const md = needsValidationMarkdown(coverageLedger(checks, [], "T"), checks, []);
		expect(md).toContain("a claim, not silence");
	});

	test("indeterminate checks are separated into inference, which is the point of the file", () => {
		const checks = [unknown("forge", "could not determine (timeout)")];
		const md = needsValidationMarkdown(coverageLedger(checks, [need], "T"), checks, [need]);
		expect(md).toContain("## Inference, not measurement");
		expect(md).toContain("forge");
		expect(md).toContain("could not determine (timeout)");
	});

	test("with no indeterminate checks the file says so, rather than leaving the section empty", () => {
		const checks = [pass("workspace")];
		const md = needsValidationMarkdown(coverageLedger(checks, [], "T"), checks, []);
		expect(md).toContain("every check answered pass or fail");
	});

	test("the deliberately-skipped list is in the file with its reasons", () => {
		const checks = [pass("workspace")];
		const md = needsValidationMarkdown(coverageLedger(checks, [], "T"), checks, []);
		for (const s of SKIPPED_SURFACES) expect(md).toContain(s.surface);
	});
});

describe("writing them", () => {
	test("both files land in the directory, and the JSON parses", () => {
		const dir = mkdtempSync(join(tmpdir(), "doctor-ledger-"));
		try {
			const checks = [pass("workspace"), fail("forge", "no route")];
			const l = coverageLedger(checks, [need], "2026-12-04T10:00:00.000Z");
			const paths = writeLedger(join(dir, "run-1"), l, checks, [need]);
			expect(JSON.parse(readFileSync(paths.coveragePath, "utf-8")).runAt).toBe("2026-12-04T10:00:00.000Z");
			expect(readFileSync(paths.validationPath, "utf-8")).toContain("What needs a human");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("a missing directory is created rather than throwing", () => {
		const dir = mkdtempSync(join(tmpdir(), "doctor-ledger-"));
		try {
			const checks = [pass("workspace")];
			const deep = join(dir, "a", "b", "c");
			const paths = writeLedger(deep, coverageLedger(checks, [], "T"), checks, []);
			expect(readFileSync(paths.coveragePath, "utf-8")).toContain("runAt");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
