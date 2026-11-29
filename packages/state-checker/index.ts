/**
 * 8states - an explicit-state checker for OUR specs.
 *
 * A test checks the cases someone thought to write. A state checker walks every reachable
 * state of a small model and checks the promise at each one. Use it when the question is
 * "can these events happen in an order that breaks a promise?" and the answer depends on
 * interleavings that tests rarely reach.
 *
 * It verifies the MODEL, not the code. To check that the running code behaves like the
 * model, record a run and compare it against the model's trace.
 *
 * Small on purpose: a checker you can read in one sitting is one you will actually use as
 * a gate. The first two specs are cap-router's token and taint machines.
 */

export interface State {
	readonly [key: string]: unknown;
}

export interface Move {
	/** The name of the move, as it appears in a breaking path. */
	readonly name: string;
	/** The state after the move, or null when the move does not apply here. */
	readonly apply: (state: State) => State | null;
}

export interface Invariant {
	readonly name: string;
	/** true when the promise holds; a string is the violation detail. */
	readonly check: (state: State) => boolean | string;
}

export interface Spec {
	readonly name: string;
	readonly initial: State;
	readonly moves: readonly Move[];
	readonly invariants: readonly Invariant[];
	/** A ceiling on the number of states, so a runaway spec fails loudly instead of hanging. */
	readonly maxStates?: number;
}

export interface Violation {
	readonly invariant: string;
	readonly detail: string;
	readonly state: State;
	/** The shortest path from the initial state that breaks the promise. */
	readonly path: readonly string[];
}

export interface CheckResult {
	readonly ok: boolean;
	/** How many distinct states were visited: "no counterexample" is a statement about a finite space. */
	readonly statesVisited: number;
	readonly violation?: Violation;
	/** True when the state ceiling was reached before the space was exhausted. */
	readonly truncated?: boolean;
}

function key(state: State): string {
	return JSON.stringify(state, Object.keys(state).sort());
}

function describe(spec: Spec, state: State): string {
	const parts = Object.keys(state)
		.sort()
		.map((k) => `${k}=${String(state[k])}`);
	return `${parts.join(" ")}`;
}

/**
 * Walk every reachable state breadth-first, checking the promises at each one.
 *
 * Breadth-first means the first violation found comes with the SHORTEST path that breaks
 * it - a path of three moves is worth more than a path of thirty.
 */
export function checkSpec(spec: Spec): CheckResult {
	const ceiling = spec.maxStates ?? 10000;
	const seen = new Set<string>();
	const queue: Array<{ state: State; path: string[] }> = [{ state: spec.initial, path: [] }];
	seen.add(key(spec.initial));
	let visited = 0;

	while (queue.length > 0) {
		const { state, path } = queue.shift() as { state: State; path: string[] };
		visited++;

		for (const invariant of spec.invariants) {
			const verdict = invariant.check(state);
			if (verdict !== true) {
				return {
					ok: false,
					statesVisited: visited,
					violation: {
						invariant: invariant.name,
						detail:
							typeof verdict === "string"
								? verdict
								: `promise broken in state ${describe(spec, state)}`,
						state,
						path,
					},
				};
			}
		}

		if (visited >= ceiling) {
			return { ok: false, statesVisited: visited, truncated: true };
		}

		for (const move of spec.moves) {
			const next = move.apply(state);
			if (next === null) continue;
			const nextKey = key(next);
			if (seen.has(nextKey)) continue;
			seen.add(nextKey);
			queue.push({ state: next, path: [...path, move.name] });
		}
	}

	return { ok: true, statesVisited: visited };
}
