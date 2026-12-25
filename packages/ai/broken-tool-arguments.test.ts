/**
 * Our own local model broke off a write_file call half way (24 Dec 2026). The SDK told it so, but kept the
 * broken text as the call's arguments, and llama-server refused every later request of that turn.
 */
import { afterEach, expect, test } from "bun:test";
import { type ModelMessage, generateText, jsonSchema, tool } from "ai";
import { createModel } from "./providers";

const realFetch = globalThis.fetch;
afterEach(() => {
	globalThis.fetch = realFetch;
});

test("a call with broken arguments goes back as an object, a good one unchanged", async () => {
	let sent: { messages: Array<{ tool_calls?: Array<{ function: { arguments: string } }> }>; tools: unknown[] };
	globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
		sent = JSON.parse(String(init?.body));
		return Response.json({
			id: "1",
			created: 0,
			model: "m",
			choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
		});
	}) as unknown as typeof fetch;
	const call = (toolCallId: string, input: unknown): ModelMessage[] => [
		{ role: "assistant", content: [{ type: "tool-call", toolCallId, toolName: "write_file", input }] },
		{
			role: "tool",
			content: [
				{ type: "tool-result", toolCallId, toolName: "write_file", output: { type: "text", value: "x" } },
			],
		},
	];
	await generateText({
		model: createModel({ name: "lmstudio", model: "m", baseURL: "http://127.0.0.1:9/v1" }),
		messages: [
			{ role: "user", content: "hi" },
			...call("a", '{"content":"import { exists'),
			...call("b", { path: "a.ts", content: "x" }),
		],
		tools: { write_file: tool({ inputSchema: jsonSchema({ properties: { path: { type: "string" } } }) }) },
	});
	const args = sent!.messages.flatMap((m) => m.tool_calls ?? []).map((c) => c.function.arguments);
	expect(args).toEqual(["{}", '{"path":"a.ts","content":"x"}']);
	// The same step still gives LM Studio the schema type it needs.
	expect(sent!.tools).toMatchObject([{ function: { parameters: { type: "object" } } }]);
});
