/**
 * 8gent Code - Model Failover Chains
 *
 * When a model is down, resolve to the next healthy model in the chain.
 * Chains stored in ~/.8gent/failover.json.
 *
 * Channel-aware: the `text` channel uses the legacy chain anchored on the
 * existing local default. The `computer` channel uses the chain built for
 * the 8gent Computer surface: apfel (chat) → Qwen 3.6-27B (vision/tool)
 * → DeepSeek V4-Flash (heavy cloud) → OpenRouter `:free` (last resort).
 *
 * Cache affinity (#4500, off by default): with `cacheAffinity: true` or
 * EIGHT_CACHE_AFFINITY=1, a session that passes its id to resolve() and reports
 * each served turn with noteServed() stays on the backend that holds its prompt
 * cache while that backend is not down, instead of restarting at the chain head.
 * A switch away records `coldPrefillTokens` (prompt tokens the new backend must
 * prefill from scratch), and graceRetry() allows one retry on a transient error
 * when re-prefilling elsewhere would cost more than waiting. Flag off: no state
 * is kept and behaviour is identical to before. Chain config files are untouched.
 */

import { existsSync, readFileSync } from "node:fs";
import { homedir, release } from "node:os";
import { join } from "node:path";
import { type RoutingPolicy, readPolicy } from "./locality";

/**
 * Apple Foundation Model is preferred at the top of every local chain when
 * the host qualifies (macOS 26+ Tahoe on Apple Silicon with the bridge binary
 * installed). On-device, zero latency, zero cost, zero telemetry.
 */
function appleFoundationAvailable(): boolean {
	if (process.platform !== "darwin") return false;
	if (process.arch !== "arm64") return false;
	const major = Number.parseInt(release().split(".")[0] ?? "0", 10);
	if (Number.isFinite(major) && major < 25) return false;
	return existsSync(join(homedir(), ".8gent", "bin", "apple-foundation-bridge"));
}

const APPLE_FOUNDATION_ENTRY: FailoverEntry = {
	model: "apple-foundationmodel",
	provider: "apple-foundation",
};

const APFEL_ENTRY: FailoverEntry = {
	model: "apple-foundationmodel",
	provider: "apfel",
};

export type FailoverChannel = "text" | "computer";

export interface FailoverEntry {
	model: string;
	provider: string;
}

export interface FailoverChain {
	models: FailoverEntry[];
}

export interface FailoverEvent {
	ts: number;
	channel: FailoverChannel;
	fromModel: string;
	fromProvider: string;
	toModel: string;
	toProvider: string;
	reason: string;
	/** Prompt tokens the session's warm backend held; set on a switch away from it (cacheAffinity only). */
	coldPrefillTokens?: number;
}

/**
 * Thrown by `resolve()` when a provider allowlist is set and no allowed
 * provider can serve the model. Fail closed: never a silent cloud default.
 */
export class NoAllowedProviderError extends Error {
	constructor(
		readonly model: string,
		readonly channel: FailoverChannel,
		readonly allowed: readonly string[],
		hostedBlocked = false,
		/** Why a provider the chain named was dropped, e.g. a hosted apfel; host only. */
		note: string | null = null,
	) {
		super(
			(hostedBlocked
				? `No local provider for model "${model}" (${channel} channel). Hosted providers need EIGHT_ALLOW_HOSTED=1.`
				: `No allowed provider for model "${model}" (${channel} channel). EIGHT_PROVIDERS_ALLOW=${allowed.join(",")}`) +
				(note ? ` ${note}` : ""),
		);
		this.name = "NoAllowedProviderError";
	}
}

/**
 * Thrown by `resolve()` when a credential check is set and every provider the
 * chain names (or the openrouter default) has no API key. The turn then ends
 * with a message naming what was skipped, not a request that cannot succeed.
 */
export class NoCredentialedProviderError extends Error {
	constructor(
		readonly model: string,
		readonly channel: FailoverChannel,
		readonly skipped: readonly string[],
	) {
		super(
			`No provider with credentials can serve model "${model}" (${channel} channel). Skipped, no API key: ${skipped.join(", ") || "none"}.`,
		);
		this.name = "NoCredentialedProviderError";
	}
}

/**
 * Providers whose inference runs on this machine (or on a box the user points a
 * local runtime at). Everything else is hosted.
 */
