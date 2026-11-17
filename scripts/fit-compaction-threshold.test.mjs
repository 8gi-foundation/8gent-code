import { describe, expect, it } from "bun:test";
import { EXIT_NOT_SEPARABLE, fitLines } from "./fit-compaction-threshold.mjs";

describe("the compaction's threshold", () => {
	it("puts the line above the histories that must be left alone", () => {
		const lines = fitLines([
			{ pYes: 0.9, overThreshold: true },
			{ pYes: 0.8, overThreshold: true },
			{ pYes: 0.2, overThreshold: false },
			{ pYes: 0.3, overThreshold: false },
		]);
		expect(lines).not.toBeNull();
		expect(lines.allow).toBeCloseTo(0.3, 6);
		expect(lines.block).toBeCloseTo(0.8, 6);
		expect(lines.separable).toBe(true);
	});

	it("refuses a corpus the judge cannot tell apart", () => {
		// Every history got the same answer: there is no line between them.
		const lines = fitLines([
			{ pYes: 0.7562, overThreshold: true },
			{ pYes: 0.7562, overThreshold: false },
		]);
		expect(lines).not.toBeNull();
		expect(lines.separable).toBe(false);
		expect(lines.allow).toBeCloseTo(lines.block, 10);
	});

	it("refuses a corpus with one kind only", () => {
		expect(fitLines([{ pYes: 0.9, overThreshold: true }])).toBeNull();
		expect(fitLines([{ pYes: 0.1, overThreshold: false }])).toBeNull();
		expect(fitLines([])).toBeNull();
	});

	it("names the exit code for the case it cannot fit", () => {
		expect(EXIT_NOT_SEPARABLE).toBe(3);
	});
});
