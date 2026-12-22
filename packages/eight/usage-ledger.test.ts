/**
 * The ledger's properties. Each one exists because the opposite is a way a cost number lies.
 *
 * The reference case is pi 1.8.0's `pi.appendUsage()`, shipped against the same defect: a
 * footer that counts only what the messages carry understates the bill.
 */
import { describe, expect, test } from "bun:test";
import { UsageLedger } from "./usage-ledger";

const { costLine } = UsageLedger;

describe("usage ledger", () => {
	test("in-band and out-of-band calls are both counted", () => {
		const l = new UsageLedger();
		l.record("agent", { promptTokens: 1000, completionTokens: 200, totalTokens: 1200, costUsd: 0.01 });
		l.record("review", { promptTokens: 500, completionTokens: 100, totalTokens: 600, costUsd: 0.002 });
		const t = l.totals();
		expect(t.totalTokens).toBe(1800);
		expect(t.calls).toBe(2);
		expect(t.costUsd).toBeCloseTo(0.012, 6);
		expect(Object.keys(t.bySource).sort()).toEqual(["agent", "review"]);
		expect(t.bySource.review.calls).toBe(1);
	});

	// RULE 1. The defect this module exists for: an unpriced call is not a free one.
	test("ONE unpriced call makes the total UNKNOWN, and says how many", () => {
		const l = new UsageLedger();
		l.record("agent", { totalTokens: 10, costUsd: 0.5 });
		l.record("review", { totalTokens: 10 });
		const t = l.totals();
		expect(t.costUsd).toBeUndefined();
		expect(t.priced).toBe(1);
		expect(t.unpriced).toBe(1);
	});

	test("the cost line never prints $0.00 for calls nobody priced", () => {
		const l = new UsageLedger();
		l.record("agent", { totalTokens: 10 });
		l.record("review", { totalTokens: 10 });
		expect(costLine(l.totals())).toBe("2 call(s), unpriced");
	});

	test("the cost line is a lower bound, worded as one, when prices are mixed", () => {
		const l = new UsageLedger();
		l.record("agent", { totalTokens: 10, costUsd: 0.25 });
		l.record("review", { totalTokens: 10 });
		expect(costLine(l.totals())).toBe(">= $0.2500 (1 call(s) unpriced)");
	});

	test("an empty ledger says nothing at all - silence is not a zero", () => {
		expect(costLine(new UsageLedger().totals())).toBe("");
	});

	test("a fully priced ledger prints the exact total", () => {
		const l = new UsageLedger();
		l.record("agent", { totalTokens: 10, costUsd: 0.0125 });
		expect(costLine(l.totals())).toBe("$0.0125");
	});

	// RULE 2. A bad number at the boundary is refused, not summed into every later total.
	test("negative and non-finite token counts are refused at the boundary", () => {
		const l = new UsageLedger();
		expect(() => l.record("agent", { totalTokens: -1 })).toThrow(/non-negative/);
		expect(() => l.record("agent", { promptTokens: Number.NaN })).toThrow(/finite/);
		expect(() => l.record("agent", { completionTokens: Number.POSITIVE_INFINITY })).toThrow(/finite/);
		expect(l.totals().calls).toBe(0);
	});

	test("a negative or non-finite cost is refused too", () => {
		const l = new UsageLedger();
		expect(() => l.record("agent", { costUsd: -0.01 })).toThrow(/costUsd/);
		expect(() => l.record("agent", { costUsd: Number.NaN })).toThrow(/costUsd/);
	});

	test("an unattributed call is refused: an unexplained number is not a measurement", () => {
		const l = new UsageLedger();
		expect(() => l.record("  ", { totalTokens: 1 })).toThrow(/source/);
	});

	test("fractional tokens are truncated, not rounded up into a different number", () => {
		const l = new UsageLedger();
		l.record("agent", { totalTokens: 10.9 });
		expect(l.totals().totalTokens).toBe(10);
	});

	test("missing token fields are zero tokens but never zero cost", () => {
		const l = new UsageLedger();
		l.record("agent", {});
		const t = l.totals();
		expect(t.totalTokens).toBe(0);
		expect(t.costUsd).toBeUndefined();
		expect(t.unpriced).toBe(1);
	});

	test("the ledger keeps sources apart so the display can say where the money went", () => {
		const l = new UsageLedger();
		l.record("agent", { totalTokens: 100, costUsd: 1 });
		l.record("agent", { totalTokens: 100, costUsd: 1 });
		l.record("review", { totalTokens: 50, costUsd: 0.5 });
		const t = l.totals();
		expect(t.bySource.agent).toEqual({ totalTokens: 200, costUsd: 2, calls: 2 });
		expect(t.bySource.review).toEqual({ totalTokens: 50, costUsd: 0.5, calls: 1 });
	});
});
