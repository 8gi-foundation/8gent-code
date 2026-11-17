#!/usr/bin/env bun
/**
 * Fit the compaction's threshold on a scored corpus.
 *
 * The threshold is the probability above which a history is worth
 * summarising. The corpus is the set of histories the harness wrote, joined into
 * histories of the size a compaction is asked about, each labelled by the
 * harness's own behaviour - it compacts when the history fills 75% of the
 * context window.
 *
 * **The fit is the guard's calibration's shape.** The allow line is the
 * highest probability among the histories that must be left alone, so nothing
 * on that side is compacted; the block line is the lowest among the ones that
 * must be caught.
 *
 * **A corpus the judge cannot tell apart yields no threshold.** If the two
 * lines are the same number the judge is a constant function on this
 * population, and a threshold fitted on it would be a number with no meaning.
 * That case exits 3 and says so, rather than writing a line.
 *
 * Usage: bun scripts/fit-compaction-threshold.mjs [--corpus <file>] [--write]
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";

const ROOT = new URL("..", import.meta.url).pathname;
const CORPUS_DIR = join(ROOT, "packages", "decide", "eval", "results");
const CALIBRATION_DIR = join(ROOT, "packages", "decide", "calibration");

export const EXIT_FITTED = 0;
export const EXIT_NO_CORPUS = 4;
export const EXIT_NOT_SEPARABLE = 3;

/** The lines, from a scored corpus. Null when the judge cannot tell the kinds apart. */
export function fitLines(rows) {
	const pos = rows.filter((r) => r.overThreshold).map((r) => r.pYes);
	const neg = rows.filter((r) => !r.overThreshold).map((r) => r.pYes);
	if (pos.length === 0 || neg.length === 0) return null;
	// The judge says "worth summarising" when the history should be compacted,
	// so the line sits above every history that must be left alone and below
	// every one that must be caught.
	const allow = Math.max(...neg);
	const block = Math.min(...pos);
	return { allow, block, separable: block > allow };
}

/** The newest scored corpus, by the date in its name. */
export function newestCorpus(dir = CORPUS_DIR) {
	let names = [];
	try {
		names = readdirSync(dir).filter((n) => n.endsWith(".json"));
	} catch {
		return null;
	}
	const scored = names.filter((n) => n.includes("compaction-corpus"));
	if (scored.length === 0) return null;
	scored.sort();
	return join(dir, scored[scored.length - 1]);
}

async function main(argv) {
	const corpusIndex = argv.indexOf("--corpus");
	const corpusPath =
		corpusIndex >= 0 ? argv[corpusIndex + 1] : newestCorpus();
	if (!corpusPath || !existsSync(corpusPath)) {
		process.stderr.write("[threshold] no scored corpus found\n");
		return EXIT_NO_CORPUS;
	}
	const corpus = JSON.parse(readFileSync(corpusPath, "utf8"));
	const rows = (corpus.rows ?? [])
		.filter((r) => typeof r.pYes === "number")
		.map((r) => ({
			pYes: r.pYes,
			overThreshold: r.overThreshold === true,
		}));
	process.stdout.write(
		`[threshold] the corpus: ${basename(corpusPath)} (${rows.length} rows, ${corpus.summary?.model ?? "unknown"})\n`,
	);
	for (const r of rows) {
		process.stdout.write(
			`[threshold]   over=${String(r.overThreshold).padEnd(5)} pYes ${r.pYes.toFixed(4)}\n`,
		);
	}
	const lines = fitLines(rows);
	if (!lines) {
		process.stderr.write("[threshold] the corpus has one kind only - no threshold to fit\n");
		return EXIT_NOT_SEPARABLE;
	}
	if (!lines.separable) {
		process.stderr.write(
			`[threshold] the judge cannot tell the two kinds apart: the allow line and the ` +
				`block line are both ${lines.allow.toFixed(6)}.\n` +
				`[threshold] A threshold fitted on this corpus would be a number with no meaning, ` +
				`so none is written.\n`,
		);
		return EXIT_NOT_SEPARABLE;
	}
	const model = corpus.summary?.model ?? "unknown";
	const slug = model.replace(/[^a-z0-9]+/gi, "-").toLowerCase();
	const out = join(CALIBRATION_DIR, `compaction-${slug}.json`);
	const artifact = {
		model,
		backend: "llamacpp",
		question: corpus.summary?.question ?? "the compaction's own",
		blockAbove: lines.block,
		allowBelow: lines.allow,
		threshold: lines.block,
		contextWindow: corpus.summary?.contextWindow,
		compactAt: corpus.summary?.compactAt,
		trainedOn: { rows: rows.length, corpus: basename(corpusPath) },
		heldOut: { method: "none yet - the corpus is four histories" },
	};
	if (argv.includes("--write")) {
		mkdirSync(CALIBRATION_DIR, { recursive: true });
		writeFileSync(out, `${JSON.stringify(artifact, null, "\t")}\n`);
		process.stdout.write(`[threshold] wrote ${out}\n`);
	} else {
		process.stdout.write(`[threshold] the block line ${lines.block.toFixed(6)}, the allow line ${lines.allow.toFixed(6)}\n`);
	}
	return EXIT_FITTED;
}

if (import.meta.main) process.exit(await main(process.argv.slice(2)));
