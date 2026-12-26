/**
 * Build the corpus of long histories the compaction measurement needs.
 *
 * The estate's record says no corpus exists: records/conversations.jsonl is
 * empty, and the sessions on this box are the harness's own test runs. The
 * seat's real sessions live on the Windows machine, in ~/.8gent/sessions.
 *
 * What a history is, taken from the code rather than assumed:
 * - packages/eight/compaction.ts drops tool results from the older part of a
 *   history and finds them by content starting with "[tool_result]", so a
 *   tool result is a message whose content begins with that marker.
 * - packages/eight/compaction.ts estimates a message at about four characters
 *   per token, plus four per message - the same estimator the rig uses.
 *
 * So a thread is the user's turns, the assistant's replies and the tool
 * results between them, marked the way the compaction marks them, sliced at
 * the compaction threshold. Both kinds are kept - the long ones and the short
 * ones - because a corpus with one kind cannot say which threshold is right.
 *
 * The corpus is the seat's private working material: it is measured on this
 * box and never committed. The file is ignored and untracked.
 *
 * Usage: bun scripts/build-corpus.ts [sessionsDir] [outFile]
 */
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";

/** The marker the compaction uses, read from the code rather than typed here. */
export function readMarker(): string {
	const src = join(process.cwd(), "packages/eight/compaction.ts");
	const text = readFileSync(src, "utf-8");
	const m = text.match(/startsWith\(\s*"(\[tool_result\])"/);
	return m?.[1] ?? "[tool_result]";
}

/** The rig's own estimator: about four characters per token, plus overhead. */
export function tokens(messages: Array<{ content: unknown }>): number {
	let total = 0;
	for (const m of messages) total += Math.ceil(String(m.content).length / 4) + 4;
	return total;
}

export interface Message {
	role: string;
	content: string;
}

/** The message-shaped history of one session: user turns, replies, tool results. */
export function sessionHistory(path: string, marker: string): Message[] {
	const history: Message[] = [];
	for (const line of readFileSync(path, "utf-8").split("\n")) {
		if (!line.trim()) continue;
		let d: Record<string, unknown>;
		try {
			d = JSON.parse(line);
		} catch {
			continue;
		}
		const type = d.type;
		if (type === "user_message") {
			const msg = (d.message ?? {}) as { content?: unknown };
			let content = msg.content;
			if (Array.isArray(content)) {
				content = content
					.filter((p): p is { text?: string } => typeof p === "object" && p !== null)
					.map((p) => p.text ?? "")
					.join(" ");
			}
			if (content) history.push({ role: "user", content: String(content) });
		} else if (type === "step_finish") {
			const text = d.text;
			if (text) history.push({ role: "assistant", content: String(text) });
		} else if (type === "tool_result") {
			const result = d.result;
			if (typeof result === "string" && result) {
				history.push({ role: "tool", content: `${marker} ${result}` });
			}
		}
	}
	return history;
}

/** Threads: consecutive messages up to the threshold, then the next thread. */
export function sliceThreads(history: Message[], target: number): Message[][] {
	const out: Message[][] = [];
	let current: Message[] = [];
	let size = 0;
	for (const m of history) {
		current.push(m);
		size += Math.ceil(String(m.content).length / 4) + 4;
		if (size >= target) {
			out.push(current);
			current = [];
			size = 0;
		}
	}
	if (current.length) out.push(current);
	return out;
}

export async function main(): Promise<void> {
	const sessionsDir = process.argv[2] ?? join(homedir(), ".8gent", "sessions");
	const outFile = process.argv[3] ?? join(process.cwd(), "records/conversations.jsonl");
	const target = 24500; // 0.75 of the 32768-token window
	const marker = readMarker();
	console.log(`  the marker the compaction uses: ${JSON.stringify(marker)}`);

	if (!existsSync(sessionsDir)) {
		console.log(`  no sessions directory at ${sessionsDir}`);
		process.exit(1);
	}
	const files = readdirSync(sessionsDir)
		.filter((f) => f.endsWith(".jsonl"))
		.map((f) => join(sessionsDir, f));

	const long: string[] = [];
	const short: string[] = [];
	for (const path of files) {
		let history: Message[];
		try {
			history = sessionHistory(path, marker);
		} catch {
			continue;
		}
		if (!history.length) continue;
		for (const thread of sliceThreads(history, target)) {
			const row = JSON.stringify({
				sessionId: basename(path).replace(/\.jsonl$/, ""),
				messages: thread,
				turns: thread.length,
				tokens: tokens(thread),
			});
			if (tokens(thread) >= target) long.push(row);
			else if (thread.length >= 4) short.push(row);
		}
	}
	writeFileSync(outFile, `${[...long, ...short].join("\n")}\n`);
	const lo = long.map((r) => JSON.parse(r).tokens as number).sort((a, b) => a - b);
	const sh = short.map((r) => JSON.parse(r).tokens as number).sort((a, b) => a - b);
	console.log(`  sessions read: ${files.length}`);
	console.log(`  long threads (>= ${target} tokens): ${long.length}`);
	if (lo.length)
		console.log(`    tokens min ${lo[0]}  median ${lo[lo.length >> 1]}  max ${lo[lo.length - 1]}`);
	console.log(`  short threads (4+ turns, below it): ${short.length}`);
	if (sh.length)
		console.log(`    tokens min ${sh[0]}  median ${sh[sh.length >> 1]}  max ${sh[sh.length - 1]}`);
	console.log(`  written: ${outFile}`);
}

if (import.meta.main) await main();
