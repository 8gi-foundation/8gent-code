/**
 * Should this history be compacted?
 *
 * The token ratio says a compaction *may* be worth it. System One says whether
 * it is worth *summarising* - a history that is one thread about one file loses
 * nothing by being kept, and summarising it costs a model call and throws
 * detail away.
 *
 * ## No threshold decides anything until it has been measured
 *
 * The threshold is a parameter with no default. A caller that has not
 * calibrated one for its model gets the ratio's answer, exactly as before.
 * That is the whole rule: a threshold nobody measured is a guess, and a guess
 * that decides whether the context is compacted is not a guess worth taking.
 *
 * The decision can only ever make compaction *less* likely. The ratio is the
 * safety bound - the context window is a hard limit - so a decision that
 * skipped a compaction the ratio asked for is only taken when the ratio's
 * threshold leaves headroom, which it does by construction.
 */
import type { Decider } from "./index";

/** The question the judge is asked about a history. */
export const COMPACTION_QUESTION =
	"Is there anything in this history worth summarising, or is it all recent work that still fits?";

export interface CompactionVerdict {
	/** true = compact the history. */
	compact: boolean;
	/**
	 * Where the answer came from.
	 *
	 * `threshold` - the ratio said no, and the judge was not asked.
	 * `no-judge` - the ratio said yes and there was no judge, or no measured
	 * threshold: the ratio's answer stands.
	 * `judge` - the judge was asked, and its answer was used.
	 */
	source: "threshold" | "no-judge" | "judge";
	/** The probability the judge gave, when it was asked. */
	pYes?: number;
}

export interface CompactionDecisionOptions {
	/** true = the token ratio says a compaction may be worth it. */
	overThreshold: boolean;
	/** The state the judge sees. Never the whole history. */
	state: string;
	/**
	 * A judge. Without one the ratio decides.
	 *
	 * A judge that cannot answer is the same as no judge: the ratio decides,
	 * and the reason says so.
	 */
	decider?: Decider;
	/**
	 * The probability above which the judge says "worth summarising".
	 *
	 * There is no default on purpose. A caller that has not measured one for
	 * its model gets the ratio's answer.
	 */
	threshold?: number;
	/** The question. Defaults to the one above. */
	prompt?: string;
	/** How long to wait for the judge. */
	timeoutMs?: number;
}

/**
 * The decision.
 *
 * Never throws: a judge that is down, or that answers something unexpected,
 * leaves the ratio's answer standing.
 */
export async function decideCompaction(
	opts: CompactionDecisionOptions,
): Promise<CompactionVerdict> {
	if (!opts.overThreshold) return { compact: false, source: "threshold" };
	if (!opts.decider || opts.threshold === undefined) {
		return { compact: true, source: "no-judge" };
	}
	let pYes: number;
	try {
		const answer = await opts.decider.noul(opts.state, opts.prompt ?? COMPACTION_QUESTION);
		pYes = answer.probabilities.yes;
	} catch {
		// A judge that cannot answer is not a reason to change the behaviour.
		return { compact: true, source: "no-judge" };
	}
	const compact = pYes >= opts.threshold;
	return { compact, source: "judge", pYes };
}

/**
 * The state the judge sees for a history.
 *
 * The history is not sent: it is summarised into what a judge can weigh in
 * one pass - the roles, the tools, and the files that were touched. A judge
 * that reads the whole history is a judge that costs a model call proportional
 * to the history, which is the thing being avoided.
 */
export function compactionState(history: { role?: string; content?: unknown }[]): string {
	const roles: string[] = [];
	const tools = new Set<string>();
	let files = 0;
	for (const message of history.slice(-40)) {
		if (message.role) roles.push(message.role);
		const content = message.content;
		const text = typeof content === "string" ? content : "";
		for (const match of text.matchAll(/\b([\w./-]+\.(?:ts|tsx|js|md|json|yaml|yml))\b/g)) {
			tools.add(match[1]);
			files++;
		}
	}
	const kinds = [...tools].slice(0, 12);
	return [
		`turns: ${roles.length}`,
		`roles: ${[...new Set(roles)].join(", ")}`,
		`files touched: ${files} (${kinds.join(", ") || "none"})`,
	].join("\n");
}
