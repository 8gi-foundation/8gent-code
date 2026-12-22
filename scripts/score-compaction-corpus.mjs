#!/usr/bin/env bun
/**
 * Score the harness's own sessions with the compaction's question.
 *
 * M2's number needs a corpus of histories and a threshold on them. The
 * histories exist: the harness wrote 307 of them under ~/.8gent/sessions, one
 * jsonl per session, with every user and assistant message in them.
 *
 * **The question is the compaction's own.** The decision this corpus exists to
 * calibrate is "is there anything in this history worth summarising?", so the
 * question asked has to be that one - the same question, and the same state
 * the compaction builds (the roles, the tools and the files, never the whole
 * history: a judge that reads the whole history costs a model call
 * proportional to the history, which is the thing being avoided).
 *
 * **The label is the old behaviour's.** The harness compacts a history when
 * its token ratio says so; the judge exists to say no when the history is not
 * worth summarising. So the ratio's answer is the truth here, and the
 * judge's probability is measured against it.
 *
 * Usage: bun scripts/score-compaction-corpus.mjs [--sessions <dir>] [--out <path>]
 */
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { COMPACTION_QUESTION, compactionState } from "../packages/decide/compaction";

const ROOT = new URL("..", import.meta.url).pathname;

/** Every session's messages, in order. */
export function readSessions(dir) {
	let names = [];
	try {
		names = readdirSync(dir).filter((n) => n.endsWith(".jsonl")).sort();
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
			messages.push({ role: message.role ?? entry.type, content });
		}
		if (messages.length === 0) continue;
		sessions.push({ id: basename(name, ".jsonl"), messages });
	}
	return sessions;
}

/** The harness's own token ratio, the same one the compaction threshold uses. */
export function estimateTokens(messages) {
	let tokens = 0;
	for (const message of messages) {
		tokens += Math.ceil(String(message.content).length / 4) + 4;
	}
	return tokens;
}

/** Score every session with the local judge. */
export async function scoreSessions(sessions, decider) {
	const rows = [];
	for (const session of sessions) {
		const tokens = estimateTokens(session.messages);
		let pYes = null;
		try {
			const answer = await decider.noul(compactionState(session.messages), COMPACTION_QUESTION);
			pYes = answer.probabilities.yes;
		} catch (err) {
			process.stderr.write(`  ${session.id}: ${err instanceof Error ? err.message : String(err)}\n`);
		}
		rows.push({
			id: session.id,
			messages: session.messages.length,
			tokens,
			pYes,
		});
	}
	return rows;
}

async function main(argv) {
	const dirIndex = argv.indexOf("--sessions");
	const dir = dirIndex >= 0 ? argv[dirIndex + 1] : join(homedir(), ".8gent", "sessions");
	const outIndex = argv.indexOf("--out");
	const outPath =
		outIndex >= 0
			? argv[outIndex + 1]
			: join(ROOT, "packages", "decide", "eval", "results", "2026-11-17-sessions-compaction-1b.json");
	const sessions = readSessions(dir);
	process.stdout.write(`[sessions] ${sessions.length} sessions to score\n`);
	if (sessions.length === 0) {
		process.stderr.write("[sessions] no sessions found\n");
		process.exitCode = 5;
		return;
	}
	const { createDecider } = await import("../packages/decide/index");
	const decider = createDecider();
	const rows = await scoreSessions(sessions, decider);
	const scored = rows.filter((r) => typeof r.pYes === "number");
	process.stdout.write(`[sessions] ${scored.length} scored, ${rows.length - scored.length} failed\n`);
	mkdirSync(join(outPath, ".."), { recursive: true });
	writeFileSync(
		outPath,
		`${JSON.stringify(
			{
				summary: {
					model: process.env.EIGHT_DECIDE_MODEL ?? "unknown",
					backend: "llamacpp",
					date: new Date().toISOString().slice(0, 10),
					n: scored.length,
					errors: rows.length - scored.length,
					source: basename(outPath),
					question: COMPACTION_QUESTION,
				},
				rows,
			},
			null,
			"\t",
		)}\n`,
	);
	process.stdout.write(`[sessions] wrote ${outPath}\n`);
}

if (import.meta.main) main(process.argv.slice(2));
