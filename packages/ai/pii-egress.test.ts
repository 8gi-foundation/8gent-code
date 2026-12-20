/**
 * #67: the text-tool path (buildTextToolCall) and the AI-SDK path (createModel)
 * must run the personal-data gate before a request leaves for a hosted base
 * URL, and must leave a local base URL exactly as it was.
 *
 * The endpoint is a fake fetch that records the outbound body; the real
 * request build, gate and response parse all run.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { generateText, streamText } from "ai";
import { createModel } from "./providers";
import { buildTextToolCall } from "./text-tool-endpoint";

const EMAIL = "alice.walker@example.org";
const MESSAGE = `Please email ${EMAIL} the release notes.`;
const HOSTED = "https://api.hosted-model.example/v1";

const realFetch = globalThis.fetch;
let sent: { url: string; body: string }[] = [];

beforeEach(() => {
	sent = [];
});
afterEach(() => {
	globalThis.fetch = realFetch;
});

/** Fake endpoint: records every outbound body, answers with `reply`. */
function fakeChat(reply: { content: string; toolArgs?: string }): void {
	globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
		sent.push({ url: String(input instanceof Request ? input.url : input), body: String(init?.body ?? "") });
		const message: Record<string, unknown> = { role: "assistant", content: reply.content };
		if (reply.toolArgs !== undefined) {
			message.tool_calls = [
				{ id: "call_1", type: "function", function: { name: "send_mail", arguments: reply.toolArgs } },
			];
		}
		return Response.json({
			id: "x",
			object: "chat.completion",
			created: 0,
			model: "m",
			choices: [{ index: 0, message, finish_reason: reply.toolArgs ? "tool_calls" : "stop" }],
			usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
		});
	}) as unknown as typeof fetch;
}

/** Fake streamed endpoint: the pseudonym arrives split across frames. */
function fakeStream(pieces: string[]): void {
	globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
		sent.push({ url: String(input instanceof Request ? input.url : input), body: String(init?.body ?? "") });
		const frames = pieces.map(
			(p) =>
				`data: ${JSON.stringify({ id: "x", object: "chat.completion.chunk", created: 0, model: "m", choices: [{ index: 0, delta: { content: p }, finish_reason: null }] })}\n\n`,
		);
		frames.push(
			`data: ${JSON.stringify({ id: "x", object: "chat.completion.chunk", created: 0, model: "m", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\n`,
			"data: [DONE]\n\n",
		);
		return new Response(frames.join(""), { headers: { "content-type": "text/event-stream" } });
	}) as unknown as typeof fetch;
}

describe("text-tool path (buildTextToolCall)", () => {
	const call = (baseUrl: string) =>
		buildTextToolCall({ provider: "cell", model: "m", baseUrl, apiKey: "k-test", idleMs: null, timeoutMs: 5_000 });

	test("hosted base URL: the outbound body carries the pseudonym, not the address", async () => {
		fakeChat({ content: "Done." });
		await call(HOSTED)([{ role: "user", content: MESSAGE }]);
		expect(sent).toHaveLength(1);
		expect(sent[0].body).not.toContain(EMAIL);
		expect(sent[0].body).toContain("[EMAIL_1]");
	});

	test("hosted base URL: the reply and its tool-call arguments come back with the real value", async () => {
		fakeChat({ content: "Sending to [EMAIL_1].", toolArgs: JSON.stringify({ to: "[EMAIL_1]" }) });
		const out = await call(HOSTED)([{ role: "user", content: MESSAGE }]);
		expect(out).toEqual({
			content: `Sending to ${EMAIL}.`,
			toolCalls: [{ name: "send_mail", arguments: { to: EMAIL } }],
		});
	});

	test("local base URL: the raw text goes out unchanged", async () => {
		for (const base of ["http://localhost:11434", "http://127.0.0.1:1234", "http://[::1]:8080"]) {
			sent = [];
			fakeChat({ content: "Done." });
			await call(base)([{ role: "user", content: MESSAGE }]);
			expect(JSON.parse(sent[0].body).messages[0].content).toBe(MESSAGE);
		}
	});

	test("fail closed: when the gate cannot run, nothing is sent and the reason is plain", async () => {
		fakeChat({ content: "Done." });
		const poison = { role: "user" as const } as { role: "user"; content: string };
		Object.defineProperty(poison, "content", {
			enumerable: true,
			get() {
				throw new Error("anonymizer failed mid-run");
			},
		});
		await expect(call(HOSTED)([poison])).rejects.toThrow(
			/Personal data could not be removed.*nothing was sent to api\.hosted-model\.example/,
		);
		expect(sent).toHaveLength(0);
	});
});

describe("AI-SDK path (createModel)", () => {
	const model = (baseURL: string) => createModel({ name: "cell", model: "m", baseURL, apiKey: "k-test" });

	test("hosted base URL: the outbound body carries the pseudonym, not the address", async () => {
		fakeChat({ content: "Done." });
		await generateText({ model: model(HOSTED), prompt: MESSAGE, maxRetries: 0 });
		expect(sent).toHaveLength(1);
		expect(sent[0].body).not.toContain(EMAIL);
		expect(sent[0].body).toContain("[EMAIL_1]");
	});

	test("hosted base URL: a non-streamed reply comes back with the real value", async () => {
		fakeChat({ content: "Sending to [EMAIL_1]." });
		const r = await generateText({ model: model(HOSTED), prompt: MESSAGE, maxRetries: 0 });
		expect(r.text).toBe(`Sending to ${EMAIL}.`);
	});

	test("hosted base URL: a streamed reply restores a pseudonym split across frames", async () => {
		fakeStream(["Sending to [EM", "AIL_", "1]", " now."]);
		const r = streamText({ model: model(HOSTED), prompt: MESSAGE, maxRetries: 0 });
		expect(await r.text).toBe(`Sending to ${EMAIL} now.`);
		expect(sent[0].body).not.toContain(EMAIL);
	});

	test("local base URL: the raw text goes out unchanged", async () => {
		for (const base of ["http://localhost:11434/v1", "http://127.0.0.1:1234/v1", "http://[::1]:8080/v1"]) {
			sent = [];
			fakeChat({ content: "Done." });
			await generateText({ model: model(base), prompt: MESSAGE, maxRetries: 0 });
			expect(JSON.parse(sent[0].body).messages[0].content).toBe(MESSAGE);
		}
	});

	test("fail closed: personal data the gate cannot mask stops the request with a plain reason", async () => {
		fakeChat({ content: "Done." });
		// A tool-call id is never rewritten, so an address in it cannot be masked.
		const run = generateText({
			model: model(HOSTED),
			maxRetries: 0,
			messages: [
				{ role: "user", content: "hi" },
				{
					role: "assistant",
					content: [{ type: "tool-call", toolCallId: `id-${EMAIL}`, toolName: "send_mail", input: {} }],
				},
				{
					role: "tool",
					content: [
						{
							type: "tool-result",
							toolCallId: `id-${EMAIL}`,
							toolName: "send_mail",
							output: { type: "text", value: "ok" },
						},
					],
				},
			],
		});
		await expect(run).rejects.toThrow(/Personal data could not be removed.*nothing was sent to api\.hosted-model\.example/);
		expect(sent).toHaveLength(0);
	});
});
