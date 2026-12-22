/**
 * Which of the available models should answer this request?
 *
 * The provider is a constraint - a flag, a saved choice, a reachable endpoint,
 * a keyed key - and the router already applies all of them. What is left is a
 * judgement: of the models that are **available**, which one is adequate for
 * this request? The cheapest one that will do is the one to use, and choosing
 * it is where the tokens are saved.
 *
 * ## The judge can only choose among what is available
 *
 * A judge that could make an unavailable provider available would be a judge
 * inventing a machine. The candidates are the ones the router already found
 * reachable, and the judge's answer is one of them or none.
 *
 * ## No threshold decides anything until it has been measured
 *
 * Same rule as the other two consumers. The threshold has no default: a
 * caller that has not calibrated one for its model gets the router's answer,
 * exactly as before. A threshold nobody measured is a guess, and a guess that
 * decides which model answers is not a guess worth taking.
 *
 * The judge is **advisory**: it proposes a model, and the caller may still
 * refuse it. Nothing here overrides a flag, a saved choice, or a constraint.
 */
import type { Decider } from "./index";

/** The question the judge is asked about the candidates. */
export const ROUTING_QUESTION =
	"Which of these models is the smallest one that can answer this request well?";

export interface RoutingVerdict {
	/** The model to use, or null to keep the router's choice. */
	model: string | null;
	/** Where the answer came from. */
	source: "router" | "no-judge" | "judge";
	/** The probability the judge gave, when it was asked. */
	pYes?: number;
}

export interface RoutingDecisionOptions {
	/** The models that are available. The judge chooses among these, or none. */
	candidates: string[];
	/** The request, as the judge should see it. */
	state: string;
	/** The router's own choice. Kept when the judge has nothing to say. */
	fallback: string;
	/** A judge. Without one the router's answer stands. */
	decider?: Decider;
	/**
	 * The confidence above which the judge's choice is used.
	 *
	 * No default on purpose: a caller that has not measured one for its model
	 * keeps the router's answer.
	 */
	threshold?: number;
	/** The question. Defaults to the one above. */
	prompt?: string;
}

/**
 * The routing decision.
 *
 * Never throws: a judge that cannot answer leaves the router's answer
 * standing, and a judge that answers with a model that is not on the list has
 * said nothing usable.
 */
export async function chooseRouting(opts: RoutingDecisionOptions): Promise<RoutingVerdict> {
	if (!opts.decider || opts.threshold === undefined || opts.candidates.length === 0) {
		return { model: null, source: "no-judge" };
	}
	let answer: { probabilities: number[]; chosen: number };
	try {
		answer = await opts.decider.choice(
			opts.state,
			opts.prompt ?? ROUTING_QUESTION,
			opts.candidates,
		);
	} catch {
		return { model: null, source: "no-judge" };
	}
	const chosen = opts.candidates[answer.chosen];
	if (!chosen) return { model: null, source: "no-judge" };
	const pYes = answer.probabilities[answer.chosen] ?? 0;
	if (pYes < opts.threshold) return { model: null, source: "judge", pYes };
	return { model: chosen, source: "judge", pYes };
}
