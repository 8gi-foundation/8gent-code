/**
 * Which candidate mutations earn their place?
 *
 * The RSI loop proposes a batch of candidate mutations, applies them, and
 * re-runs the benchmarks to see whether they helped. The re-run is the
 * expensive part, and it happens once per batch - so a batch of thirty
 * candidates is judged by one run of all thirty, and a batch of one costs the
 * same as a batch of thirty.
 *
 * System One is the cheap, deterministic scorer the milestone asks for: it
 * reads a candidate's **text** and says whether it plausibly addresses the
 * failure it was derived from. It never executes anything.
 *
 * ## It never executes the mutation
 *
 * This is the whole point, and it is the boundary the milestone names. A
 * candidate is model-written code; the only safe way to look at it is as
 * text. The execution of model-written code stays behind the execution
 * boundary - `assertExecutionBoundary()` in the grader - and this judge never
 * crosses it.
 *
 * ## No threshold decides anything until it has been measured
 *
 * Same rule as the compaction consumer. The threshold has no default: a
 * caller that has not calibrated one for its model gets the gate's answer,
 * exactly as before. A threshold nobody measured is a guess, and a guess that
 * decides which of the agent's own changes are tried is not a guess worth
 * taking.
 *
 * And the judge is **advisory**: it prunes the batch, and the gate's verdict
 * still comes from the re-run. A judge that could decide the verdict would be
 * a judge with a calibration nobody measured.
 */
import type { Decider } from "./index";

/** The question the judge is asked about a candidate mutation. */
export const MUTATION_QUESTION =
	"Does this change plausibly fix the failure it was derived from?";

export interface MutationVerdict {
	/** true = the candidate looks worth trying. */
	keep: boolean;
	/** Where the answer came from. */
	source: "threshold" | "no-judge" | "judge";
	/** The probability the judge gave, when it was asked. */
	pYes?: number;
}

export interface MutationDecisionOptions {
	/** The candidate's text. Never executed, never imported. */
	mutation: string;
	/** The failure the candidate was derived from. */
	failure?: string;
	/** A judge. Without one the caller's answer stands. */
	decider?: Decider;
	/** The probability above which the judge says "worth trying". */
	threshold?: number;
	/** The question. Defaults to the one above. */
	prompt?: string;
}

/**
 * The verdict on one candidate.
 *
 * Never throws: a judge that cannot answer leaves the caller's answer
 * standing.
 */
export async function judgeMutation(
	opts: MutationDecisionOptions,
): Promise<MutationVerdict> {
	if (!opts.decider || opts.threshold === undefined) {
		return { keep: true, source: "no-judge" };
	}
	const state = opts.failure
		? `failure: ${opts.failure}\nchange:\n${opts.mutation}`
		: opts.mutation;
	let pYes: number;
	try {
		const answer = await opts.decider.noul(state, opts.prompt ?? MUTATION_QUESTION);
		pYes = answer.probabilities.yes;
	} catch {
		return { keep: true, source: "no-judge" };
	}
	return { keep: pYes >= opts.threshold, source: "judge", pYes };
}

/**
 * The judge, built once per process and only when it is first needed.
 *
 * `createDecider()` probes the machine for a backend, so a box with no local
 * model would pay for a probe it will not use. Building it here means the
 * cost is only paid on the path that asks a question.
 */
let _judge: Decider | null = null;
let _judgeTried = false;

export async function createMutationJudge(): Promise<Decider | null> {
	if (_judgeTried) return _judge;
	_judgeTried = true;
	try {
		const { createDecider } = await import("./index");
		_judge = createDecider();
	} catch {
		_judge = null;
	}
	return _judge;
}

export interface PrunedBatch {
	/** The candidates worth trying. */
	kept: string[];
	/** The candidates the judge says are not worth trying. */
	dropped: string[];
	/** The judge was asked. */
	judged: boolean;
}

/**
 * Prune a batch of candidates with the judge.
 *
 * Without a judge, or without a measured threshold, the batch comes back
 * untouched and `judged` is false - so a caller can tell "the judge said no"
 * from "the judge was not asked", which are different facts.
 */
export async function pruneCandidates(
	candidates: string[],
	opts: {
		failureOf?: (candidate: string) => string | undefined;
		decider?: Decider;
		threshold?: number;
	},
): Promise<PrunedBatch> {
	if (!opts.decider || opts.threshold === undefined) {
		return { kept: [...candidates], dropped: [], judged: false };
	}
	const kept: string[] = [];
	const dropped: string[] = [];
	for (const candidate of candidates) {
		const verdict = await judgeMutation({
			mutation: candidate,
			failure: opts.failureOf?.(candidate),
			decider: opts.decider,
			threshold: opts.threshold,
		});
		if (verdict.keep) kept.push(candidate);
		else dropped.push(candidate);
	}
	return { kept, dropped, judged: true };
}
