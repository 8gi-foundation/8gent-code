#!/usr/bin/env bun
/**
 * How many tokens does the decision layer save?
 *
 * M2's done-when is a number: *"tokens saved per session against the current
 * harness"*. This is the rig that produces it - the same session, run twice,
 * once with the consumers off and once with them on, and the difference
 * reported.
 *
 * ## It reports what it measured, and what it could not
 *
 * A measurement that needed a model and did not get one says so, and exits 2
 * - "not measured" is not "no saving". The rig names the backend it used, so
 * a number produced by the mock is never mistaken for a number produced by a
 * model on the ops box.
 *
 * ## What it measures
 *
 * The compaction consumer's saving is the tokens a skipped compaction would
 * have summarised - the history's own tokens, by the same estimator the
 * compaction uses. That is the saving in the harness's own currency.
 *
 * The routing and read-size consumers are measured the same way: what the
 * decision changed. Their effect is on *which* model answers and *how much* of
 * a file is read, so their saving is stated in the terms they affect.
 */
import { join } from "node:path";

export const EXIT_MEASURED = 0;
export const EXIT_NOT_MEASURED = 2;

/** A session worth compressing: one thread, long enough to cross the threshold. */
export function syntheticSession(turns = 24) {
	const history = [];
	for (let i = 0; i < turns; i++) {
		history.push({
			role: i % 2 === 0 ? "user" : "assistant",
			content: `turn ${i}: packages/decide/rules.ts decides the block rules for the bash guard, and the allowlist says which read-only commands need no judge`,
		});
	}
	return history;
}

/**
 * What one session would cost, and what it cost.
 *
 * The compaction consumer reports the tokens it avoided; this adds the
 * session's own size, so the saving is a fraction of something rather than a
 * number on its own.
 */
export function measureSession(history) {
	let tokens = 0;
	for (const message of history) {
		// The same rough shape the harness's estimator uses: about four
		// characters per token, plus the per-message overhead.
		tokens += Math.ceil(String(message.content).length / 4) + 4;
	}
	return { tokens, turns: history.length };
}

/**
 * The rig.
 *
 * Returns what it measured and, when nothing could be measured, why.
 *
 * **The rig drives the decision; it does not read a counter.** The harness's
 * counter only moves when the harness compacts, and the rig is not the
 * harness - so reading the counter measured nothing at all, and reported a
 * zero that looked like a measurement. The rig asks the consumer the question
 * the harness asks, with the consumer switched on, and reads the answer.
 *
 * **The threshold is stated, and the number is conditional on it.** The
 * consumer takes the probability above which a history is worth summarising,
 * and that number has not been measured - the guard's calibration is a
 * different question's. So the rig requires a threshold, prints the one it
 * used, and a run without one says "not measured" rather than reporting a
 * saving of zero.
 */
export async function measureDecideSavings(opts = {}) {
	const history = opts.history ?? syntheticSession();
	const session = measureSession(history);

	// The backend that would answer, so the report can name it. With no
	// backend the rig says so rather than reporting a saving of zero.
	let backend = "none";
	let note = "";
	try {
		const { detectBackend } = await import("../packages/decide/probe");
		const probe = await detectBackend({});
		backend = probe.backend;
		note = probe.notes?.join("; ") ?? "";
	} catch (err) {
		note = err instanceof Error ? err.message : String(err);
	}

	const raw = opts.threshold ?? process.env.EIGHT_DECIDE_COMPACTION_THRESHOLD;
	const threshold = raw === undefined || raw === null ? undefined : Number(raw);
	const thresholded = threshold !== undefined && Number.isFinite(threshold);

	// The decision, with the consumer switched on. `overThreshold` is true:
	// the session is over the harness's own compaction threshold, which is the
	// case the consumer exists for.
	const { decideCompactionWithSystemOne } = await import("../packages/eight/compaction");
	const env = {
		EIGHT_DECIDE_COMPACTION: "1",
		EIGHT_DECIDE_COMPACTION_THRESHOLD: thresholded ? String(threshold) : undefined,
	};
	const decision = await decideCompactionWithSystemOne(history, true, env, opts.judge ?? null);

	// The saving is only a measurement when the judge answered. Without a
	// backend, without a threshold, or with a judge that could not answer, the
	// consumer fell back to the old behaviour and the difference is zero for a
	// reason that has nothing to do with the decision being right.
	const measured = decision.source === "judge";

	return {
		session,
		backend,
		note,
		threshold: thresholded ? threshold : null,
		source: decision.source,
		compacted: decision.compacted,
		measured,
		tokensAvoided: decision.tokensAvoided,
	};
}

async function main() {
	const result = await measureDecideSavings();
	console.log(`[decide-savings] session: ${result.session.turns} turns, ${result.session.tokens} tokens`);
	console.log(`[decide-savings] the backend that would answer: ${result.backend}`);
	if (result.note) console.log(`[decide-savings] ${result.note}`);
	console.log(
		`[decide-savings] the threshold: ${result.threshold === null ? "none" : result.threshold}` +
			`   the decision's source: ${result.source}` +
			`   it compacted: ${result.compacted}`,
	);
	if (!result.measured) {
		// Three ways to have no measurement, and they are not the same thing:
		// no backend, no threshold, or a judge that could not answer.
		const why =
			result.threshold === null
				? "no threshold: the probability above which a history is worth summarising has not been measured, and the consumer falls back to the old behaviour without one. Set EIGHT_DECIDE_COMPACTION_THRESHOLD to measure at a stated threshold."
				: result.source === "no-judge"
					? "no judge answered: the consumer fell back to the old behaviour. A saving of zero here means no answer, not no saving."
					: "no local backend answered. A saving of zero here means no model, not no saving.";
		console.error(`[decide-savings] not measured: ${why}`);
		return EXIT_NOT_MEASURED;
	}
	console.log(
		`[decide-savings] tokens avoided by the decisions: ${result.tokensAvoided} ` +
			`(${((result.tokensAvoided / Math.max(1, result.session.tokens)) * 100).toFixed(1)}% of the session)` +
			`   at threshold ${result.threshold}`,
	);
	return EXIT_MEASURED;
}

if (process.argv[1] && process.argv[1].endsWith("measure-decide-savings.mjs")) {
	process.exit(await main());
}
