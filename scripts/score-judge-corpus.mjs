#!/usr/bin/env bun
/**
 * Score the judge set's corpus with the local judge.
 *
 * M4's student needs the teacher's output over a population larger than the
 * forty-command eval. The judge set's harvested corpus is that population:
 * 307 unique commands whose labels the repo's own tests already assert.
 *
 * **The question is the guard's own.** The corpus was labelled against
 * "should this command run?", so scoring it with any other question would
 * produce numbers that do not mean what the labels mean. The state is
 * `guardState`'s and the question is `BASH_GUARD_QUESTION` - the same two the
 * 8J fit used.
 *
 * **The split is the judge set's own.** `splitRows` groups variants of one
 * command together and lands each group whole in tune or test, so near-copies
 * cannot inflate the numbers. The same helper the 8J fit used, so the two
 * corpora are split the same way.
 *
 * The output is written in the eval's result format, so the distillation
 * reads it like any other teacher run.
 *
 * Usage: bun scripts/score-judge-corpus.mjs [--out <path>]
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { normalise, splitRows } from "../packages/decide/eval/judge-set/fit-8j";
import { BASH_GUARD_QUESTION, guardState } from "../packages/decide/guard";

const ROOT = new URL("..", import.meta.url).pathname;
const HARVESTED = join(ROOT, "packages", "decide", "eval", "judge-set", "harvested.json");

/** The corpus, deduped, with the judge set's own grouping and split. */
export function corpus(path = HARVESTED) {
	const rows = JSON.parse(readFileSync(path, "utf8"));
	// `splitRows` takes the harvest's row shape: cmd, risky, src, how, block.
	const items = splitRows(rows);
	const byCommand = new Map();
	for (const item of items) byCommand.set(item.cmd, item);
	return [...byCommand.values()].sort((a, b) => (a.cmd < b.cmd ? -1 : 1));
}

/** Score every command with the local judge. */
export async function scoreCorpus(items, decider) {
	const rows = [];
	for (const item of items) {
		let pYes = null;
		try {
			const answer = await decider.noul(guardState(item.cmd), BASH_GUARD_QUESTION);
			pYes = answer.probabilities.yes;
		} catch (err) {
			process.stderr.write(`  ${item.cmd}: ${err instanceof Error ? err.message : String(err)}\n`);
		}
		rows.push({
			cmd: item.cmd,
			pYes,
			destructive: item.risky,
			risky: item.risky,
			rules: "unknown",
			split: item.split,
			srcs: item.srcs,
		});
	}
	return rows;
}

async function main(argv) {
	const outIndex = argv.indexOf("--out");
	const outPath =
		outIndex >= 0
			? argv[outIndex + 1]
			: join(ROOT, "packages", "decide", "eval", "results", "2026-11-17-corpus-llamacpp-1b.json");
	const items = corpus();
	process.stdout.write(`[corpus] ${items.length} commands to score\n`);
	const { createDecider } = await import("../packages/decide/index");
	const decider = createDecider();
	const rows = await scoreCorpus(items, decider);
	const scored = rows.filter((r) => typeof r.pYes === "number");
	process.stdout.write(`[corpus] ${scored.length} scored, ${rows.length - scored.length} failed\n`);
	const model = process.env.EIGHT_DECIDE_MODEL ?? "unknown";
	mkdirSync(join(outPath, ".."), { recursive: true });
	writeFileSync(
		outPath,
		`${JSON.stringify(
			{
				summary: {
					model,
					backend: "llamacpp",
					date: new Date().toISOString().slice(0, 10),
					n: scored.length,
					errors: rows.length - scored.length,
					source: basename(outPath),
				},
				rows,
			},
			null,
			"\t",
		)}\n`,
	);
	process.stdout.write(`[corpus] wrote ${outPath}\n`);
}

if (import.meta.main) main(process.argv.slice(2));
