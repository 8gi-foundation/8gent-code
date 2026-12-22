/**
 * The judge must never decide the gate's verdict without a measured
 * threshold, and it must never execute the candidate.
 *
 * This is M3's consumer. The rule it has to keep is the estate's: a threshold
 * nobody measured is a guess, and a guess that decides which of the agent's
 * own changes are tried is not a guess worth taking.
 */
import { describe, expect, it } from "bun:test";

import { MUTATION_QUESTION, judgeMutation, pruneCandidates } from "./mutation";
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

const CANDIDATE = "[LH001] prefer the typed answer over the prose one";

describe("the mutation judge", () => {
	it("keeps the candidate when there is no judge", async () => {
		const verdict = await judgeMutation({ mutation: CANDIDATE });
		expect(verdict.keep).toBe(true);
		expect(verdict.source).toBe("no-judge");
	});

	it("keeps the candidate when no threshold has been measured", async () => {
		const verdict = await judgeMutation({ mutation: CANDIDATE, decider: judge(0.01) });
		expect(verdict.keep).toBe(true);
		expect(verdict.source).toBe("no-judge");
	});

	it("drops the candidate when the judge says it will not help", async () => {
		const verdict = await judgeMutation({
			mutation: CANDIDATE,
			decider: judge(0.05),
			threshold: 0.5,
		});
		expect(verdict.keep).toBe(false);
		expect(verdict.source).toBe("judge");
		expect(verdict.pYes).toBe(0.05);
	});

	it("keeps the candidate when the judge says it will help", async () => {
		const verdict = await judgeMutation({
			mutation: CANDIDATE,
			decider: judge(0.9),
			threshold: 0.5,
		});
		expect(verdict.keep).toBe(true);
		expect(verdict.source).toBe("judge");
	});

	it("keeps the candidate when the judge is down", async () => {
		const verdict = await judgeMutation({
			mutation: CANDIDATE,
			decider: judge("down"),
			threshold: 0.5,
		});
		expect(verdict.keep).toBe(true);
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
		await judgeMutation({ mutation: CANDIDATE, decider: spy, threshold: 0.5 });
		expect(asked).toBe(MUTATION_QUESTION);
	});
});

describe("pruning a batch of candidates", () => {
	it("returns the batch untouched when the judge was not asked", async () => {
		const batch = await pruneCandidates(["a", "b"], {});
		expect(batch.kept).toEqual(["a", "b"]);
		expect(batch.dropped).toEqual([]);
		expect(batch.judged).toBe(false);
	});

	it("keeps every candidate the judge says will help", async () => {
		const batch = await pruneCandidates(["good", "bad"], {
			decider: judge(0.9),
			threshold: 0.5,
		});
		expect(batch.kept).toEqual(["good", "bad"]);
		expect(batch.judged).toBe(true);
	});

	it("drops the candidates the judge says will not help", async () => {
		// A judge that answers per candidate: the second one is not worth trying.
		let call = 0;
		const perCandidate: Decider = {
			...judge(0.9),
			noul: async () => {
				call++;
				const yes = call === 1 ? 0.9 : 0.1;
				return judge(yes).noul("", "");
			},
		};
		const batch = await pruneCandidates(["good", "bad"], {
			decider: perCandidate,
			threshold: 0.5,
		});
		expect(batch.kept).toEqual(["good"]);
		expect(batch.dropped).toEqual(["bad"]);
	});

	it("tells a caller that the judge was not asked from one that said no", async () => {
		// "the judge said no" and "the judge was not asked" are different
		// facts, and a caller that cannot tell them apart will report a
		// pruning that did not happen.
		const notAsked = await pruneCandidates(["a"], {});
		const saidNo = await pruneCandidates(["a"], { decider: judge(0.1), threshold: 0.5 });
		expect(notAsked.judged).toBe(false);
		expect(saidNo.judged).toBe(true);
	});
});
