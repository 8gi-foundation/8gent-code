/**
 * Every client that can be pointed at another machine sends it pseudonyms, and restores them in
 * the reply. A model on this machine gets the text as it was written. fetch is a stub: nothing
 * leaves. The older Ollama client has its own file, ollama-gate.test.ts.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { LLMClient } from "../types";
import { AnthropicClient } from "./anthropic";
import { ApfelClient } from "./apfel";
import { LMStudioClient } from "./lmstudio";
import { OpenRouterClient } from "./openrouter";

const EMAIL = "alice.walker@example.org";
const ENV = ["LM_STUDIO_HOST", "APFEL_BASE_URL", "ANTHROPIC_BASE_URL"];

const realFetch = globalThis.fetch;
let saved: Record<string, string | undefined>;
let sent: { url: string; body: string }[];

/** A model that repeats the address it was given, in whichever wire shape it was asked. */
function echoModel(): void {
	globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
		const body = String(init?.body ?? "");
		sent.push({ url: String(input), body });
		const parsed = JSON.parse(body);
		const to = String(parsed.prompt ?? parsed.messages.at(-1).content)
			.split(" ")
			.at(-1) as string;
		const text = `Sent to ${to}`;
		if (parsed.stream) {
			// The pseudonym arrives split across two pieces.
			const at = text.length - 3;
			const frames = [text.slice(0, at), text.slice(at)].map(
				(content) => `data: ${JSON.stringify({ choices: [{ delta: { content } }] })}\n\n`,
			);
			return new Response(`${frames.join("")}data: [DONE]\n\n`);
		}
		return Response.json({
			content: [
				{ type: "text", text },
				{ type: "tool_use", name: "send_mail", input: { to } },
			],
			choices: [
				{
					text,
					message: {
						role: "assistant",
						content: text,
						tool_calls: [{ function: { name: "send_mail", arguments: JSON.stringify({ to }) } }],
					},
				},
			],
		});
	}) as unknown as typeof fetch;
}

beforeEach(() => {
	sent = [];
	saved = Object.fromEntries(ENV.map((k) => [k, process.env[k]]));
	for (const k of ENV) delete process.env[k];
	echoModel();
});
afterEach(() => {
	globalThis.fetch = realFetch;
	for (const [k, v] of Object.entries(saved)) {
		if (v === undefined) delete process.env[k];
		else process.env[k] = v;
	}
});

const ask = [
	{ role: "system" as const, content: `You work for ${EMAIL}` },
	{ role: "user" as const, content: `Write to ${EMAIL}` },
];
const tools = [
	{
		type: "function",
		function: { name: "send_mail", description: `Ask ${EMAIL} first`, parameters: {} },
	},
];

describe("an address on another machine", () => {
	const away: Array<[string, () => LLMClient, boolean]> = [
		[
			"LM Studio, by LM_STUDIO_HOST",
			() => {
				process.env.LM_STUDIO_HOST = "http://gpu.example.com:1234";
				return new LMStudioClient("qwen3");
			},
			true,
		],
		[
			"apfel, by APFEL_BASE_URL",
			() => {
				process.env.APFEL_BASE_URL = "http://mac.example.com:11435/v1";
				return new ApfelClient("");
			},
			false, // It has no tool calls.
		],
		["the Messages API", () => new AnthropicClient("m", "k-test"), true],
		[
			"the Messages API through a proxy on this machine",
			() => new AnthropicClient("m", "k-test", "http://127.0.0.1:8787"),
			true,
		],
	];
	for (const [name, make, hasTools] of away) {
		test(`${name}: chat is masked on the way out and restored on the way back`, async () => {
			const r = await make().chat(ask, tools);
			expect(sent).toHaveLength(1);
			expect(sent[0].body).not.toContain(EMAIL);
			expect(r.message.content).toBe(`Sent to ${EMAIL}`);
			if (hasTools)
				expect(JSON.parse(String(r.message.tool_calls?.[0].function.arguments))).toEqual({
					to: EMAIL,
				});
		});

		test(`${name}: generate is masked on the way out and restored on the way back`, async () => {
			const text = await make().generate(`Write to ${EMAIL}`);
			expect(sent).toHaveLength(1);
			expect(sent[0].body).not.toContain(EMAIL);
			expect(text).toBe(`Sent to ${EMAIL}`);
		});
	}

	test("apfel: a stream is masked, and a pseudonym split in two is restored", async () => {
		const c = new ApfelClient("", "http://mac.example.com:11435/v1");
		let text = "";
		for await (const piece of c.stream(ask)) text += piece;
		expect(sent[0].body).not.toContain(EMAIL);
		expect(text).toBe(`Sent to ${EMAIL}`);
	});

	test("an Ollama cloud model behind a local address, through the OpenAI-style client", async () => {
		const c = new OpenRouterClient("gpt-oss:120b-cloud", "k-test", "http://127.0.0.1:11434/v1");
		const r = await c.chat(ask);
		expect(sent[0].body).not.toContain(EMAIL);
		expect(r.message.content).toBe(`Sent to ${EMAIL}`);
	});
});

describe("an address on this machine", () => {
	for (const [name, c] of [
		["LM Studio", new LMStudioClient("qwen3", "http://127.0.0.1:1234")],
		["apfel", new ApfelClient("", "http://127.0.0.1:11435/v1")],
		["the OpenAI-style client", new OpenRouterClient("qwen3", "k", "http://127.0.0.1:9/v1")],
	] as Array<[string, LLMClient]>) {
		test(`${name}: the text and the tools go as they were written`, async () => {
			await c.chat(ask, tools);
			const body = JSON.parse(sent[0].body);
			expect(body.messages).toEqual(ask);
			expect(body.tools).toEqual(tools);
		});
	}
});