export const LOCAL_FAILOVER_PROVIDERS: readonly string[] = [
	"8gent",
	"ollama",
	"lmstudio",
	"llama-server",
	"apfel",
	"apple-foundation",
];

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);

/**
 * apfel is a generic OpenAI-compatible slot: APFEL_BASE_URL can point at a
 * hosted API (a launcher once pointed it at MiniMax). It only counts as local
 * while its base URL is unset (the loopback default) or has a loopback host (#3908).
 *
 * Deliberately narrow, failing closed:
 * - Only localhost, 127.0.0.1 and ::1 are local. Other 127.0.0.0/8 addresses,
 *   ::ffff:127.0.0.1, LAN and tailnet boxes count as hosted and need
 *   EIGHT_ALLOW_HOSTED=1.
 * - "localhost" is trusted by name, so a tampered hosts file defeats it.
 * - This reads the env at call time while the apfel client captures its base
 *   URL at import: set APFEL_BASE_URL before start and never change it at runtime.
 * - Any new code path that picks a provider must go through isHostedProvider
 *   (today: ModelFailover and the spawn_agent child gate in orchestration).
 */
function apfelIsLocal(env: Record<string, string | undefined>): boolean {
	return apfelHost(env) === null;
}

/**
 * The host of a non-local APFEL_BASE_URL, for messages, or null when apfel is
 * local. Host only, never the full URL, which can carry a key.
 */
export function apfelHost(env: Record<string, string | undefined> = process.env): string | null {
	const base = env.APFEL_BASE_URL?.trim();
	if (!base) return null;
	try {
		const host = new URL(base).hostname.toLowerCase();
		return LOOPBACK_HOSTS.has(host) ? null : host;
	} catch {
		return "(unparsable URL)";
	}
}

/** Lines already printed, so a process that builds many chains says it once. */
const warned = new Set<string>();

/** True when `provider` is not a local runtime: using it sends work off the machine. */
export function isHostedProvider(
	provider: string,
	env: Record<string, string | undefined> = process.env,
): boolean {
	const p = provider.trim().toLowerCase();
	if (p === "apfel") return !apfelIsLocal(env);
	return !LOCAL_FAILOVER_PROVIDERS.includes(p);
}

/**
 * Hosted providers are opt-in (#3710): only EIGHT_ALLOW_HOSTED=1 lets a chain,
 * a child agent or a model lookup use or contact one.
 */
export function hostedAllowed(env: Record<string, string | undefined> = process.env): boolean {
	return env.EIGHT_ALLOW_HOSTED?.trim() === "1";
}

/** EIGHT_PROVIDERS_ALLOW as a lowercase list; null when unset or empty (no filtering). */
function allowFromEnv(env: Record<string, string | undefined> = process.env): string[] | null {
	const list = (env.EIGHT_PROVIDERS_ALLOW ?? "")
		.split(",")
		.map((p) => p.trim().toLowerCase())
		.filter(Boolean);
	return list.length > 0 ? list : null;
}

/**
 * The allowlist a chain applies, for one provider picked outside a chain (the
 * small role, #73): hosted needs EIGHT_ALLOW_HOSTED=1, and EIGHT_PROVIDERS_ALLOW,
 * when set, must name it.
 */
export function providerAllowed(
	provider: string,
	env: Record<string, string | undefined> = process.env,
): boolean {
	const p = provider.trim().toLowerCase();
	if (isHostedProvider(p, env) && !hostedAllowed(env)) return false;
	const explicit = allowFromEnv(env);
	return !explicit || explicit.includes(p);
}

export interface ModelFailoverOptions {
	/**
	 * Providers chains may use. Defaults to EIGHT_PROVIDERS_ALLOW; null or absent
	 * means all. An empty array allows nothing, so every resolve() throws.
	 */
	allow?: readonly string[] | null;
	/**
	 * Whether chains may use hosted providers. Defaults to EIGHT_ALLOW_HOSTED=1.
	 * Without it, hosted entries are dropped and a model with no chain throws
	 * NoAllowedProviderError instead of going to openrouter (#3710).
	 */
	allowHosted?: boolean;
	/** Routing policy (#4607), read on every resolve(); default reads settings.json. */
	policy?: () => RoutingPolicy;
	/**
	 * Keep a session on the backend holding its prompt cache (#4500). Defaults to
	 * EIGHT_CACHE_AFFINITY=1; off otherwise.
	 */
	cacheAffinity?: boolean;
	/**
	 * True when `provider` can be called (a local runtime, or a hosted one with a
	 * key). When set, failover skips providers that return false instead of
	 * sending a turn to a request that must fail. Unset: no check (back-compat).
	 */
	hasCredentials?: (provider: string) => boolean;
	/** Estimated prefill speed for the grace-retry decision. Default 2000 tokens/s. */
	prefillTokensPerSec?: number;
	/** Clock for the affinity TTL; injectable for tests. Default Date.now. */
	now?: () => number;
}

