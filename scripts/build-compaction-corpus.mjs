#!/usr/bin/env bun
/**
 * Build the corpus the compaction's threshold needs.
 *
 * The compaction decision has three pieces and two of them are landed: the
 * question (the compaction's own), the state (the roles, the tools and the
 * files, never the whole history), and the judge (the local 1B one). What is
 * missing is the population and the label.
 *
 * **The harness's own behaviour marks the population; a judgement is the
 * label.** The harness compacts a history when its used fraction of the
 * context window reaches `1 - threshold` - 0.75 of 32768 tokens by default -
 * and that rule is how the two kinds of history are found. It is *not* the
 * answer to "is this history worth summarising?": a history can be long and
 * full of work worth keeping. So the corpus says which label it carries - the
 * harness's rule, or a judgement about the work (`--judgements <file>`) - and
 * a threshold is only ever fitted on the judgement.
 *
 * **The population is built from the sessions the harness wrote.** Each one is
 * too short to be a compaction candidate - the median is one message and
 * fourteen tokens - but a session is a slice of a longer thread, and joining
 * sessions gives histories of the size a compaction is actually asked about.
 *
 * Both kinds are wanted: histories that fill the window (the ratio says
 * compact) and histories that do not (the ratio says leave it alone). The
 * second kind is the harder half - a history that is short is not evidence of
 * anything, and a history that is long but all recent work is exactly the
 * case the judge exists to catch.
 *
 * Usage: bun scripts/build-compaction-corpus.mjs [--sessions <dir>] [--out <path>]
 *
 * **The sessions directory is a flag because the population is a choice.**
 * The harness's own sessions on this box are its test runs - the median is
 * one message - so they give four histories of the size a compaction is
 * asked about. The seat's own working sessions give many more, and they are
 * the real thing: work that actually happened. The rows written are
 * aggregates, never the messages themselves, so the file is safe to keep.
 */
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { estimateMessageTokens } from "../packages/eight/compaction";

const ROOT = new URL("..", import.meta.url).pathname;

/** The window the harness uses when the model does not say: 32768. */
export const CONTEXT_WINDOW = 32768;
/** The harness compacts at 75% of the window. */
export const COMPACT_AT = 0.75;
/**
 * Where the second kind of history is joined: below the compaction
 * threshold, so the history is long but does not fill the window.
 */
export const UNDER_JOIN_AT = 0.6;

/** Every session's messages, in order. */
export function readSessions(dir) {
	let names = [];
	try {
		names = readdirSync(dir)
			.filter((n) => n.endsWith(".jsonl"))
			.sort();
	} catch {
		return [];
	}
	const sessions = [];
	for (const name of names) {
		const messages = [];
		let lines = [];
		try {
			lines = readFileSync(join(dir, name), "utf8").split("\n");
		} catch {
			continue;
		}
		for (const line of lines) {
			if (!line.trim()) continue;
			let entry;
			try {
				entry = JSON.parse(line);
			} catch {
				continue;
			}
			const message = entry?.message;
			if (entry.type === "tool_result") {
				// A tool result is part of the model's context, and it is most
				// of what fills it. The compaction marks these by content
				// starting with "[tool_result]" and drops them from the older
				// part of a history, so they are messages like any other.
				//
				// Without them a history is the prose alone - a fraction of the
				// window - and the label, which is the harness's own answer
				// about that history, is wrong for every row.
				const result = entry.result;
				if (typeof result === "string" && result) {
					messages.push({ role: "tool", content: `[tool_result] ${result}` });
				}
				continue;
			}
			if (!message || typeof message !== "object") continue;
			if (entry.type !== "user_message" && entry.type !== "assistant_message") continue;
			const content =
				typeof message.content === "string"
					? message.content
					: Array.isArray(message.content)
						? message.content
								.map((part) => (typeof part?.text === "string" ? part.text : ""))
								.join(" ")
						: "";
			if (!content) continue;
			messages.push({ role: message.role ?? entry.type, content });
		}
		if (messages.length > 0) sessions.push({ id: name.replace(/\.jsonl$/, ""), messages });
	}
	return sessions;
}

/**
 * Join sessions into histories of a given size.
 *
 * The sessions are taken in order and packed into histories of at least
 * `target` tokens, so each history is a run of real work rather than a
 * repetition of one message. A history that reaches the target is "over the
 * threshold" by the harness's own rule; one that does not is the other kind.
 */
export function buildHistories(sessions, target = Math.floor(CONTEXT_WINDOW * COMPACT_AT)) {
	const histories = [];
	let current = [];
	let currentTokens = 0;
	// Round robin over the sessions, so each history mixes many of them and its
	// last messages - the ones the judge sees - come from different work.
	//
	// Packing the sessions in order made every history's tail the same session,
	// and so every state the same, and so every answer the same: four
	// histories the judge could not tell apart, and a threshold that could not
	// be fitted on them. The states are what the judge reads, so the histories
	// have to differ there.
	const queues = sessions.map((s) => s.messages.slice());
	let more = true;
	while (more) {
		more = false;
		for (const queue of queues) {
			const message = queue.shift();
			if (message === undefined) continue;
			more = true;
			current.push(message);
			currentTokens += estimateMessageTokens([message]);
			if (currentTokens >= target) {
				histories.push({ messages: current, tokens: currentTokens });
				current = [];
				currentTokens = 0;
			}
		}
	}
	// The tail is the short kind: a history that does not fill the window.
	if (current.length > 0) histories.push({ messages: current, tokens: currentTokens });
	return histories;
}

