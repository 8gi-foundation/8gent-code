/**
 * #67: the text-tool path (buildTextToolCall) and the AI-SDK path (createModel)
 * must run the personal-data gate before a request leaves for a hosted base
 * URL, and must leave a local base URL exactly as it was.
 *
 * The endpoint is a fake fetch that records the outbound body; the real
 * request build, gate and response parse all run.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { type JSONSchema7, generateText, jsonSchema, streamText, tool } from "ai";
import { piiGatedFetch } from "./pii-egress";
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
	const call = (baseUrl: string, provider = "cell") =>
		buildTextToolCall({ provider, model: "m", baseUrl, apiKey: "k-test", idleMs: null, timeoutMs: 5_000 });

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
			await call(base, "ollama")([{ role: "user", content: MESSAGE }]);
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
	const model = (baseURL: string, name = "cell") => createModel({ name, model: "m", baseURL, apiKey: "k-test" });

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
			await generateText({ model: model(base, "ollama"), prompt: MESSAGE, maxRetries: 0 });
			expect(JSON.parse(sent[0].body).messages[0].content).toBe(MESSAGE);
		}
	});

	test("fail closed: personal data the gate cannot mask stops the request with a plain reason", async () => {
		fakeChat({ content: "Done." });
		// A called tool's name is never rewritten, so an address in it cannot be masked.
		const run = generateText({
			model: model(HOSTED),
			maxRetries: 0,
			messages: [
				{ role: "user", content: "hi" },
				{
					role: "assistant",
					content: [{ type: "tool-call", toolCallId: "call_1", toolName: `send-${EMAIL}`, input: {} }],
				},
				{
					role: "tool",
					content: [
						{
							type: "tool-result",
							toolCallId: "call_1",
							toolName: `send-${EMAIL}`,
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

/** Ollama takes a cloud model on localhost and forwards it, so the address alone proves nothing. */
describe("a model that does not run here, behind a local address", () => {
	const LOCAL = "http://127.0.0.1:11434/v1";
	const paths: [string, (provider: string, model: string) => Promise<string>][] = [
		[
			"text-tool path",
			async (provider, model) => {
				const call = buildTextToolCall({ provider, model, baseUrl: LOCAL, idleMs: null, timeoutMs: 5_000 });
				const out = await call([{ role: "user", content: MESSAGE }]);
				return typeof out === "string" ? out : out.content;
			},
		],
		[
			"AI-SDK path",
			async (name, model) =>
				(await generateText({ model: createModel({ name, model, baseURL: LOCAL }), prompt: MESSAGE, maxRetries: 0 }))
					.text,
		],
	];
	for (const [label, ask] of paths) {
		for (const tag of ["gpt-oss:120b-cloud", "glm-4.6:cloud"])
			test(`${label}: ${tag} gets the pseudonym, and the reply comes back with the real value`, async () => {
				fakeChat({ content: "Sending to [EMAIL_1]." });
				expect(await ask("ollama", tag)).toBe(`Sending to ${EMAIL}.`);
				expect(sent).toHaveLength(1);
				expect(sent[0].url).toStartWith(LOCAL);
				expect(sent[0].body).not.toContain(EMAIL);
				expect(sent[0].body).toContain("[EMAIL_1]");
			});

		test(`${label}: a plain local model on the same address is untouched`, async () => {
			fakeChat({ content: "Done." });
			await ask("ollama", "qwen3:14b");
			expect(sent).toHaveLength(1);
			expect(sent[0].body).toContain(EMAIL);
		});

		test(`${label}: a provider we cannot place on this machine is gated, as in the other privacy checks`, async () => {
			fakeChat({ content: "Done." });
			await ask("cell", "m");
			expect(sent).toHaveLength(1);
			expect(sent[0].body).not.toContain(EMAIL);
		});
	}
});

/**
 * #96 F1 and F2: tool declarations are masked (not verified) on both hosted
 * paths, and only image base64 skips the gate among data: strings.
 */