/** Most sessions the affinity map holds; the least recently served is evicted past this. */
export const AFFINITY_MAX_ENTRIES = 1024;
/** An affinity entry unused for this long is treated as absent: a prompt cache will not outlive it. */
export const AFFINITY_TTL_MS = 30 * 60 * 1000;
/** Session ids longer than this are ignored (never stored, never matched). */
export const AFFINITY_MAX_ID_LENGTH = 128;

/** What a session's last-good backend saw: where its prompt cache lives. */
interface Affinity {
	channel: FailoverChannel;
	model: string;
	entry: FailoverEntry;
	promptTokens: number;
	graceUsed: boolean;
	/** When noteServed last wrote this entry, for the TTL. */
	servedAt: number;
}

export class ModelFailover {
	private chainsByChannel: Record<FailoverChannel, Record<string, FailoverChain>>;
	private down: Set<string> = new Set();
	private events: FailoverEvent[] = [];
	private allow: string[] | null;
	/** True when hosted providers were filtered out because there is no opt-in. */
	private hostedBlocked: boolean;
	/** Set when a hosted apfel entry was filtered out; host only. */
	private apfelSkipped: string | null = null;
	/** channel + model of every chain that lost a hosted apfel entry. */
	private apfelChains = new Set<string>();
	private cacheAffinity: boolean;
	private policy: () => RoutingPolicy;
	private prefillTokensPerSec: number;
	/**
	 * session id to its last-good backend; only written when cacheAffinity is on.
	 * Bounded: insertion order is recency (noteServed deletes then sets), capped at
	 * AFFINITY_MAX_ENTRIES with LRU eviction, and entries expire after AFFINITY_TTL_MS.
	 */
	private affinity = new Map<string, Affinity>();
	private now: () => number;
	private hasCredentials: ((provider: string) => boolean) | null;

	constructor(
		chains?: Record<FailoverChannel, Record<string, FailoverChain>>,
		opts: ModelFailoverOptions = {},
	) {
		const explicit =
			opts.allow === undefined
				? allowFromEnv()
				: (opts.allow?.map((p) => p.trim().toLowerCase()) ?? null);
		this.hostedBlocked = !(opts.allowHosted ?? hostedAllowed());
		this.cacheAffinity = opts.cacheAffinity ?? process.env.EIGHT_CACHE_AFFINITY?.trim() === "1";
		this.prefillTokensPerSec = opts.prefillTokensPerSec ?? 2000;
		this.now = opts.now ?? Date.now;
		this.hasCredentials = opts.hasCredentials ?? null;
		this.policy = opts.policy ?? (() => readPolicy());
		// No opt-in: the allowlist is the local providers (narrowed further by an explicit one).
		this.allow = this.hostedBlocked
			? (explicit ?? [...LOCAL_FAILOVER_PROVIDERS]).filter((p) => !isHostedProvider(p))
			: explicit;
		const loaded = chains || this.loadChains();
		this.chainsByChannel = this.allow ? this.filterChains(loaded, this.allow) : loaded;
		this.noteSkippedApfel(loaded);
	}

	/** Why apfel was dropped from these chains, or null when it was not. */
	get skippedNote(): string | null {
		return this.apfelSkipped;
	}