/** The harness's own answer for a history: over the threshold or not. */
export function overThreshold(history) {
	return history.tokens >= CONTEXT_WINDOW * COMPACT_AT;
}

/**
 * The judgements about the work, if there are any.
 *
 * **The label has to answer the question, and only a judgement does.** The
 * question is "is this history worth summarising?" and the harness's own
 * behaviour - the history filling 75% of the window - is a proxy for it: a
 * history can be long and full of work worth keeping, or short and full of
 * work worth summarising. So the harness's rule stays as the population's
 * marker, and the label a threshold is fitted on comes from a judgement about
 * the work.
 *
 * The file is `{ "by": "<who judged>", "date": "<when>", "labels": { "<history id>": true|false } }`.
 * A history with no entry is simply not judged, and the fit leaves it out.
 */
export function readJudgements(path) {
	if (!path) return null;
	let doc;
	try {
		doc = JSON.parse(readFileSync(path, "utf8"));
	} catch (err) {
		throw new Error(
			`the judgements file cannot be read: ${err instanceof Error ? err.message : String(err)}`,
		);
	}
	const labels = doc?.labels;
	if (!labels || typeof labels !== "object" || Array.isArray(labels)) {
		throw new Error("the judgements file has no `labels` map");
	}
	return {
		by: typeof doc.by === "string" ? doc.by : "unknown",
		date: typeof doc.date === "string" ? doc.date : null,
		file: basename(path),
		labels,
	};
}

/** The label a corpus carries: a judgement, or the harness's own rule. */
export function labelFor(judgements) {
	if (!judgements) {
		return {
			column: "overThreshold",
			kind: "proxy",
			source: "harness-compaction",
			question: "the harness compacts when the history fills 75% of the window",
		};
	}
	return {
		column: "worthSummarising",
		kind: "judgement",
		by: judgements.by,
		date: judgements.date,
		file: judgements.file,
		question: "is this history worth summarising?",
	};
}

async function main(argv) {
	const outIndex = argv.indexOf("--out");
	const outPath =
		outIndex >= 0
			? argv[outIndex + 1]
			: join(ROOT, "packages", "decide", "eval", "results", "2026-11-17-compaction-corpus-1b.json");
	const dirIndex = argv.indexOf("--sessions");
	const dir = dirIndex >= 0 ? argv[dirIndex + 1] : join(homedir(), ".8gent", "sessions");
	const judgementsIndex = argv.indexOf("--judgements");
	const judgementsPath = judgementsIndex >= 0 ? argv[judgementsIndex + 1] : null;
	let judgements = null;
	if (judgementsPath) {
		judgements = readJudgements(judgementsPath);
		process.stdout.write(
			`[corpus] the judgements: ${judgements.by} (${Object.keys(judgements.labels).length} histories)\n`,
		);
	}
	const sessions = readSessions(dir);
	process.stdout.write(`[corpus] ${sessions.length} sessions\n`);
	if (sessions.length === 0) {
		process.stderr.write("[corpus] no sessions found\n");
		process.exitCode = 5;
		return;
	}
	// Both kinds are wanted: histories that fill the window, and histories
	// that do not. A join at the compaction threshold gives the first kind
	// and one leftover; the second kind needs its own join, below the
	// threshold, or the fit turns on a single row and says nothing.
	const histories = [
		...buildHistories(sessions),
		...buildHistories(sessions, Math.floor(CONTEXT_WINDOW * UNDER_JOIN_AT)),
	];
	const over = histories.filter((h) => overThreshold(h));
	process.stdout.write(
		`[corpus] ${histories.length} histories: ${over.length} over the threshold, ${histories.length - over.length} under\n`,
	);
	const rows = [];
	for (const [index, history] of histories.entries()) {
		let pYes = null;
		try {
			const { createDecider } = await import("../packages/decide/index");
			const { COMPACTION_QUESTION, compactionState } = await import(
				"../packages/decide/compaction"
			);
			const decider = createDecider();
			const answer = await decider.noul(compactionState(history.messages), COMPACTION_QUESTION);
			pYes = answer.probabilities.yes;
		} catch (err) {
			process.stderr.write(`  ${err instanceof Error ? err.message : String(err)}\n`);
		}
		// The history's id is what a judgement is written against, so the
		// judgement file and the corpus can be read together.
		const id = `h${index}`;
		const judged = judgements ? judgements.labels[id] : undefined;
		rows.push({
			id,
			messages: history.messages.length,
			tokens: history.tokens,
			overThreshold: overThreshold(history),
			worthSummarising: typeof judged === "boolean" ? judged : null,
			pYes,
		});
	}
	const judgedCount = rows.filter((r) => r.worthSummarising !== null).length;
	if (judgements) {
		process.stdout.write(`[corpus] ${judgedCount} of ${rows.length} histories judged\n`);
	}
	mkdirSync(join(outPath, ".."), { recursive: true });
	writeFileSync(
		outPath,
		`${JSON.stringify(
			{
				summary: {
					model: process.env.EIGHT_DECIDE_MODEL ?? "unknown",
					backend: "llamacpp",
					date: new Date().toISOString().slice(0, 10),
					n: rows.length,
					overThreshold: over.length,
					contextWindow: CONTEXT_WINDOW,
					compactAt: COMPACT_AT,
					label: labelFor(judgements),
					source: "the harness's own sessions, joined into histories",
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
