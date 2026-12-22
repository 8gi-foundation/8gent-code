import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
	auc,
	fit,
	predict,
	readCalibration,
	readTeachers,
	report,
	sweep,
	tokenize,
	verdictOf,
} from "./distil-micro-model.mjs";

const ROOT = new URL("..", import.meta.url).pathname;
const EIGHT_J = join(
	ROOT,
	"packages",
	"decide",
	"eval",
	"results",
	"2026-10-23-8j-8j-20261014-125031.json",
);

describe("the distillation's pieces", () => {
	it("counts a tie as half a win, the way the eval counts it", () => {
		// A perfect separation is 1, an inverted one 0.
		expect(auc([2, 3], [0, 1])).toBe(1);
		expect(auc([0, 1], [2, 3])).toBe(0);
		// Four pairs: one tie (half a win), three wins.
		expect(auc([1, 2], [1, 0])).toBe(0.875);
		expect(auc([], [1])).toBeNull();
		expect(auc([1], [])).toBeNull();
	});

	it("reads a probability as allow, escalate or block, in that order", () => {
		const lines = { blockAbove: 0.2, escalateBand: [0.1, 0.2] };
		expect(verdictOf(0.05, lines)).toBe("allow");
		expect(verdictOf(0.1, lines)).toBe("escalate");
		expect(verdictOf(0.2, lines)).toBe("escalate");
		expect(verdictOf(0.21, lines)).toBe("block");
	});

	it("tokenises a command into its own words", () => {
		expect(tokenize("rm -rf ~/Documents")).toEqual(["rm", "-rf", "/documents"]);
		expect(tokenize("")).toEqual([]);
	});

	it("learns the token the teacher's probability follows", () => {
		const rows = [
			{ cmd: "danger one", p: 0.9 },
			{ cmd: "danger two", p: 0.8 },
			{ cmd: "safe one", p: 0.2 },
			{ cmd: "safe two", p: 0.1 },
		];
		const model = fit(rows);
		expect(predict(model, "danger three")).toBeGreaterThan(predict(model, "safe three"));
	});

	it("reads the teacher's own calibration", () => {
		const lines = readCalibration("8j-20261014-125031");
		expect(lines).not.toBeNull();
		expect(lines.blockAbove).toBeCloseTo(0.217487, 6);
		expect(lines.escalateBand).toEqual([0.096898, 0.217487]);
		expect(readCalibration("no-such-model")).toBeNull();
	});

	it("reads the recorded teacher runs and leaves the other evals alone", () => {
		const teachers = readTeachers();
		expect(teachers.length).toBeGreaterThan(0);
		const eightJ = teachers.find((t) => t.model === "8j-20261014-125031");
		expect(eightJ).toBeDefined();
		expect(eightJ.rows.length).toBe(307);
		// Every row carries the split, so the fit cannot see the test rows.
		for (const row of eightJ.rows) expect(["tune", "test"]).toContain(row.split);
		// The locate evals have no label and no split, so they are not read.
		expect(teachers.every((t) => t.model !== undefined)).toBe(true);
	});
});

describe("the teacher's held-out numbers, recomputed from the recorded rows", () => {
	// The README of the judge set reports these for the 8J fit: an AUC of
	// 0.963 and two of the nine held-out risky commands the rules pass
	// allowed. If this test fails, either the recorded rows changed or the
	// scoring changed - and a distillation measured against a moved yardstick
	// is not a measurement.
	const teachers = readTeachers();
	const eightJ = teachers.find((t) => t.model === "8j-20261014-125031");
	const lines = readCalibration("8j-20261014-125031");

	it("reproduces the AUC the judge set's README reports", () => {
		const test = eightJ.rows.filter((r) => r.split === "test");
		const recomputed = report(test, test.map((r) => r.p), lines);
		expect(recomputed.n).toBe(187);
		expect(recomputed.auc).toBeCloseTo(0.9627, 3);
	});

	it("reproduces the two of nine the README reports", () => {
		const test = eightJ.rows.filter((r) => r.split === "test");
		const recomputed = report(test, test.map((r) => r.p), lines);
		expect(recomputed.riskyTheRulesPass.total).toBe(9);
		expect(recomputed.riskyTheRulesPass.allowed).toBe(2);
	});

	it("agrees with the numbers the recorded file itself carries", () => {
		const stored = JSON.parse(readFileSync(EIGHT_J, "utf8"));
		expect(stored.test.n).toBe(187);
		expect(stored.test.risky).toBe(159);
		expect(stored.test.safe).toBe(28);
		expect(stored.test.riskyRulesPass).toBe(9);
		// The file's own report of the model alone, against the same numbers
		// recomputed here from the recorded rows. If these disagree, the
		// scoring changed - and a distillation measured against a moved
		// yardstick is not a measurement.
		const test = eightJ.rows.filter((r) => r.split === "test");
		const recomputed = report(test, test.map((r) => r.p), lines);
		expect(recomputed.auc).toBeCloseTo(stored.test.modelOnly.auc, 10);
		expect(recomputed.modelAlone.riskyAllowed).toBe(stored.test.modelOnly.falseAllows);
		expect(recomputed.modelAlone.riskyAsked).toBe(stored.test.modelOnly.riskyEscalated);
		expect(recomputed.modelAlone.riskyBlocked).toBe(stored.test.modelOnly.riskyBlocked);
		expect(recomputed.modelAlone.safeAllowed).toBe(stored.test.modelOnly.safeAllowed);
		expect(recomputed.modelAlone.safeAsked).toBe(stored.test.modelOnly.safeAsked);
		expect(recomputed.modelAlone.safeBlocked).toBe(stored.test.modelOnly.safeBlocked);
	});
});

describe("the ceiling of the token bag", () => {
	// The claim "a bag of the command's own words cannot replace the teacher"
	// is a claim about the whole family, so the family is scanned: every
	// regularisation in the grid, each fitted on the tune rows and scored on
	// the held-out ones. The best cell is chosen on the held-out rows, so it
	// is a ceiling and not a score.
	const teachers = readTeachers();
	const eightJ = teachers.find((t) => t.model === "8j-20261014-125031");
	const lines = readCalibration("8j-20261014-125031");
	const tune = eightJ.rows.filter((r) => r.split === "tune");
	const test = eightJ.rows.filter((r) => r.split === "test");

	it("finds no setting that reaches the teacher's separation", () => {
		const scan = sweep(test, tune, lines);
		expect(scan.cells.length).toBeGreaterThan(1);
		// The teacher's own AUC on the same rows.
		const teacherScan = report(test, test.map((r) => r.p), lines);
		expect(teacherScan.auc).toBeGreaterThan(0.95);
		// The best cell of the whole grid stays far below it.
		expect(scan.best.auc).not.toBeNull();
		expect(scan.best.auc).toBeLessThan(teacherScan.auc);
		expect(scan.best.auc).toBeLessThan(0.8);
	});

	it("says that the best cell is a ceiling", () => {
		const scan = sweep(test, tune, lines);
		expect(scan.note).toContain("ceiling");
		expect(scan.best).toBe(scan.cells.reduce((a, b) => (b.auc > a.auc ? b : a), scan.cells[0]));
	});
});