	/**
	 * Say once, out loud, when a hosted apfel entry is filtered out, so nobody
	 * believes they are on the hosted model while a local one answers.
	 */
	private noteSkippedApfel(loaded: Record<FailoverChannel, Record<string, FailoverChain>>): void {
		if (!this.hostedBlocked) return;
		const host = apfelHost();
		if (host === null) return;
		for (const [channel, byModel] of Object.entries(loaded)) {
			for (const [model, c] of Object.entries(byModel ?? {})) {
				const models = Array.isArray(c?.models) ? c.models : [];
				if (
					models.some(
						(e) => typeof e?.provider === "string" && e.provider.toLowerCase() === "apfel",
					)
				)
					this.apfelChains.add(`${channel}\0${model}`);
			}
		}
		if (this.apfelChains.size === 0) return;
		this.apfelSkipped = `apfel skipped: APFEL_BASE_URL host ${host} is not local; set EIGHT_ALLOW_HOSTED=1 to allow.`;
		if (!warned.has(this.apfelSkipped)) {
			warned.add(this.apfelSkipped);
			console.warn(`[failover] ${this.apfelSkipped}`);
		}
	}

	/**
	 * Copy of `chains` keeping only entries whose provider is allowed. Malformed
	 * chains (non-array `models`) and entries (non-string `provider`) from a
	 * hand-edited failover.json are dropped, never thrown on: the chain empties
	 * and resolve() fails closed with NoAllowedProviderError.
	 */
	private filterChains(
		chains: Record<FailoverChannel, Record<string, FailoverChain>>,
		allow: string[],
	): Record<FailoverChannel, Record<string, FailoverChain>> {
		const out = { text: {}, computer: {} } as Record<
			FailoverChannel,
			Record<string, FailoverChain>
		>;
		for (const channel of Object.keys(chains) as FailoverChannel[]) {
			out[channel] = {};
			const byModel = chains[channel];
			if (!byModel || typeof byModel !== "object") continue;
			for (const [model, chain] of Object.entries(byModel)) {
				const models = Array.isArray(chain?.models) ? chain.models : [];
				out[channel][model] = {
					models: models.filter(
						(e) => typeof e?.provider === "string" && allow.includes(e.provider.toLowerCase()),
					),
				};
			}
		}
		return out;
	}

	/** The built-in chains, ignoring ~/.8gent/failover.json. */
	static defaultChains(): Record<FailoverChannel, Record<string, FailoverChain>> {
		return {
			text: ModelFailover.defaultTextChains(),
			computer: ModelFailover.defaultComputerChains(),
		};
	}

	private loadChains(): Record<FailoverChannel, Record<string, FailoverChain>> {
		try {
			const fp = join(homedir(), ".8gent", "failover.json");
			if (existsSync(fp)) {
				const raw = JSON.parse(readFileSync(fp, "utf-8"));
				// Back-compat: if the file is the old flat shape (no `text`/`computer`
				// top-level keys), treat the whole thing as the text channel.
				if (raw && typeof raw === "object" && !raw.text && !raw.computer) {
					return { text: raw, computer: ModelFailover.defaultComputerChains() };
				}
				return {
					text: raw.text || ModelFailover.defaultTextChains(),
					computer: raw.computer || ModelFailover.defaultComputerChains(),
				};
			}
		} catch {
			// Fall through to defaults.
		}

		return ModelFailover.defaultChains();
	}

	private static defaultTextChains(): Record<string, FailoverChain> {
		const preferAppleFoundation = appleFoundationAvailable();
		const prefix: FailoverEntry[] = preferAppleFoundation ? [APPLE_FOUNDATION_ENTRY] : [];

		return {
			// When openrouter/auto times out (usually because it routed to a
			// thinking model with long TTFT), fall back to a fast reliable model.
			"openrouter/auto": {
				models: [
					{ model: "openrouter/auto", provider: "openrouter" },
					{
						model: "meta-llama/llama-3.3-70b-instruct",
						provider: "openrouter",
					},
					{
						model: "meta-llama/llama-3-8b-instruct:free",
						provider: "openrouter",
					},
				],
			},
			"eight:latest": {
				models: [
					...prefix,
					{ model: "eight:latest", provider: "ollama" },
					{ model: "qwen3.5:latest", provider: "ollama" },
					{
						model: "meta-llama/llama-3-8b-instruct:free",
						provider: "openrouter",
					},
				],
			},
			"qwen3.5:latest": {
				models: [
					...prefix,
					{ model: "qwen3.5:latest", provider: "ollama" },
					{
						model: "meta-llama/llama-3-8b-instruct:free",
						provider: "openrouter",
					},
				],
			},
			"apple-foundationmodel": {
				models: [
					APPLE_FOUNDATION_ENTRY,
					{ model: "eight-1.0-q3:14b", provider: "8gent" },
					{ model: "qwen3:14b", provider: "ollama" },
					{
						model: "meta-llama/llama-3-8b-instruct:free",
						provider: "openrouter",
					},
				],
			},
			// LM Studio-loaded models. When a user has a model loaded in LM
			// Studio the failover chain must include the lmstudio provider
			// explicitly, otherwise resolve() falls through to openrouter
			// and the executor fails with "model not found". Add new
			// lmstudio-loaded model ids here as users adopt them.
			"google/gemma-4-26b-a4b": {
				models: [
					{ model: "google/gemma-4-26b-a4b", provider: "lmstudio" },
					...prefix,
					{ model: "qwen3:14b", provider: "ollama" },
					{
						model: "meta-llama/llama-3-8b-instruct:free",
						provider: "openrouter",
					},
				],
			},
		};
	}