describe("tool declarations and data: strings (#96)", () => {
	// A Title Case tool name: FULLNAME_RE would refuse it if tool strings were verified.
	const TOOL_NAME = "Send Report";
	const TOOL_DESC = `Mails the weekly report to ${EMAIL}.`;
	const PARAM_DESC = `Recipient, for example ${EMAIL}`;

	const assertMaskedTool = (fn: { name?: unknown; description?: unknown; parameters?: unknown }) => {
		expect(fn.name).toBe(TOOL_NAME);
		expect(fn.description).toMatch(/^Mails the weekly report to \[EMAIL_\d+\]\.$/);
		const p = fn.parameters as { properties: { to: { description: string; enum: string[] } }; required: string[] };
		expect(p.properties.to.description).toMatch(/^Recipient, for example \[EMAIL_\d+\]$/);
		expect(p.properties.to.enum).toEqual([expect.stringMatching(/^\[EMAIL_\d+\]$/), "team"]);
		expect(p.required).toEqual(["to"]);
	};
	const PARAMS: JSONSchema7 = {
		type: "object",
		properties: {
			to: { type: "string", description: PARAM_DESC, enum: [EMAIL, "team"] },
			// A parameter named like a schema keyword is still masked.
			type: { type: "string", description: `Copy to ${EMAIL}` },
		},
		required: ["to"],
	};

	test("text-tool path: tool and parameter descriptions reach the hosted endpoint masked, name unchanged", async () => {
		fakeChat({ content: "Done." });
		const call = buildTextToolCall({
			provider: "ollama",
			model: "m",
			baseUrl: HOSTED,
			apiKey: "k-test",
			idleMs: null,
			timeoutMs: 5_000,
			tools: [{ name: TOOL_NAME, description: TOOL_DESC, parameters: { ...PARAMS } }],
		});
		expect(await call([{ role: "user", content: "hi" }])).toBe("Done.");
		expect(sent).toHaveLength(1);
		expect(sent[0].body).not.toContain(EMAIL);
		const body = JSON.parse(sent[0].body);
		expect(body.tools).toHaveLength(1);
		assertMaskedTool(body.tools[0].function);
	});

	test("AI-SDK path: tool and parameter descriptions reach the hosted endpoint masked, name unchanged", async () => {
		fakeChat({ content: "Done." });
		const model = createModel({ name: "cell", model: "m", baseURL: HOSTED, apiKey: "k-test" });
		const r = await generateText({
			model,
			prompt: "hi",
			maxRetries: 0,
			tools: { [TOOL_NAME]: tool({ description: TOOL_DESC, inputSchema: jsonSchema(PARAMS) }) },
		});
		expect(r.text).toBe("Done.");
		expect(sent).toHaveLength(1);
		expect(sent[0].body).not.toContain(EMAIL);
		const body = JSON.parse(sent[0].body);
		expect(body.tools).toHaveLength(1);
		assertMaskedTool(body.tools[0].function);
	});

	test("legacy `functions` field: masked the same way, name unchanged", async () => {
		fakeChat({ content: "Done." });
		const gated = piiGatedFetch(globalThis.fetch);
		await gated(`${HOSTED}/chat/completions`, {
			method: "POST",
			body: JSON.stringify({
				model: "m",
				messages: [{ role: "user", content: "hi" }],
				functions: [{ name: TOOL_NAME, description: TOOL_DESC, parameters: PARAMS }],
			}),
		});
		expect(sent).toHaveLength(1);
		expect(sent[0].body).not.toContain(EMAIL);
		assertMaskedTool(JSON.parse(sent[0].body).functions[0]);
	});

	test("a data:text/plain string carrying an address is masked, not skipped", async () => {
		fakeChat({ content: "Done." });
		const call = buildTextToolCall({ provider: "cell", model: "m", baseUrl: HOSTED, apiKey: "k-test", idleMs: null, timeoutMs: 5_000 });
		await call([{ role: "user", content: "see attached", images: [`data:text/plain,${EMAIL}`] }]);
		expect(sent).toHaveLength(1);
		expect(sent[0].body).not.toContain(EMAIL);
		const parts = JSON.parse(sent[0].body).messages[0].content;
		expect(parts[1].image_url.url).toMatch(/^data:text\/plain,\[EMAIL_\d+\]$/);
	});

	test("a data:image/png;base64 string is passed through byte for byte", async () => {
		fakeChat({ content: "Done." });
		// The payload holds a card-shaped digit run: masking or verifying it would change or refuse it.
		const png = "data:image/png;base64,iVBORw0KGgo+4111111111111111/AAAANSUhEUgAAAAE=";
		const call = buildTextToolCall({ provider: "cell", model: "m", baseUrl: HOSTED, apiKey: "k-test", idleMs: null, timeoutMs: 5_000 });
		await call([{ role: "user", content: "see attached", images: [png] }]);
		expect(sent).toHaveLength(1);
		expect(JSON.parse(sent[0].body).messages[0].content[1].image_url.url).toBe(png);
	});
});

