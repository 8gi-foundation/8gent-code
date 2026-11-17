/**
 * Sweep the compaction threshold over the corpus and report what the
 * decisions save.
 *
 * The saving is the tokens of the compactions the judge *skips*: a history
 * the judge says is not worth summarising keeps its tokens. The rig measures
 * one history at a time, so this reads the corpus, hands the long histories
 * to the rig, and prints the number at each threshold.
 *
 * The number is conditional on the threshold - the rig says so, and it is
 * true: the consumer takes the probability above which a history is worth
 * summarising, and that probability has not been measured.
 *
 * The judge answers through the local llama.cpp path, which needs a model in
 * ~/.8gent/models/decide. The corpus is private material: it is ignored and
 * untracked, and this script never writes it.
 *
 * Usage: bun scripts/measure-corpus-savings.ts [threshold, threshold, ...]
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { measureDecideSavings } from "./measure-decide-savings.mjs";

interface CorpusRow {
	sessionId: string;
	messages: Array<{ role: string; content: string }>;
	turns: number;
	tokens: number;
}

const LONG = 24500; // 0.75 of the 32768-token window, the compaction threshold

export async function sweep(
	rows: CorpusRow[],
	thresholds: number[],
	longest = 5,
): Promise<Array<{ threshold: number; measured: number; skipped: number; avoided: number }>> {
	const long = rows
		.filter((r) => r.tokens >= LONG)
		.sort((a, b) => b.tokens - a.tokens)
		.slice(0, longest);
	const out = [];
	for (const threshold of thresholds) {
		let measured = 0;
		let skipped = 0;
		let avoided = 0;
		for (const row of long) {
			const result = await measureDecideSavings({ history: row.messages, threshold });
			if (result.measured) measured++;
			if (!result.compacted) {
				skipped++;
				avoided += result.tokensAvoided;
			}
		}
		out.push({ threshold, measured, skipped, avoided });
	}
	return out;
}

async function main(): Promise<void> {
	const corpus = join(process.cwd(), "records/conversations.jsonl");
	if (!existsSync(corpus)) {
		console.log(`  no corpus at ${corpus} - build it with: bun scripts/build-corpus.ts`);
		process.exit(1);
	}
	const rows = readFileSync(corpus, "utf-8")
		.split("\n")
		.filter(Boolean)
		.map((l) => JSON.parse(l) as CorpusRow);
	const thresholds = process.argv.slice(2).map(Number);
	const asked = thresholds.length ? thresholds : [0.5, 0.7, 0.9];
	console.log(
		`corpus: ${rows.length} histories (${rows.filter((r) => r.tokens >= LONG).length} long)`,
	);
	for (const r of await sweep(rows, asked)) {
		console.log(
			`threshold ${r.threshold}: ${r.measured} measured, ${r.skipped} compaction(s) skipped, ` +
				`${r.avoided} tokens avoided`,
		);
	}
}

if (import.meta.main) await main();
