/**
 * The routing decision must choose only among what is available, and must not
 * decide anything without a measured threshold.
 *
 * Same rule as the other two consumers: a threshold nobody measured is a
 * guess, and a guess that decides which model answers is not a guess worth
 * taking.
 */
import { describe, expect, it } from "bun:test";

import { ROUTING_QUESTION, chooseRouting } from "./routing";
import type { Decider } from "./index";

/** A judge that picks an index, with a probability for it. */
function judge(chosen: number, pYes = 0.9): Decider {
	return {
		choice: async (_state: string, _prompt: string, options: string[]) => ({
			id: "q",
			kind: "choice" as const,
			probabilities: options.map((_, i) => (i === chosen ? pYes : 0)),
			chosen,
			confidence: pYes,
			backend: "mock",
			model: "mock",
			latencyMs: 1,
		}),
		noul: async () => {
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

const CANDIDATES = ["qwen3.8:27b", "llama3.2:3b"];

describe("the routing decision", () => {
	it("keeps the router's choice when there is no judge", async () => {
		const verdict = await chooseRouting({
			candidates: CANDIDATES,
			state: "a short question",
			fallback: "qwen3.8:27b",
		});
		expect(verdict.model).toBeNull();
		expect(verdict.source).toBe("no-judge");
	});

	it("keeps the router's choice when no threshold has been measured", async () => {
		const verdict = await chooseRouting({
			candidates: CANDIDATES,
			state: "a short question",
			fallback: "qwen3.8:27b",
			decider: judge(1),
		});
		expect(verdict.model).toBeNull();
		expect(verdict.source).toBe("no-judge");
	});

	it("uses the judge's model when it is confident enough", async () => {
		const verdict = await chooseRouting({
			candidates: CANDIDATES,
			state: "a short question",
			fallback: "qwen3.8:27b",
			decider: judge(1),
			threshold: 0.5,
		});
		expect(verdict.model).toBe("llama3.2:3b");
		expect(verdict.source).toBe("judge");
		expect(verdict.pYes).toBe(0.9);
	});

	it("keeps the router's choice when the judge is not confident enough", async () => {
		const verdict = await chooseRouting({
			candidates: CANDIDATES,
			state: "a hard question",
			fallback: "qwen3.8:27b",
			decider: judge(1, 0.2),
			threshold: 0.5,
		});
		expect(verdict.model).toBeNull();
		expect(verdict.source).toBe("judge");
		expect(verdict.pYes).toBe(0.2);
	});

	it("keeps the router's choice when the judge is down", async () => {
		const verdict = await chooseRouting({
			candidates: CANDIDATES,
			state: "a short question",
			fallback: "qwen3.8:27b",
			decider: {
				...judge(1),
				choice: async () => {
					throw new Error("the judge is down");
				},
			},
			threshold: 0.5,
		});
		expect(verdict.model).toBeNull();
		expect(verdict.source).toBe("no-judge");
	});

	it("never chooses a model that is not on the list", async () => {
		// The judge answers with an index that is out of range: it has said
		// nothing usable, and the router's choice stands.
		const verdict = await chooseRouting({
			candidates: CANDIDATES,
			state: "a short question",
			fallback: "qwen3.8:27b",
			decider: {
				...judge(1),
				choice: async (_state: string, _prompt: string, options: string[]) => ({
					id: "q",
					kind: "choice" as const,
					probabilities: options.map(() => 0),
					chosen: 7,
					confidence: 0.9,
					backend: "mock",
					model: "mock",
					latencyMs: 1,
				}),
			},
			threshold: 0.5,
		});
		expect(verdict.model).toBeNull();
	});

	it("asks the question it says it asks", async () => {
		let asked = "";
		const verdict = await chooseRouting({
			candidates: CANDIDATES,
			state: "a short question",
			fallback: "qwen3.8:27b",
			decider: {
				...judge(1),
				choice: async (_state: string, prompt: string, options: string[]) => {
					asked = prompt;
					return judge(1).choice("", prompt, options);
				},
			},
			threshold: 0.5,
		});
		expect(asked).toBe(ROUTING_QUESTION);
		expect(verdict.model).toBe("llama3.2:3b");
	});
});
