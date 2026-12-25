/**
 * A hosted model names its own tool calls, often with UUIDs. Some look like a phone number, and
 * the personal-data gate then refused the whole request (#184). fetch is a stub: nothing leaves.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { generateText, jsonSchema, stepCountIs, tool } from "ai";
import { verifyClean } from "../permissions/pii-anonymizer";
import { gateOutboundRequest } from "./pii-egress";
import { createModel } from "./providers";

const HOSTED = "https://api.hosted-model.example/v1";
const PHONE = "+353 86 123 4567";

/** A UUID the gate takes for personal data, as a host could send one. */
function awkwardUuid(): string {
	for (;;) {
		const id = crypto.randomUUID();
		if (!verifyClean(id)) return id;
	}
}
const turn = (ids: string[], text = "ok") => [
	{
		role: "assistant",
		content: "",
		tool_calls: ids.map((id) => ({
			id,
			type: "function",
			function: { name: "look", arguments: "{}" },
		})),
	},
	...ids.map((id) => ({ role: "tool", tool_call_id: id, content: text })),
];
type Sent = { tool_calls?: { id: string }[]; tool_call_id?: string; content: string };

const realFetch = globalThis.fetch;
afterEach(() => {
	globalThis.fetch = realFetch;
});

describe("tool-call ids from the host (#184)", () => {
	test("every UUID gets through, and each call still matches its own result", () => {
		for (let i = 0; i < 1000; i++) {
			const ids = [crypto.randomUUID(), crypto.randomUUID()];
			const out = gateOutboundRequest(turn(ids), [], HOSTED).messages as unknown as Sent[];
			const calls = out[0].tool_calls?.map((c) => c.id) ?? [];
			expect(calls).toEqual([out[1].tool_call_id ?? "", out[2].tool_call_id ?? ""]);
			expect(new Set(calls).size).toBe(2);
		}
	});

	test("an id with no personal data's shape is left as the host wrote it", () => {
		const out = gateOutboundRequest(turn(["call_abc"]), [], HOSTED).messages;
		expect(out).toEqual(turn(["call_abc"]));
	});

	test("a real phone number is still masked in the text, and never sent as an id", () => {
		const out = JSON.stringify(
			gateOutboundRequest(turn([awkwardUuid()], `Call ${PHONE}`), [], HOSTED).messages,
		);
		expect(out).toContain("Call ");
		expect(out).not.toContain(PHONE);
		expect(JSON.stringify(gateOutboundRequest(turn([PHONE]), [], HOSTED).messages)).not.toContain(
			PHONE,
		);
	});

	test("a tool turn finishes when the host names the call with such a UUID", async () => {
		const id = awkwardUuid();
		const bodies: { messages: Sent[] }[] = [];
		globalThis.fetch = (async (_url: string, init?: RequestInit) => {
			bodies.push(JSON.parse(String(init?.body)));
			const first = bodies.length === 1;
			const call = { id, type: "function", function: { name: "look", arguments: "{}" } };
			return Response.json({
				id: "x",
				object: "chat.completion",
				created: 0,
				model: "m",
				choices: [
					{
						index: 0,
						message: {
							role: "assistant",
							content: first ? "" : "Done.",
							...(first ? { tool_calls: [call] } : {}),
						},
						finish_reason: first ? "tool_calls" : "stop",
					},
				],
				usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
			});
		}) as unknown as typeof fetch;
		const r = await generateText({
			model: createModel({ name: "cell", model: "m", baseURL: HOSTED, apiKey: "k-test" }),
			prompt: "hi",
			maxRetries: 0,
			stopWhen: stepCountIs(3),
			tools: {
				look: tool({
					inputSchema: jsonSchema({ type: "object", properties: {} }),
					execute: async () => "seen",
				}),
			},
		});
		expect(r.text).toBe("Done.");
		const [call, result] = bodies[1].messages.slice(-2);
		expect(result.tool_call_id).toBe(call.tool_calls?.[0].id);
	});
});
