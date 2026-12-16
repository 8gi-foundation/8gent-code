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
	model: string;
}

/**
 * The hosted providers, in the order they are tried.
 *
 * Groq comes before OpenRouter: OpenRouter's key on this repo can list models but
 * 401s every chat request, and a provider that cannot answer is a provider that is
 * not there. The model is the one the CI workflow pins, so the two agree.
 */
const HOSTED_PROVIDERS: HostedProvider[] = [
	{
		name: "groq",
		baseUrl: "https://api.groq.com/openai/v1",
		keyEnv: "GROQ_API_KEY",
		model: process.env.EIGHT_REVIEW_MODEL || "openai/gpt-oss-120b",
	},
	{
		name: "openrouter",
		baseUrl: "https://openrouter.ai/api/v1",
		keyEnv: "OPENROUTER_API_KEY",
		model: "meta-llama/llama-4-scout:free",
	},
];

async function tryHosted(provider: HostedProvider, diff: string): Promise<string | null> {
	const key = process.env[provider.keyEnv];
	if (!key) return null;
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
				model: provider.model,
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