describe("response_format, metadata, user and a non-array tools (#96 item 7)", () => {
	const PHONE = "+353 87 123 4567";
	const gatedSend = async (extra: Record<string, unknown>) => {
		fakeChat({ content: "Done." });
		const gated = piiGatedFetch(globalThis.fetch);
		await gated(`${HOSTED}/chat/completions`, {
			method: "POST",
			body: JSON.stringify({ model: "m", messages: [{ role: "user", content: "hi" }], ...extra }),
		});
		expect(sent).toHaveLength(1);
		expect(sent[0].body).not.toContain(EMAIL);
		expect(sent[0].body).not.toContain(PHONE);
		return JSON.parse(sent[0].body);
	};

	test("response_format.json_schema: descriptions and titles at any depth are masked, identifiers are not", async () => {
		const body = await gatedSend({
			response_format: {
				type: "json_schema",
				json_schema: {
					name: "Contact_Card",
					description: `Card for ${EMAIL}`,
					strict: true,
					schema: {
						type: "object",
						title: `Owner ${EMAIL}`,
						properties: {
							email: { type: "string", description: `Reach them at ${EMAIL} or ${PHONE}` },
							kind: { type: "string", enum: ["work", "home"] },
							nested: { type: "object", properties: { description: { type: "string", description: `Call ${PHONE}` } } },
						},
						required: ["email"],
					},
				},
			},
		});
		const js = body.response_format.json_schema;
		expect(js.name).toBe("Contact_Card");
		expect(js.description).toMatch(/^Card for \[EMAIL_\d+\]$/);
		expect(js.schema.title).toMatch(/^Owner \[EMAIL_\d+\]$/);
		expect(js.schema.properties.email.description).toMatch(/^Reach them at \[EMAIL_\d+\] or \[PHONE_\d+\]$/);
		expect(js.schema.properties.nested.properties.description.description).toMatch(/^Call \[PHONE_\d+\]$/);
		expect(js.schema.properties.kind.enum).toEqual(["work", "home"]);
		expect(js.schema.required).toEqual(["email"]);
		expect(js.strict).toBe(true);
	});

	test("metadata: every string value is masked, keys kept", async () => {
		const body = await gatedSend({ metadata: { session: "s-1", note: `Mail ${EMAIL}`, deep: { who: PHONE } } });
		expect(body.metadata.session).toBe("s-1");
		expect(body.metadata.note).toMatch(/^Mail \[EMAIL_\d+\]$/);
		expect(body.metadata.deep.who).toMatch(/^\[PHONE_\d+\]$/);
	});

	test("user: the end-user string is masked", async () => {
		const body = await gatedSend({ user: EMAIL });
		expect(body.user).toMatch(/^\[EMAIL_\d+\]$/);
	});

	test("a non-array tools object is masked, names and keys kept", async () => {
		const body = await gatedSend({
			tools: { send_mail: { type: "function", description: `Mails ${EMAIL}`, parameters: { type: "object", properties: { to: { type: "string", description: `e.g. ${PHONE}` } } } } },
		});
		expect(body.tools.send_mail.type).toBe("function");
		expect(body.tools.send_mail.description).toMatch(/^Mails \[EMAIL_\d+\]$/);
		expect(body.tools.send_mail.parameters.properties.to.description).toMatch(/^e\.g\. \[PHONE_\d+\]$/);
	});

	test("a clean request is unchanged", async () => {
		const body = await gatedSend({ user: "u-42", metadata: { k: "v" }, response_format: { type: "json_object" } });
		expect(body.user).toBe("u-42");
		expect(body.metadata).toEqual({ k: "v" });
		expect(body.response_format).toEqual({ type: "json_object" });
	});
});

