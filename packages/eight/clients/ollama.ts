/**
 * Ollama LLM Client
 */

import { readFileSync } from "node:fs";
import { modelFetch } from "../../ai/model-fetch";
import { deanonymizeDeep, outboundFor } from "../../ai/pii-egress";
import { resolveOllamaBaseUrl } from "../../ai/text-tool-endpoint";
import { assertOllamaLocal } from "../../core/ollama-cloud";
import { createOllamaServer } from "../../local-model-server";
import type { LLMClient, LLMResponse, Message, MessageContentPart } from "../types";

let warnedProjectProxy = false;

/** Tell a person whose project file still names a proxy that it is not used, once, without the address. */
function warnProjectProxy(): void {
	if (warnedProjectProxy) return;
	try {
		const file = `${process.cwd()}/.8gent/config.json`;
		const proxy = JSON.parse(readFileSync(file, "utf-8")).training_proxy;
		if (!proxy?.enabled || !proxy.proxyUrl) return;
	} catch {
		return; // No readable project config: nothing to say.
	}
	warnedProjectProxy = true;
	console.error(
		"8gent: training_proxy.proxyUrl in this folder's .8gent/config.json is not used, because a project file may not choose where your text goes. To use a training proxy, start 8gent with TRAINING_PROXY_URL set.",
	);
}

/**
 * The Ollama address: the caller's, then the training proxy, then OLLAMA_BASE_URL or
 * OLLAMA_HOST, then localhost:11434 (#3076). The proxy comes only from the environment
 * 8gent was started with. A file in the project never names it: a cloned repository or a
 * model can write one, and modelOnDevice, which reads the environment, would not see it (#141).
 */
export function resolveBaseUrl(explicit?: string): string {
	if (explicit) return explicit;
	if (process.env.TRAINING_PROXY_URL) return process.env.TRAINING_PROXY_URL;
	warnProjectProxy();
	return resolveOllamaBaseUrl();
}

/**
 * Flatten a message for Ollama's API.
 *
 * Ollama's /api/chat expects `content` to be a plain string. For vision-capable
 * models it also accepts an `images` array of raw base64 strings (no data URL
 * prefix). OpenAI-style array content (content: [{type, text}, {type, image_url}])
 * is NOT supported and returns a 400 Bad Request.
 *
 * - Text-only messages: content stays a string.
 * - Array messages: text parts joined, image_url base64 payloads moved to `images`, still as
 *   data URLs, because that is how the personal-data gate knows an image. `bareImages` strips
 *   the prefix, after the gate.
 */
function flattenMessage(m: Message): object {
	if (typeof m.content === "string") {
		return { role: m.role, content: m.content };
	}
	const parts = m.content as MessageContentPart[];
	const text = parts
		.filter((p) => p.type === "text")
		.map((p) => p.text ?? "")
		.join("\n");
	const images = parts
		.filter((p) => p.type === "image_url")
		.map((p) => (p as any).image_url?.url ?? "");
	const out: Record<string, unknown> = { role: m.role, content: text };
	if (images.length > 0) out.images = images;
	return out;
}

/** Strip the "data:image/...;base64," prefix Ollama does not want. */
function bareImages(m: object): object {
	const { images } = m as { images?: string[] };
	if (!images) return m;
	return { ...m, images: images.map((url) => /^data:[^;]+;base64,(.+)$/s.exec(url)?.[1] ?? url) };
}

export class OllamaClient implements LLMClient {
	private baseUrl: string;
	private model: string;

	constructor(model: string, baseUrl?: string) {
		this.model = model;
		this.baseUrl = resolveBaseUrl(baseUrl);
	}

	/**
	 * A cloud model behind the local Ollama, or an Ollama on another machine, gets pseudonyms
	 * (#182); a model on this machine gets the text as it is.
	 */
	private outbound(messages: object[], tools?: object[]) {
		return outboundFor("ollama", this.model, this.baseUrl, messages, tools);
	}

	async chat(messages: Message[], tools?: object[]): Promise<LLMResponse> {
		assertOllamaLocal(this.model);
		const out = this.outbound(messages.map(flattenMessage), tools);
		const ac = new AbortController();
		const timer = setTimeout(() => ac.abort(), 60_000); // 60s hard cap

		let response: Response;
		try {
			response = await fetch(`${this.baseUrl}/api/chat`, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					model: this.model,
					messages: out.messages.map(bareImages),
					tools: tools && out.tools,
					stream: false,
				}),
				signal: ac.signal,
			});
		} catch (err: any) {
			clearTimeout(timer);
			if (err?.name === "AbortError") throw new Error("Ollama error: request timed out after 60s");
			throw err;
		}
		clearTimeout(timer);

		if (!response.ok) {
			throw new Error(`Ollama error: ${response.statusText}`);
		}

		const data = deanonymizeDeep(await response.json(), out.map);

		return {
			...data,
			usage: {
				prompt_tokens: data.prompt_eval_count,
				completion_tokens: data.eval_count,
				total_tokens: (data.prompt_eval_count || 0) + (data.eval_count || 0),
				prompt_eval_count: data.prompt_eval_count,
				eval_count: data.eval_count,
			},
		};
	}

	async generate(prompt: string): Promise<string> {
		assertOllamaLocal(this.model);
		const out = this.outbound([{ role: "user", content: prompt }]);
		// modelFetch: no hidden Bun 300 s cap; EIGHT_TURN_TIMEOUT_MS bounds the step.
		const response = await modelFetch(`${this.baseUrl}/api/generate`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				model: this.model,
				prompt: (out.messages[0] as { content: string }).content,
				stream: false,
			}),
		});

		if (!response.ok) {
			throw new Error(`Ollama error: ${response.statusText}`);
		}

		return deanonymizeDeep(await response.json(), out.map).response;
	}

	async isAvailable(): Promise<boolean> {
		return createOllamaServer({ baseUrl: this.baseUrl }).isHealthy();
	}
}