	/**
	 * Computer channel chain: apfel (chat) → Qwen 3.6-27B (vision/tool, default
	 * brain) → DeepSeek V4-Flash (heavy cloud) → OpenRouter `:free` (last resort).
	 *
	 * Apfel handles short conversational replies (no vision). The agent is
	 * responsible for routing vision-bearing prompts past the chat tier (see
	 * `vision-router.ts`. If apfel is asked for a vision prompt, it will throw
	 * and the chain falls through to Qwen.
	 */
	private static defaultComputerChains(): Record<string, FailoverChain> {
		const computerChain: FailoverEntry[] = [
			APFEL_ENTRY,
			{ model: "qwen3.6:27b", provider: "ollama" },
			{ model: "deepseek-flash", provider: "deepseek" },
			{ model: "meta-llama/llama-3-8b-instruct:free", provider: "openrouter" },
		];

		return {
			"qwen3.6:27b": { models: computerChain },
			"apple-foundationmodel": { models: computerChain },
			"deepseek-flash": {
				models: [
					{ model: "deepseek-flash", provider: "deepseek" },
					{ model: "qwen3.6:27b", provider: "ollama" },
					{
						model: "meta-llama/llama-3-8b-instruct:free",
						provider: "openrouter",
					},
				],
			},
		};
	}

	private key(model: string, provider: string): string {
		return `${provider}::${model}`;
	}

	/**
	 * Return the first healthy model in the chain for the given channel.
	 * Defaults to the `text` channel for back-compat with existing callers.
	 *
	 * Hosted providers are opt-in (EIGHT_ALLOW_HOSTED=1). Without it, chains
	 * hold only local providers and a model with no chain throws
	 * NoAllowedProviderError. With it, a model with no chain is retried on
	 * openrouter, the free cloud tier.
	 *
	 * With an allowlist (EIGHT_PROVIDERS_ALLOW) chains hold only allowed
	 * providers, and when nothing allowed can serve the model this throws
	 * NoAllowedProviderError instead of defaulting to openrouter.
	 */
	resolve(model: string, channel: FailoverChannel = "text", sessionId?: string): FailoverEntry {
		let chain = this.chainsByChannel[channel]?.[model];
		// Routing policy (#4607). local-only: a hosted entry is never a candidate, so a
		// failover from a local provider cannot land on the cloud. local-first: local
		// entries are tried before hosted ones. cloud-first keeps the chain as written.
		const policy = this.policy();
		if (policy === "local-only") {
			const local = chain?.models.filter((e) => !isHostedProvider(e.provider)) ?? [];
			if (local.length === 0) {
				throw new NoAllowedProviderError(model, channel, [...LOCAL_FAILOVER_PROVIDERS], true, null);
			}
			chain = { ...chain, models: local } as FailoverChain;
		} else if (policy === "local-first" && chain) {
			const models = [
				...chain.models.filter((e) => !isHostedProvider(e.provider)),
				...chain.models.filter((e) => isHostedProvider(e.provider)),
			];
			chain = { ...chain, models } as FailoverChain;
		}
		if (this.allow && (chain ? chain.models.length === 0 : !this.allow.includes("openrouter"))) {
			const droppedApfel = this.apfelChains.has(`${channel}\0${model}`) ? this.apfelSkipped : null;
			throw new NoAllowedProviderError(
				model,
				channel,
				this.allow,
				this.hostedBlocked,
				droppedApfel,
			);
		}
		if (!chain) {
			if (this.hasCredentials && !this.hasCredentials("openrouter")) {
				throw new NoCredentialedProviderError(model, channel, ["openrouter"]);
			}
			return { model, provider: "openrouter" };
		}

		const head = chain.models[0];
		if (this.hasCredentials) {
			const usable = chain.models.filter((e) => this.hasCredentials?.(e.provider));
			if (usable.length === 0) {
				throw new NoCredentialedProviderError(
					model,
					channel,
					this.skippedForCredentials(model, channel),
				);
			}
			chain = { ...chain, models: usable };
		}
		// Cache affinity: a warm, healthy backend wins over chain order.
		const aff = this.warmAffinity(sessionId, model, channel, chain.models);
		if (aff && !this.down.has(this.key(aff.entry.model, aff.entry.provider))) return aff.entry;
		const from = aff?.entry ?? head;
		const cold = aff ? { coldPrefillTokens: aff.promptTokens } : {};
		for (const entry of chain.models) {
			if (!this.down.has(this.key(entry.model, entry.provider))) {
				if (from && (entry.model !== from.model || entry.provider !== from.provider)) {
					this.recordEvent({
						ts: Date.now(),
						channel,
						fromModel: from.model,
						fromProvider: from.provider,
						toModel: entry.model,
						toProvider: entry.provider,
						reason: aff ? "affinity-down" : "primary-down",
						...cold,
					});
				}
				return entry;
			}
		}

		// Everything is down - return last entry as a hail mary
		const last = chain.models[chain.models.length - 1] || {
			model,
			provider: "openrouter",
		};
		this.recordEvent({
			ts: Date.now(),
			channel,
			fromModel: head?.model ?? model,
			fromProvider: head?.provider ?? "openrouter",
			toModel: last.model,
			toProvider: last.provider,
			reason: "all-tiers-down",
			...cold,
		});
		return last;
	}

