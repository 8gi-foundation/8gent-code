/**
 * The checker's own tests, and the controls that make its verdict mean something.
 *
 * A checker that cannot fail proves nothing, so every control here LOOSENS one move of a
 * known-good model and requires the checker to catch it - with the shortest path that
 * breaks the promise. The real specs must pass, and the report must say how many states
 * were visited, so "no counterexample" is a statement about a finite space rather than a
 * hope.
 */

import { describe, expect, test } from "bun:test";
import { type Move, type Spec, type State, checkSpec } from "./index";
import { capRouterTaintSpec, capRouterTokenSpec } from "./specs";

/** The token machine with the promise broken: a used token may be used again. */
const brokenTokenSpec: Spec = {
	...capRouterTokenSpec,
	name: "cap-router token (BROKEN on purpose)",
	moves: capRouterTokenSpec.moves.map((move: Move) =>
		move.name === "use"
			? {
					...move,
					apply: (s: Record<string, unknown>) => {
						const state = s as { phase: string; uses: number };
						if (state.phase === "expired") return null;
						return { phase: "used", uses: state.uses + 1 };
					},
				}
			: move,
	),
};

/** The taint machine with the promise broken: a tainted session may go clean freely. */
const brokenTaintSpec: Spec = {
	...capRouterTaintSpec,
	name: "cap-router taint (BROKEN on purpose)",
	moves: capRouterTaintSpec.moves.map((move: Move) =>
		move.name === "leave tainted"
			? {
					...move,
					apply: (s: Record<string, unknown>) => {
						const state = s as { taint: string; wasTainted: boolean };
						if (state.taint !== "TAINTED_EXTERNAL") return null;
						return { ...state, taint: "CLEAN" };
					},
				}
			: move,
	),
};

describe("8states", () => {
	describe("the negative control: the real specs pass", () => {
		test("the token machine holds its promise", () => {
			const result = checkSpec(capRouterTokenSpec);
			expect(result.ok).toBe(true);
			expect(result.violation).toBeUndefined();
			expect(result.statesVisited).toBeGreaterThan(0);
		});

		test("the taint machine holds its promise", () => {
			const result = checkSpec(capRouterTaintSpec);
			expect(result.ok).toBe(true);
			expect(result.violation).toBeUndefined();
			expect(result.statesVisited).toBeGreaterThan(0);
		});

		test("it says how many states it visited, so the silence is about a finite space", () => {
			const token = checkSpec(capRouterTokenSpec);
			const taint = checkSpec(capRouterTaintSpec);
			expect(token.statesVisited).toBeGreaterThan(1);
			expect(taint.statesVisited).toBeGreaterThan(1);
		});
	});

	describe("the positive control: a broken model is caught", () => {
		test("a token used twice is caught", () => {
			const result = checkSpec(brokenTokenSpec);
			expect(result.ok).toBe(false);
			expect(result.violation?.invariant).toBe("a token is used at most once");
		});

		test("...and the path is the SHORTEST one that breaks it", () => {
			const result = checkSpec(brokenTokenSpec);
			expect(result.violation?.path).toEqual(["use", "use"]);
		});

		test("a tainted session going clean without approval is caught", () => {
			const result = checkSpec(brokenTaintSpec);
			expect(result.ok).toBe(false);
			expect(result.violation?.invariant).toBe(
				"leaving TAINTED_EXTERNAL needs FIDO2 or a clean fork",
			);
		});

		test("...and the path shows how it happened", () => {
			const result = checkSpec(brokenTaintSpec);
			expect(result.violation?.path).toEqual(["external input", "leave tainted"]);
		});
	});

	describe("the checker's own behaviour", () => {
		test("it visits each state once", () => {
			const result = checkSpec(capRouterTokenSpec);
			// Four distinct states: unused/0, used/1, expired/0 and expired/1. The two
			// expired states differ in `uses`, so they ARE different states - the checker
			// keys on the whole state, not on the phase. A checker that collapsed them
			// would be checking a smaller space than it claims.
			expect(result.statesVisited).toBe(4);
		});

		test("a spec with no moves has exactly one state", () => {
			const result = checkSpec({
				name: "empty",
				initial: { a: 1 },
				moves: [],
				invariants: [{ name: "nothing", check: () => true }],
			});
			expect(result.ok).toBe(true);
			expect(result.statesVisited).toBe(1);
		});

		test("a runaway spec is truncated, not left hanging", () => {
			const result = checkSpec({
				name: "runaway",
				initial: { n: 0 },
				moves: [
					{
						name: "tick",
						apply: (s: State) => ({ n: (s.n as number) + 1 }),
					},
				],
				invariants: [{ name: "never", check: () => true }],
				maxStates: 50,
			});
			expect(result.truncated).toBe(true);
			expect(result.ok).toBe(false);
		});
	});
});
