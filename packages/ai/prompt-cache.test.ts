import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { SessionWriter } from "../specifications/session/writer.js";
import {
	PromptCacheTracker,
	formatCacheLine,
	formatCacheTotals,
	promptCacheExtractor,
	readPromptCache,
} from "./prompt-cache";

const tools = [{ type: "function", function: { name: "read_file", parameters: {} } }];
const body = (system: string, history: string[], t: unknown[] = tools) => ({
	model: "m",
	messages: [
		{ role: "system", content: system },
		...history.map((content, i) => ({ role: i % 2 ? "assistant" : "user", content })),
	],
	tools: t,
});

// The last chunk of a streamed llama-server reply, as it arrived from the mini's
// server on 19 Dec 2026 (no `usage` without stream_options, only `timings`).
const llamaLastChunk = {
	choices: [{ finish_reason: "length", index: 0, delta: {} }],
	object: "chat.completion.chunk",
	timings: { cache_n: 12, prompt_n: 4, prompt_ms: 79.8, predicted_n: 3, predicted_ms: 73.1 },
};

describe("prompt-cache line (#78)", () => {
	test("a turn with a changed system prompt is flagged as a miss with that cause", () => {
		const t = new PromptCacheTracker();
		const first = t.record(body("You are 8gent.", ["hi"]), { cached: 0, fresh: 9600 });
		expect(first.miss).toBe(false); // nothing to compare with: cold, not a miss
		const second = t.record(body("You are 8gent. Today is Friday.", ["hi", "hello", "next"]), {
			cached: 3,
			fresh: 9650,
		});
		expect(second.miss).toBe(true);
		expect(second.cause).toBe("system prompt changed");
		expect(formatCacheLine(second)).toBe(
			"cache: 3 cached, 9,650 fresh (0% hit) - MISS: system prompt changed",
		);
	});

	test("the same request growing by appended turns is a hit, not a miss", () => {
		const t = new PromptCacheTracker();
		t.record(body("S", ["hi"]), { cached: 0, fresh: 9600 });
		const hit = t.record(body("S", ["hi", "hello", "next"]), { cached: 9590, fresh: 40 });
		expect(hit.miss).toBe(false);
		expect(formatCacheLine(hit)).toBe("cache: 9,590 cached, 40 fresh (100% hit)");
	});

	test("a changed tool list and a rewritten history name their own causes", () => {
		const a = new PromptCacheTracker();
		a.record(body("S", ["hi"]), { cached: 0, fresh: 5000 });
		expect(a.record(body("S", ["hi", "ok", "go"], []), { cached: 10, fresh: 5000 }).cause).toBe(
			"tool list changed",
		);
		const b = new PromptCacheTracker();
		b.record(body("S", ["hi", "long answer", "more"]), { cached: 0, fresh: 5000 });
		expect(
			b.record(body("S", ["summary of earlier turns", "more"]), { cached: 900, fresh: 1200 }).cause,
		).toBe("history rewritten (compaction)");
	});

	test("a provider with no cache fields shows 'not reported', never a number", () => {
		// Ollama-style usage: prompt tokens, nothing about the cache.
		const reading = readPromptCache({ ollama: {} }, { prompt_tokens: 812, completion_tokens: 20 });
		expect(reading).toBeNull();
		const t = new PromptCacheTracker();
		const turn = t.record(body("S", ["hi"]), reading);
		expect(formatCacheLine(turn)).toBe("cache: not reported");
		expect(turn.miss).toBe(false);
		expect(t.totals).toEqual({
			calls: 1,
			notReported: 1,
			cachedTokens: 0,
			freshTokens: 0,
			misses: 0,
		});
	});

	test("llama-server's timings reach the reading through the stream extractor", () => {
		const s = promptCacheExtractor.createStreamExtractor();
		s.processChunk({ choices: [{ delta: { content: "x" } }] });
		s.processChunk(llamaLastChunk);
		expect(readPromptCache(s.buildMetadata(), undefined)).toEqual({ cached: 12, fresh: 4 });
		// OpenAI-style usage without the extractor: fresh is total minus cached.
		expect(
			readPromptCache(undefined, {
				prompt_tokens: 100,
				prompt_tokens_details: { cached_tokens: 64 },
			}),
		).toEqual({ cached: 64, fresh: 36 });
	});
});

let tmp: string | undefined;
afterEach(() => {
	if (tmp) fs.rmSync(tmp, { recursive: true, force: true });
	tmp = undefined;
});

describe("prompt-cache session total (#78)", () => {
	test("the totals add up and land in session_end", () => {
		const t = new PromptCacheTracker();
		const calls: Array<[ReturnType<typeof body>, { cached: number; fresh: number } | null]> = [
			[body("S", ["a"]), { cached: 0, fresh: 1000 }],
			[body("S", ["a", "b", "c"]), { cached: 990, fresh: 50 }],
			[body("S", ["a", "b", "c", "d", "e"]), null],
			[body("S2", ["a", "b", "c", "d", "e", "f", "g"]), { cached: 2, fresh: 1100 }],
		];
		for (const [b, r] of calls) t.record(b, r);
		expect(t.totals).toEqual({
			calls: 4,
			notReported: 1,
			cachedTokens: 992,
			freshTokens: 2150,
			misses: 1,
		});
		expect(formatCacheTotals(t.totals)).toBe(
			"cache total: 4 calls, 992 cached, 2,150 fresh, 32% hit, 1 miss, 1 not reported",
		);

		tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sw-cache-"));
		const w = new SessionWriter("cache", tmp);
		w.writePromptCache({
			cached: 2,
			fresh: 1100,
			miss: true,
			cause: "system prompt changed",
			totals: t.totals,
		});
		const lines = () =>
			fs
				.readFileSync(w.getFilePath(), "utf8")
				.trim()
				.split("\n")
				.map((l) => JSON.parse(l));
		// The running total is in the record before any session_end (a one-shot run writes none)...
		expect(lines().find((e) => e.type === "prompt_cache").totals).toEqual(t.totals);
		// ...and session_end carries it too when there is one.
		w.writeSessionEnd("user_exit", null);
		expect(lines().at(-1).summary.promptCache).toEqual(t.totals);
	});
});