	/**
	 * The session's affinity for this model and channel, when the flag is on.
	 * An entry past its TTL, or whose backend is no longer in the current chain
	 * (the chain changed since it was written), is dropped and treated as absent.
	 */
	private warmAffinity(
		sessionId: string | undefined,
		model: string,
		channel: FailoverChannel,
		chainModels?: readonly FailoverEntry[],
	): Affinity | undefined {
		if (!this.cacheAffinity || !sessionId || sessionId.length > AFFINITY_MAX_ID_LENGTH) {
			return undefined;
		}
		const a = this.affinity.get(sessionId);
		if (!a) return undefined;
		if (this.now() - a.servedAt > AFFINITY_TTL_MS) {
			this.affinity.delete(sessionId);
			return undefined;
		}
		if (a.model !== model || a.channel !== channel) return undefined;
		if (
			chainModels &&
			!chainModels.some((e) => e.model === a.entry.model && e.provider === a.entry.provider)
		) {
			this.affinity.delete(sessionId);
			return undefined;
		}
		return a;
	}

	/**
	 * Record that `entry` served a turn for the session with `promptTokens` of
	 * prompt, so the next resolve() starts there. No-op with the flag off, and for
	 * a session id over AFFINITY_MAX_ID_LENGTH.
	 *
	 * `sessionId` must be the daemon-assigned session id, never a raw string from
	 * a remote channel (Telegram, Discord, API): those are attacker-controlled and
	 * would let a caller fill the map with chosen keys.
	 */
	noteServed(
		sessionId: string,
		model: string,
		entry: FailoverEntry,
		promptTokens: number,
		channel: FailoverChannel = "text",
	): void {
		if (!this.cacheAffinity || sessionId.length > AFFINITY_MAX_ID_LENGTH) return;
		// Delete then set so Map insertion order is recency; the first key is the LRU one.
		this.affinity.delete(sessionId);
		this.affinity.set(sessionId, {
			channel,
			model,
			entry,
			promptTokens,
			graceUsed: false,
			servedAt: this.now(),
		});
		if (this.affinity.size > AFFINITY_MAX_ENTRIES) {
			const oldest = this.affinity.keys().next().value;
			if (oldest !== undefined) this.affinity.delete(oldest);
		}
	}

	/** Drop a session's affinity, e.g. when the daemon closes the session. */
	forgetSession(sessionId: string): void {
		this.affinity.delete(sessionId);
	}

