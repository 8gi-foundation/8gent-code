/**
 * The read-size decision must keep the model's own limit unless the judge is
 * confident, and must never make a read bigger.
 *
 * The judge is advisory: it proposes a smaller slice, and the caller may read
 * more. A threshold nobody measured is a guess, and a guess that decides how
 * much of a file is read is not a guess worth taking.
 */
import { describe, expect, it } from "bun:test";

import { READ_SIZE_QUESTION, decideReadSize } from "./read";
import type { Decider } from "./index";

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

const STATE = "question: where is the retry logic?\nfile: packages/eight/run.ts";

describe("the read-size decision", () => {
	it("keeps the model's limit when there is no judge", async () => {
		const verdict = await decideReadSize({ requested: 400, suggested: 40, state: STATE });
		expect(verdict.limit).toBeNull();
		expect(verdict.source).toBe("no-judge");
	});

	it("keeps the model's limit when no threshold has been measured", async () => {
		const verdict = await decideReadSize({
			requested: 400,
			suggested: 40,
			state: STATE,
			decider: judge(0.99),
		});
		expect(verdict.limit).toBeNull();
		expect(verdict.source).toBe("no-judge");
	});

	it("reads the smaller slice when the judge is confident enough", async () => {
		const verdict = await decideReadSize({
			requested: 400,
			suggested: 40,
			state: STATE,
			decider: judge(0.9),
			threshold: 0.5,
		});
		expect(verdict.limit).toBe(40);
		expect(verdict.source).toBe("judge");
		expect(verdict.pYes).toBe(0.9);
	});

	it("keeps the model's limit when the judge is not confident enough", async () => {
		const verdict = await decideReadSize({
			requested: 400,
			suggested: 40,
			state: STATE,
			decider: judge(0.2),
			threshold: 0.5,
		});
		expect(verdict.limit).toBeNull();
		expect(verdict.source).toBe("judge");
	});

	it("keeps the model's limit when the judge is down", async () => {
		const verdict = await decideReadSize({
			requested: 400,
			suggested: 40,
			state: STATE,
			decider: judge("down"),
			threshold: 0.5,
		});
		expect(verdict.limit).toBeNull();
		expect(verdict.source).toBe("no-judge");
	});

	it("never suggests a bigger read than the model asked for", async () => {
		// A suggestion that is not smaller saves nothing.
		const verdict = await decideReadSize({
			requested: 40,
			suggested: 400,
			state: STATE,
			decider: judge(0.99),
			threshold: 0.5,
		});
		expect(verdict.limit).toBeNull();
		expect(verdict.source).toBe("no-judge");
	});

	it("asks the question it says it asks, with the size in the state", async () => {
		let asked = "";
		let state = "";
		const verdict = await decideReadSize({
			requested: 400,
			suggested: 40,
			state: STATE,
			decider: {
				...judge(0.9),
				noul: async (s: string, p: string) => {
					asked = p;
					state = s;
					return judge(0.9).noul("", "");
				},
			},
			threshold: 0.5,
		});
		expect(asked).toBe(READ_SIZE_QUESTION);
		expect(state).toContain("lines to read: 40");
		expect(verdict.limit).toBe(40);
	});
});
