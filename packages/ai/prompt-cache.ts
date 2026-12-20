/**
 * Prompt-cache line (8gent-code#78): after every model call, how many prompt
 * tokens the provider served from its cache and how many it read fresh, one
 * short line per call, and a miss flagged with its likely cause.
 *
 * Numbers come only from the provider. llama-server sends `timings.cache_n`
 * (cached) and `timings.prompt_n` (fresh) on the last stream chunk, with no
 * `usage` unless asked; OpenAI-style servers send
 * `usage.prompt_tokens_details.cached_tokens`; DeepSeek sends
 * `prompt_cache_hit_tokens` / `prompt_cache_miss_tokens`. Anything else is
 * "not reported", never a guess. (The AI SDK's own cacheReadTokens defaults
 * to 0 when the field is absent, so it cannot tell "none" from "not sent".)
 *
 * The cause of a miss is found by hashing the three parts of each request
 * that a prefix cache depends on: the system prompt, the tool list, and the
 * history. History is "rewritten" when the previous request's messages are no
 * longer a prefix of this one's (what compaction does).
 */
import { createHash } from "node:crypto";
import type { MetadataExtractor } from "@ai-sdk/openai-compatible";

export type CacheReading = { cached: number; fresh: number } | null;
export type CacheCause =
	| "system prompt changed"
	| "tool list changed"
	| "history rewritten (compaction)"
	| "cause unknown";
export interface CacheTurn {
	reading: CacheReading;
	miss: boolean;
	cause?: CacheCause;
}
export interface CacheTotals {
	calls: number;
	notReported: number;
	cachedTokens: number;
	freshTokens: number;
	misses: number;
}

/** providerMetadata key the extractor writes under. */
export const PROMPT_CACHE_KEY = "eightPromptCache";

const isCount = (n: unknown): n is number => typeof n === "number" && Number.isFinite(n) && n >= 0;

/** Cached and fresh prompt tokens from one response body or chunk; null when it names none. */
export function countsFrom(body: unknown): CacheReading {
	const b = body as Record<string, any> | null | undefined;
	const t = b?.timings;
	if (isCount(t?.cache_n) && isCount(t?.prompt_n)) return { cached: t.cache_n, fresh: t.prompt_n };
	const u = b?.usage;
	if (isCount(u?.prompt_cache_hit_tokens) && isCount(u?.prompt_cache_miss_tokens)) {
		return { cached: u.prompt_cache_hit_tokens, fresh: u.prompt_cache_miss_tokens };
	}
	const c = u?.prompt_tokens_details?.cached_tokens;
	if (isCount(c) && isCount(u?.prompt_tokens)) {
		return { cached: c, fresh: Math.max(0, u.prompt_tokens - c) };
	}
	return null;
}

const wrap = (r: CacheReading) => (r ? { [PROMPT_CACHE_KEY]: { ...r } } : undefined);

/** Reads the counts off the raw response, before the SDK's schema drops `timings`. */
export const promptCacheExtractor: MetadataExtractor = {
	extractMetadata: async ({ parsedBody }) => wrap(countsFrom(parsedBody)),
	createStreamExtractor: () => {
		let last: CacheReading = null;
		return {
			processChunk(chunk: unknown) {
				last = countsFrom(chunk) ?? last;
			},
			buildMetadata: () => wrap(last),
		};
	},
};

/** The reading for one step: the extractor's metadata, else the raw usage object. */
export function readPromptCache(providerMetadata: unknown, rawUsage: unknown): CacheReading {
	const m = (providerMetadata as Record<string, any> | undefined)?.[PROMPT_CACHE_KEY];
	if (isCount(m?.cached) && isCount(m?.fresh)) return { cached: m.cached, fresh: m.fresh };
	return countsFrom({ usage: rawUsage });
}

const h = (v: unknown) =>
	createHash("sha256")
		.update(JSON.stringify(v) ?? "")
		.digest("hex")
		.slice(0, 16);

/** Hashes of the three cache-relevant parts of an OpenAI-shaped request body. */
export function requestParts(
	body: unknown,
): { system: string; tools: string; history: string[] } | null {
	let b = body as Record<string, any> | null | undefined;
	if (typeof body === "string") {
		try {
			b = JSON.parse(body);
		} catch {
			return null;
		}
	}
	if (!Array.isArray(b?.messages)) return null;
	const sys = (m: any) => m?.role === "system" || m?.role === "developer";
	return {
		system: h(b.messages.filter(sys)),
		tools: h(b.tools ?? []),
		history: b.messages.filter((m: any) => !sys(m)).map(h),
	};
}

/**
 * A miss: the provider served less than half of the previous request's prompt
 * from cache. A prefix cache that held should serve about all of it; the slack
 * covers the few tokens a chat template re-renders at the boundary.
 */
export class PromptCacheTracker {
	private prevParts: ReturnType<typeof requestParts> = null;
	/** Prompt size of the last call that reported counts; an unreported call does not reset it. */
	private lastPrompt = 0;
	readonly totals: CacheTotals = {
		calls: 0,
		notReported: 0,
		cachedTokens: 0,
		freshTokens: 0,
		misses: 0,
	};

	record(requestBody: unknown, reading: CacheReading): CacheTurn {
		const parts = requestParts(requestBody);
		const prevParts = this.prevParts;
		const prevPrompt = this.lastPrompt;
		this.prevParts = parts;
		this.totals.calls++;
		if (!reading) {
			this.totals.notReported++;
			return { reading, miss: false };
		}
		this.lastPrompt = reading.cached + reading.fresh;
		this.totals.cachedTokens += reading.cached;
		this.totals.freshTokens += reading.fresh;
		if (prevPrompt === 0 || reading.cached >= prevPrompt / 2) return { reading, miss: false };
		this.totals.misses++;
		return { reading, miss: true, cause: missCause(prevParts, parts) };
	}
}

function missCause(
	a: ReturnType<typeof requestParts>,
	b: ReturnType<typeof requestParts>,
): CacheCause {
	if (!a || !b) return "cause unknown";
	if (a.system !== b.system) return "system prompt changed";
	if (a.tools !== b.tools) return "tool list changed";
	if (a.history.some((x, i) => b.history[i] !== x)) return "history rewritten (compaction)";
	return "cause unknown";
}

const n = (x: number) => x.toLocaleString("en-US");
/** The share of the prompt served from cache, e.g. "99%"; null for an empty prompt. */
export const hitPercent = (c: number, f: number): string | null =>
	c + f > 0 ? `${Math.round((100 * c) / (c + f))}%` : null;
const pct = (c: number, f: number) => {
	const p = hitPercent(c, f);
	return p ? `${p} hit` : "empty";
};

/** One short line for a call: counts, hit share, and a flagged miss with its cause. */
export function formatCacheLine(t: CacheTurn): string {
	if (!t.reading) return "cache not reported";
	const { cached, fresh } = t.reading;
	const base = `cache ${n(cached)} cached, ${n(fresh)} fresh (${pct(cached, fresh)})`;
	return t.miss ? `${base} - miss: ${t.cause}` : base;
}

/** The session total, for the end of a run. */
export function formatCacheTotals(t: CacheTotals): string {
	const reported = t.calls - t.notReported;
	const share = reported > 0 ? `, ${pct(t.cachedTokens, t.freshTokens)}` : "";
	return (
		`cache total: ${t.calls} calls, ${n(t.cachedTokens)} cached, ${n(t.freshTokens)} fresh${share}, ` +
		`${t.misses} miss${t.misses === 1 ? "" : "es"}, ${t.notReported} not reported`
	);
}