	/** True when cache affinity is on (option or EIGHT_CACHE_AFFINITY=1). */
	get affinityEnabled(): boolean {
		return this.cacheAffinity;
	}

	/** True when the session holds a live, unexpired affinity for this model and channel. */
	isWarm(sessionId: string, model: string, channel: FailoverChannel = "text"): boolean {
		return this.warmAffinity(sessionId, model, channel) !== undefined;
	}

	/** Number of sessions currently holding an affinity entry. */
	get affinitySize(): number {
		return this.affinity.size;
	}

	/**
	 * True once per warm backend when a transient error is worth one retry before
	 * failing over: `entry` is the session's warm backend and re-prefilling the
	 * session's prompt elsewhere (promptTokens / prefillTokensPerSec) would take
	 * longer than `waitMs`. The caller retries, then markDown()s if it fails again.
	 */
	graceRetry(sessionId: string, entry: FailoverEntry, waitMs: number): boolean {
		const a = this.cacheAffinity ? this.affinity.get(sessionId) : undefined;
		if (!a || a.graceUsed) return false;
		if (a.entry.model !== entry.model || a.entry.provider !== entry.provider) return false;
		if ((a.promptTokens / this.prefillTokensPerSec) * 1000 <= waitMs) return false;
		a.graceUsed = true;
		return true;
	}

	/**
	 * The chain in effect for `model`: ~/.8gent/failover.json when the person has one,
	 * else the built-in default, after the allowlist and the hosted opt-in. Empty when
	 * there is none. Read-only, no policy reorder.
	 */
	chainFor(model: string, channel: FailoverChannel = "text"): readonly FailoverEntry[] {
		return this.chainsByChannel[channel]?.[model]?.models ?? [];
	}

	/**
	 * Where the agent would go if `provider`/`model` failed right now: the
	 * entry `resolve()` returns after `markDown(model, provider)`, which is
	 * the walk `packages/eight/agent.ts` does on an error. Read-only: nothing
	 * is marked down and no event is recorded.
	 *
	 * Null when no chain is registered for the model (resolve() would only
	 * retry the same model id on openrouter) or when every other entry is
	 * already down. Display surfaces use this so a fallback they show is one
	 * the chain really holds.
	 */
	nextHop(
		model: string,
		provider: string,
		channel: FailoverChannel = "text",
	): FailoverEntry | null {
		const chain = this.chainsByChannel[channel]?.[model];
		if (!chain) return null;
		const localOnly = this.policy() === "local-only";
		for (const entry of chain.models) {
			if (entry.model === model && entry.provider === provider) continue;
			if (localOnly && isHostedProvider(entry.provider)) continue;
			if (this.hasCredentials && !this.hasCredentials(entry.provider)) continue;
			if (this.down.has(this.key(entry.model, entry.provider))) continue;
			return entry;
		}
		return null;
	}

	/**
	 * Providers the chain for `model` names (openrouter when it has none) that
	 * failover will not use because they have no credentials. Empty when no
	 * credential check is set. For error messages: it says why a hop was skipped.
	 */
	skippedForCredentials(model: string, channel: FailoverChannel = "text"): string[] {
		const check = this.hasCredentials;
		if (!check) return [];
		const names = this.chainsByChannel[channel]?.[model]?.models.map((e) => e.provider) ?? [
			"openrouter",
		];
		return [...new Set(names)].filter((p) => !check(p));
	}

	markDown(model: string, provider: string): void {
		this.down.add(this.key(model, provider));
	}

	markUp(model: string, provider: string): void {
		this.down.delete(this.key(model, provider));
	}

	isDown(model: string, provider: string): boolean {
		return this.down.has(this.key(model, provider));
	}

	/** Recent failover events. Drained by the bake-off harness. */
	getEvents(): FailoverEvent[] {
		return [...this.events];
	}

	drainEvents(): FailoverEvent[] {
		const out = [...this.events];
		this.events = [];
		return out;
	}

	private recordEvent(event: FailoverEvent): void {
		this.events.push(event);
		if (process.env.FAILOVER_LOG === "1") {
			// Keep the line machine-parseable for the bake-off harness.
			process.stderr.write(`[failover] ${JSON.stringify(event)}\n`);
		}
	}
}
