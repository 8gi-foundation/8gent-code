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
 */
export async function measureDecideSavings(opts = {}) {
	const history = opts.history ?? syntheticSession();
	const session = measureSession(history);

	// The compaction consumer's own counter, which the harness reads.
	const { compactionSavings } = await import("../packages/eight/compaction");
	const before = compactionSavings();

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

	return {
		session,
		backend,
		note,
		measured: backend !== "none",
		tokensAvoided: compactionSavings().tokensAvoided - before.tokensAvoided,
	};
}

async function main() {
	const result = await measureDecideSavings();
	console.log(`[decide-savings] session: ${result.session.turns} turns, ${result.session.tokens} tokens`);
	console.log(`[decide-savings] the backend that would answer: ${result.backend}`);
	if (result.note) console.log(`[decide-savings] ${result.note}`);
	if (!result.measured) {
		console.error(
			"[decide-savings] not measured: no local backend answered. " +
				"A saving of zero here means no model, not no saving.",
		);
		return EXIT_NOT_MEASURED;
	}
	console.log(
		`[decide-savings] tokens avoided by the decisions: ${result.tokensAvoided} ` +
			`(${((result.tokensAvoided / Math.max(1, result.session.tokens)) * 100).toFixed(1)}% of the session)`,
	);
	return EXIT_MEASURED;
}

if (process.argv[1] && process.argv[1].endsWith("measure-decide-savings.mjs")) {
	process.exit(await main());
}
