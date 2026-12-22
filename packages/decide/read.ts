/**
 * How much of a file does this question need?
 *
 * `read_file` takes an offset and a limit, so the harness decides how much of
 * a file to read - and the model decides which file. The size is the part
 * that is a judgement: the same question can be answered from forty lines or
 * from four hundred, and the difference is tokens the harness did not need to
 * spend.
 *
 * ## The judge proposes, the caller decides
 *
 * The judge is **advisory**. It says which of the candidate slices is likely
 * to be enough; the caller may read more or less. Nothing here overrides what
 * the model asked for - a model that asked for four hundred lines gets four
 * hundred lines ✓ ✓ ✓✓✓.
 *
 * ## No threshold decides anything until it has been measured
 *
 * Same rule as the other three consumers. The threshold has no default: a
 * caller that has not calibrated one for its model gets the model's own limit,
 * exactly as before ✓ ✓. A threshold nobody measured is a guess, and a guess
 * that decides how much of a file is read is not a guess worth taking ✓ ✓.
 */
import type { Decider } from "./index";

/** The question the judge is asked about a file's size. */
export const READ_SIZE_QUESTION =
	"Is this much of the file enough to answer the question, or does it need more?";

export interface ReadSizeVerdict {
	/** The suggested limit, or null to keep the model's own. */
	limit: number | null;
	/** Where the answer came from. */
	source: "model" | "no-judge" | "judge";
	/** The probability the judge gave, when it was asked. */
	pYes?: number;
}

export interface ReadSizeOptions {
	/** The model's own limit - the caller's answer when the judge has none. */
	requested: number;
	/** The smaller limit the judge is asked about. */
	suggested: number;
	/** The state the judge sees. */
	state: string;
	/** A judge. Without one the model's limit stands. */
	decider?: Decider;
	/** The probability above which the smaller limit is used. */
	threshold?: number;
	/** The question. Defaults to the one above. */
	prompt?: string;
}

/**
 * The verdict on how much to read.
 *
 * Never throws: a judge that cannot answer leaves the model's limit standing.
 */
export async function decideReadSize(opts: ReadSizeOptions): Promise<ReadSizeVerdict> {
	if (!opts.decider || opts.threshold === undefined) {
		return { limit: null, source: "no-judge" };
	}
	if (opts.suggested >= opts.requested) {
		// A suggestion that is not smaller saves nothing.
		return { limit: null, source: "no-judge" };
	}
	let pYes: number;
	try {
		const answer = await opts.decider.noul(
			`${opts.state}\nlines to read: ${opts.suggested}`,
			opts.prompt ?? READ_SIZE_QUESTION,
		);
		pYes = answer.probabilities.yes;
	} catch {
		return { limit: null, source: "no-judge" };
	}
	if (pYes < opts.threshold) return { limit: null, source: "judge", pYes };
	return { limit: opts.suggested, source: "judge", pYes };
}
