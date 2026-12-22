/**
 * The usage ledger: one place where every model call's cost is counted, so the number the
 * footer shows is computed from the calls that were actually made.
 *
 * Why this exists (pi 1.8.0 shipped `pi.appendUsage()` for the same reason): a session's
 * messages carry the main loop's usage and nothing else. A reviewer called by `--gate`, a
 * quick answer, or an agent that 8gent itself spawned all spend real money that no message
 * records - so a footer built from messages alone understates the bill and looks confident
 * while doing it.
 *
 * Two rules, and they are the whole module:
 *
 *  1. A MISSING PRICE IS NOT ZERO. If any call came back without a cost, the total is
 *     `undefined` and `unpriced` says how many. Printing "$0.00" for a call nobody priced is
 *     the same defect as an all-clear that was a sentence: a number computed from less than it
 *     claims.
 *  2. A BAD NUMBER IS REFUSED, NOT SUMMED. Negative or non-finite token counts throw at the
 *     boundary, because a NaN that reaches a total silently makes every later number wrong.
 */

export type Usage = {
	promptTokens?: number;
	completionTokens?: number;
	totalTokens?: number;
	/** Absent means "nobody priced this call" - not "free". */
	costUsd?: number;
};

export type LedgerTotals = {
	promptTokens: number;
	completionTokens: number;
	totalTokens: number;
	/** undefined when at least one call had no price. Never silently 0. */
	costUsd: number | undefined;
	/** How many recorded calls arrived without a price. */
	unpriced: number;
	/** How many carried one. */
	priced: number;
	calls: number;
	bySource: Record<string, { totalTokens: number; costUsd: number | undefined; calls: number }>;
};

type Entry = { source: string; usage: Usage };

function intOrZero(value: unknown, field: string): number {
	if (value === undefined || value === null) return 0;
	if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
		throw new Error(`usage: ${field} must be a finite non-negative number, got ${String(value)}`);
	}
	return Math.trunc(value);
}

export class UsageLedger {
	private entries: Entry[] = [];

	/** Record one call. `source` names where it came from: "agent", "review", "quick-answer". */
	record(source: string, usage: Usage): void {
		if (!source.trim()) throw new Error("usage: a source name is required - an unattributed call is an unexplained number");
		const cost = usage.costUsd;
		if (cost !== undefined && (typeof cost !== "number" || !Number.isFinite(cost) || cost < 0)) {
			throw new Error(`usage: costUsd must be a finite non-negative number, got ${String(cost)}`);
		}
		this.entries.push({
			source,
			usage: {
				promptTokens: intOrZero(usage.promptTokens, "promptTokens"),
				completionTokens: intOrZero(usage.completionTokens, "completionTokens"),
				totalTokens: intOrZero(usage.totalTokens, "totalTokens"),
				...(cost === undefined ? {} : { costUsd: cost }),
			},
		});
	}

	totals(): LedgerTotals {
		const bySource: LedgerTotals["bySource"] = {};
		let promptTokens = 0;
		let completionTokens = 0;
		let totalTokens = 0;
		let priced = 0;
		let costSum = 0;
		let unpriced = 0;

		for (const { source, usage } of this.entries) {
			promptTokens += usage.promptTokens ?? 0;
			completionTokens += usage.completionTokens ?? 0;
			totalTokens += usage.totalTokens ?? 0;

			const bucket = (bySource[source] ??= { totalTokens: 0, costUsd: 0, calls: 0 });
			bucket.calls += 1;
			bucket.totalTokens += usage.totalTokens ?? 0;

			if (usage.costUsd === undefined) {
				unpriced += 1;
				bucket.costUsd = undefined;
			} else {
				priced += 1;
				costSum += usage.costUsd;
				if (bucket.costUsd !== undefined) bucket.costUsd += usage.costUsd;
			}
		}

		return {
			promptTokens,
			completionTokens,
			totalTokens,
			// One unpriced call makes the whole total unknown: a lower bound presented as a
			// total is a lie with a decimal point on it.
			costUsd: unpriced > 0 ? undefined : priced > 0 ? costSum : undefined,
			unpriced,
			priced,
			calls: this.entries.length,
			bySource,
		};
	}

	/**
	 * The footer's sentence. Three cases and no fourth:
	 *   nothing recorded          -> ""      (say nothing; do not say $0.00)
	 *   recorded, none priced     -> "3 call(s), unpriced"
	 *   some or all priced        -> "$0.0123"   or   ">= $0.0120 (1 call unpriced)"
	 */
	static costLine(totals: LedgerTotals): string {
		if (totals.calls === 0) return "";
		const sum = Object.values(totals.bySource).reduce((n, b) => n + (b.costUsd ?? 0), 0);
		if (totals.priced === 0) return `${totals.unpriced} call(s), unpriced`;
		if (totals.costUsd !== undefined) return `$${totals.costUsd.toFixed(4)}`;
		return `>= $${sum.toFixed(4)} (${totals.unpriced} call(s) unpriced)`;
	}
}
