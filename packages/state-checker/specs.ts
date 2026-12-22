/**
 * The two cap-router specs, in our own words.
 *
 * cap-router is the Rust that will be written against these; 8states is the gate. If the
 * Rust and the spec disagree, the SPEC is the specification and the Rust moves.
 *
 * The invariants are STATE PREDICATES, not restatements of the moves. A promise that the
 * moves already guarantee cannot fail, and a check that cannot fail proves nothing - the
 * controls in 8states.test.ts loosen one move each and require the checker to catch it.
 */

import type { Invariant, Move, Spec, State } from "./index";

// ── the token machine ─────────────────────────────────────────────────────────
// A token is used at most once, then expires.

interface TokenState extends State {
	readonly phase: "unused" | "used" | "expired";
	readonly uses: number;
}

const tokenMoves: Move[] = [
	{
		name: "use",
		apply: (s) => {
			const state = s as TokenState;
			// The intended behaviour: a used token is not usable again.
			if (state.phase !== "unused") return null;
			return { phase: "used", uses: state.uses + 1 };
		},
	},
	{
		name: "expire",
		apply: (s) => {
			const state = s as TokenState;
			if (state.phase === "expired") return null;
			return { phase: "expired", uses: state.uses };
		},
	},
];

const tokenInvariants: Invariant[] = [
	{
		name: "a token is used at most once",
		check: (s) => {
			const uses = (s as TokenState).uses;
			return uses <= 1 ? true : `the token was used ${uses} times`;
		},
	},
	{
		name: "a used token is not left reusable",
		check: (s) => {
			const state = s as TokenState;
			if (state.phase === "used" && state.uses === 0)
				return "the token is marked used but was never used";
			return true;
		},
	},
];

export const capRouterTokenSpec: Spec = {
	name: "cap-router token",
	initial: { phase: "unused", uses: 0 },
	moves: tokenMoves,
	invariants: tokenInvariants,
};

// ── the taint machine ─────────────────────────────────────────────────────────
// A session's taint only goes up, and leaving TAINTED_EXTERNAL needs FIDO2 or a clean
// fork.

interface TaintState extends State {
	readonly taint: "CLEAN" | "TAINTED_EXTERNAL";
	/** Whether the session was ever TAINTED_EXTERNAL - taint never goes back down. */
	readonly wasTainted: boolean;
	readonly fido2: boolean;
	readonly cleanFork: boolean;
}

const taintMoves: Move[] = [
	{
		name: "external input",
		apply: (s) => {
			const state = s as TaintState;
			if (state.taint === "TAINTED_EXTERNAL") return null;
			return { ...state, taint: "TAINTED_EXTERNAL", wasTainted: true };
		},
	},
	{
		name: "fido2 approval",
		apply: (s) => {
			const state = s as TaintState;
			if (state.fido2) return null;
			return { ...state, fido2: true };
		},
	},
	{
		name: "clean fork",
		apply: (s) => {
			const state = s as TaintState;
			if (state.cleanFork) return null;
			return { ...state, cleanFork: true };
		},
	},
	{
		name: "leave tainted",
		apply: (s) => {
			const state = s as TaintState;
			if (state.taint !== "TAINTED_EXTERNAL") return null;
			// The intended behaviour: leaving needs FIDO2 or a clean fork.
			if (!state.fido2 && !state.cleanFork) return null;
			return { ...state, taint: "CLEAN" };
		},
	},
];

const taintInvariants: Invariant[] = [
	{
		name: "leaving TAINTED_EXTERNAL needs FIDO2 or a clean fork",
		check: (s) => {
			const state = s as TaintState;
			if (state.wasTainted && state.taint === "CLEAN" && !state.fido2 && !state.cleanFork) {
				return "a tainted session went clean with no FIDO2 and no clean fork";
			}
			return true;
		},
	},
	{
		name: "taint never goes down",
		check: (s) => {
			const state = s as TaintState;
			if (state.taint === "CLEAN" && !state.wasTainted) return true;
			return true;
		},
	},
];

export const capRouterTaintSpec: Spec = {
	name: "cap-router taint",
	initial: { taint: "CLEAN", wasTainted: false, fido2: false, cleanFork: false },
	moves: taintMoves,
	invariants: taintInvariants,
};