describe("every other top-level field (#96 item 7, fix round 1)", () => {
	const SEND = async (extra: Record<string, unknown>) => {
		fakeChat({ content: "Done." });
		await piiGatedFetch(globalThis.fetch)(`${HOSTED}/chat/completions`, {
			method: "POST",
			body: JSON.stringify({ model: "m", messages: [{ role: "user", content: "hi" }], ...extra }),
		});
		expect(sent).toHaveLength(1);
		expect(sent[0].body).not.toContain(EMAIL);
		return JSON.parse(sent[0].body);
	};
	const MASK = /\[EMAIL_\d+\]/;
	const schema = (props: Record<string, unknown>) => ({
		response_format: { type: "json_schema", json_schema: { name: "Card", schema: { type: "object", properties: { a: { type: "string", ...props } }, required: ["a"] } } },
	});
	const prop = (b: { response_format: { json_schema: { schema: { properties: { a: Record<string, unknown> } } } } }) => b.response_format.json_schema.schema.properties.a;

	test("response_format examples are masked", async () => {
		expect(JSON.stringify(prop(await SEND(schema({ examples: [EMAIL, "x"] }))).examples)).toMatch(MASK);
	});
	test("response_format $comment is masked", async () => {
		expect(prop(await SEND(schema({ $comment: `from ${EMAIL}` }))).$comment).toMatch(MASK);
	});
	test("response_format default is masked", async () => {
		expect(prop(await SEND(schema({ default: EMAIL }))).default).toMatch(MASK);
	});
	test("response_format const is masked", async () => {
		expect(prop(await SEND(schema({ const: EMAIL }))).const).toMatch(MASK);
	});
	test("response_format enum is masked, identifiers in it pass through", async () => {
		expect(prop(await SEND(schema({ enum: [EMAIL, "work"] }))).enum).toEqual([expect.stringMatching(MASK), "work"]);
	});
	test("response_format name, type and required stay", async () => {
		const b = await SEND(schema({ description: EMAIL }));
		expect(b.response_format.type).toBe("json_schema");
		expect(b.response_format.json_schema.name).toBe("Card");
		expect(b.response_format.json_schema.schema.required).toEqual(["a"]);
	});
	test("tool_choice is masked, function name stays", async () => {
		const b = await SEND({ tool_choice: { type: "function", function: { name: "send" }, hint: EMAIL } });
		expect(b.tool_choice.function.name).toBe("send");
		expect(b.tool_choice.type).toBe("function");
		expect(b.tool_choice.hint).toMatch(MASK);
	});
	test("stop is masked", async () => {
		expect((await SEND({ stop: [EMAIL, "END"] })).stop).toEqual([expect.stringMatching(MASK), "END"]);
	});
	test("prediction is masked", async () => {
		expect((await SEND({ prediction: { type: "content", content: `Dear ${EMAIL}` } })).prediction.content).toMatch(MASK);
	});
	test("function_call is masked", async () => {
		expect((await SEND({ function_call: { name: "send", note: EMAIL } })).function_call.note).toMatch(MASK);
	});
	test("instructions and an unknown vendor field are masked", async () => {
		const b = await SEND({ instructions: `Write to ${EMAIL}`, vendor_ext: { deep: [EMAIL] } });
		expect(b.instructions).toMatch(MASK);
		expect(b.vendor_ext.deep[0]).toMatch(MASK);
	});
	test("a non-array functions field is masked", async () => {
		expect((await SEND({ functions: { f: { description: EMAIL } } })).functions.f.description).toMatch(MASK);
	});
	test("known-safe scalars stay byte for byte", async () => {
		const extra = { stream: false, temperature: 0.2, top_p: 1, n: 1, seed: 7, max_tokens: 50, stream_options: { include_usage: true }, parallel_tool_calls: true };
		const b = await SEND(extra);
		expect(b).toMatchObject({ model: "m", ...extra });
	});
});
