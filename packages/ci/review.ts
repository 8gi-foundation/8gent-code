/**
 * 8gent CI Review - AI code review. Ollama local first, then a hosted provider.
 *
 * The reviewer is a plain chat completion: no tools, so a provider that cannot do a
 * tool round trip can still review. Providers are tried in order and the first one
 * that answers wins.
 *
 * When NO provider answers, reviewDiff returns null rather than a string that reads
 * like a review. The CI check has to tell "reviewed" from "no reviewer", and a
 * sentence such as "Review unavailable" is not a review.
 */
import { dropOllamaCloudNames } from "../core/ollama-cloud";
import { discoverModelsAt } from "../providers/declared";

const REVIEW_PROMPT = `You are a code reviewer. Analyze this diff for:
1. Bugs or logic errors  2. Security issues  3. Style problems
Output a flat list. Each item: [ERROR|WARNING|INFO] file:line - description
If no issues, say "No issues found." No preamble.`;

async function tryOllama(diff: string): Promise<string | null> {
	try {
		const tags = await fetch("http://localhost:11434/api/tags", {
			signal: AbortSignal.timeout(2000),
		});
		const data = (await tags.json()) as any;
		const models = dropOllamaCloudNames((data.models || []).map((m: any) => m.name as string));
		const model =
			models.find((m: string) => m.startsWith("eight")) ||
			models.find((m: string) => !m.includes("embed")) ||
			models[0];
		if (!model) return null;
		const res = await fetch("http://localhost:11434/api/chat", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				model,
				messages: [
					{ role: "system", content: REVIEW_PROMPT },
					{ role: "user", content: diff },
				],
				stream: false,
			}),
		});
		if (!res.ok) return null;
		return ((await res.json()) as any).message?.content || null;
	} catch {
		return null;
	}
}

/** A hosted provider that speaks the OpenAI chat-completions shape. */
interface HostedProvider {
	name: string;
	baseUrl: string;
	keyEnv: string;
	/**
	 * The model to ask for. `null` means: discover it from the provider's live
	 * list, because a model name frozen in code goes stale (see
	 * packages/ci/model-literals-guard.test.ts). `modelEnv` names the variable the
	 * CI workflow uses to pin one, per provider.
	 */
	model: string | null;
	modelEnv?: string;
}

/**
 * The hosted providers, in the order they are tried.
 *
 * Groq comes before OpenRouter: OpenRouter's key on this repo can list models but
 * 401s every chat request, and a provider that cannot answer is a provider that is
 * not there.
 */
const HOSTED_PROVIDERS: HostedProvider[] = [
	{
		name: "groq",
		baseUrl: "https://api.groq.com/openai/v1",
		keyEnv: "GROQ_API_KEY",
		model: null,
		modelEnv: "EIGHT_REVIEW_MODEL",
	},
	{
		name: "openrouter",
		baseUrl: "https://openrouter.ai/api/v1",
		keyEnv: "OPENROUTER_API_KEY",
		model: "meta-llama/llama-4-scout:free",
	},
];

/** Ids that are not chat models: speech, guard rails, embeddings, moderation. */
const NOT_A_CHAT_MODEL = /(whisper|guard|embed|moderation|tts|audio)/i;

/** The size hint a model id ends with, in billions of parameters. 0 when it has none. */
function sizeHint(id: string): number {
	const m = id.match(/(\d+)b$/i);
	return m ? Number(m[1]) : 0;
}

/**
 * Pick a chat model out of a provider's live list.
 *
 * Open-weight reasoning models are what a code review wants, and the bigger the
 * better, so they are preferred over whatever else the provider lists. The hint is
 * a shape, not a name: the exact model id comes from the provider, so nothing
 * here goes stale.
 */
function pickChatModel(ids: string[]): string | null {
	const chat = ids.filter((id) => id.length > 0 && !NOT_A_CHAT_MODEL.test(id));
	const open = chat.filter((id) => /oss/i.test(id));
	const pool = open.length > 0 ? open : chat;
	if (pool.length === 0) return null;
	return pool.reduce((best, id) => (sizeHint(id) > sizeHint(best) ? id : best));
}

/** The model to ask this provider for, or null when it offers none that fit. */
async function resolveModel(provider: HostedProvider): Promise<string | null> {
	const pinned = provider.modelEnv ? process.env[provider.modelEnv]?.trim() : undefined;
	if (pinned) return pinned;
	if (provider.model) return provider.model;
	try {
		const ids = await discoverModelsAt(provider.baseUrl, "openai", process.env[provider.keyEnv]);
		return pickChatModel(ids);
	} catch {
		return null;
	}
}

async function tryHosted(provider: HostedProvider, diff: string): Promise<string | null> {
	const key = process.env[provider.keyEnv];
	if (!key) return null;
	const model = await resolveModel(provider);
	if (!model) return null;
	// Which provider answered, and with which model: the CI log is the only place
	// this shows up, and "the review was empty" needs an answer.
	console.error(`[review] ${provider.name}: ${model}`);
	try {
		const res = await fetch(`${provider.baseUrl}/chat/completions`, {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Authorization: `Bearer ${key}`,
				...(provider.name === "openrouter"
					? { "HTTP-Referer": "https://8gent.dev", "X-Title": "8gent Code Review" }
					: {}),
			},
			body: JSON.stringify({
				model,
				messages: [
					{ role: "system", content: REVIEW_PROMPT },
					{ role: "user", content: diff.slice(0, 24000) },
				],
			}),
			signal: AbortSignal.timeout(120000),
		});
		if (!res.ok) return null;
		return ((await res.json()) as any).choices?.[0]?.message?.content || null;
	} catch {
		return null;
	}
}

/**
 * Review a diff. Returns the review, or null when no provider answered - null is not
 * a review and must not be posted as one.
 */
export async function reviewDiff(diff: string): Promise<string | null> {
	if (!diff.trim()) return "No changes to review.";
	const local = await tryOllama(diff);
	if (local) return local;
	for (const provider of HOSTED_PROVIDERS) {
		const hosted = await tryHosted(provider, diff);
		if (hosted) return hosted;
	}
	return null;
}

/** The providers the reviewer will try, in order. For the failure message. */
export function reviewProviderNames(): string {
	return ["ollama", ...HOSTED_PROVIDERS.map((p) => p.name)].join(", ");
}
