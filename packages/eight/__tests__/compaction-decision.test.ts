/**
 * The compaction consumer must be off by default, must not change behaviour
 * without a measured threshold, and must count what it saved.
 *
 * This is M2's first consumer of System One. The rule it has to keep is the
 * estate's: a threshold nobody measured is a guess, and a guess that decides
 * whether the context is compacted is not a guess worth taking.
 */
import { describe, expect, it } from "bun:test";

import { decideCompactionWithSystemOne } from "../compaction";
import type { Decider } from "../../decide/index";

function judge(pYes: number): Decider {
	return {
		noul: async () => ({
			id: "q",
			kind: "noul" as const,
			probabilities: { yes: pYes },
			confidence: 0.9,
			latencyMs: 1,
			backend: "mock",
			model: "mock",
		}),
		choice: async () => {
			throw new Error("not used");
		},
		score: async () => {
			throw new Error("not used");
		},
		ask: async () => {
			throw new Error("not used");
		},
		backend: async () => ({}) as never,
	};
}

const HISTORY: { role: string; content: string }[] = [
	{ role: "user", content: "look at packages/decide/index.ts" },
	{ role: "assistant", content: "reading packages/decide/rules.ts" },
	{ role: "user", content: "and the docs" },
];

describe("the compaction consumer", () => {
	it("does nothing when the flag is off", async () => {
		const report = await decideCompactionWithSystemOne(HISTORY, true, {}, judge(0.9));
		expect(report.source).toBe("threshold");
		expect(report.compacted).toBe(true);
		expect(report.tokensAvoided).toBe(0);
	});

	it("lets the ratio decide when the flag is on but no threshold was measured", async () => {
		const report = await decideCompactionWithSystemOne(
			HISTORY,
			true,
			{ EIGHT_DECIDE_COMPACTION: "1" },
			judge(0.9),
		);
		expect(report.source).toBe("no-judge");
		expect(report.compacted).toBe(true);
		expect(report.tokensAvoided).toBe(0);
	});

	it("does not compact when the judge says it is not worth it", async () => {
		const report = await decideCompactionWithSystemOne(
			HISTORY,
			true,
			{ EIGHT_DECIDE_COMPACTION: "1", EIGHT_DECIDE_COMPACTION_THRESHOLD: "0.5" },
			judge(0.1),
		);
		expect(report.compacted).toBe(false);
		expect(report.source).toBe("judge");
		expect(report.tokensAvoided).toBeGreaterThan(0);
	});

	it("compacts when the judge says it is worth it", async () => {
		const report = await decideCompactionWithSystemOne(
			HISTORY,
			true,
			{ EIGHT_DECIDE_COMPACTION: "1", EIGHT_DECIDE_COMPACTION_THRESHOLD: "0.5" },
			judge(0.9),
		);
		expect(report.compacted).toBe(true);
		expect(report.source).toBe("judge");
		expect(report.tokensAvoided).toBe(0);
	});

	it("counts the history's tokens when it skips a compaction", async () => {
		const report = await decideCompactionWithSystemOne(
			HISTORY,
			true,
			{ EIGHT_DECIDE_COMPACTION: "1", EIGHT_DECIDE_COMPACTION_THRESHOLD: "0.5" },
			judge(0.1),
		);
		// The history's own tokens by the same estimator the compaction uses.
		expect(report.tokensAvoided).toBeGreaterThan(0);
	});
});
