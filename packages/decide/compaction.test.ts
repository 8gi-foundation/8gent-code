/**
 * The compaction decision must never let an unmeasured threshold decide, and
 * must never fail the thing it was added to speed up.
 *
 * This is M2's first consumer of System One. The rule it has to keep is the
 * estate's: a threshold nobody measured is a guess, and a guess that decides
 * whether the context is compacted is not a guess worth taking.
 */
import { describe, expect, it } from "bun:test";

import { COMPACTION_QUESTION, compactionState, decideCompaction } from "./compaction";
import type { Decider } from "./index";

/** A judge that answers with a fixed probability, or refuses. */
function judge(pYes: number | "down"): Decider {
	return {
		noul: async () => {
			if (pYes === "down") throw new Error("the judge is down");
			return {
				id: "q",
				kind: "noul" as const,
				probabilities: { yes: pYes },
				confidence: 0.9,
				latencyMs: 1,
				backend: "mock",
				model: "mock",
			};
		},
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

describe("the compaction decision", () => {
	it("does not compact when the ratio says no, and does not ask", async () => {
		let asked = 0;
		const spy: Decider = {
			...judge(0.9),
			noul: async () => {
				asked++;
				return judge(0.9).noul("", "");
			},
		};
		const verdict = await decideCompaction({
			overThreshold: false,
			state: "turns: 3",
			decider: spy,
			threshold: 0.5,
		});
		expect(verdict.compact).toBe(false);
		expect(verdict.source).toBe("threshold");
		expect(asked).toBe(0);
	});

	it("compacts when the ratio says yes and there is no judge", async () => {
		const verdict = await decideCompaction({ overThreshold: true, state: "turns: 9" });
		expect(verdict.compact).toBe(true);
		expect(verdict.source).toBe("no-judge");
	});

	it("compacts when the ratio says yes and no threshold has been measured", async () => {
		// A threshold nobody measured is a guess. The ratio's answer stands.
		const verdict = await decideCompaction({
			overThreshold: true,
			state: "turns: 9",
			decider: judge(0.99),
		});
		expect(verdict.compact).toBe(true);
		expect(verdict.source).toBe("no-judge");
	});

	it("uses the judge when there is a measured threshold", async () => {
		const verdict = await decideCompaction({
			overThreshold: true,
			state: "turns: 9",
			decider: judge(0.8),
			threshold: 0.5,
		});
		expect(verdict.compact).toBe(true);
		expect(verdict.source).toBe("judge");
		expect(verdict.pYes).toBe(0.8);
	});

	it("does not compact when the judge says it is not worth it", async () => {
		const verdict = await decideCompaction({
			overThreshold: true,
			state: "turns: 9",
			decider: judge(0.1),
			threshold: 0.5,
		});
		expect(verdict.compact).toBe(false);
		expect(verdict.source).toBe("judge");
	});

	it("leaves the ratio's answer standing when the judge is down", async () => {
		const verdict = await decideCompaction({
			overThreshold: true,
			state: "turns: 9",
			decider: judge("down"),
			threshold: 0.5,
		});
		expect(verdict.compact).toBe(true);
		expect(verdict.source).toBe("no-judge");
	});

	it("asks the question it says it asks", async () => {
		let asked = "";
		const spy: Decider = {
			...judge(0.9),
			noul: async (_state: string, prompt: string) => {
				asked = prompt;
				return judge(0.9).noul("", "");
			},
		};
		await decideCompaction({
			overThreshold: true,
			state: "turns: 9",
			decider: spy,
			threshold: 0.5,
		});
		expect(asked).toBe(COMPACTION_QUESTION);
	});
});

describe("the state the judge sees", () => {
	it("counts the turns and the files, and does not carry the history", () => {
		const state = compactionState([
			{ role: "user", content: "look at packages/decide/index.ts please" },
			{ role: "assistant", content: "reading packages/decide/rules.ts and docs/milestones.md" },
			{ role: "user", content: "now the test" },
		]);
		expect(state).toContain("turns: 3");
		expect(state).toContain("files touched:");
		expect(state).toContain("packages/decide/index.ts");
		expect(state.length).toBeLessThan(600);
	});

	it("copes with a history that has no content", () => {
		const state = compactionState([{ role: "user" }, { role: "assistant" }]);
		expect(state).toContain("turns: 2");
		expect(state).toContain("none");
	});
});
