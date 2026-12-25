/**
 * The older Ollama client sends personal data only to a model on this machine (#182), and only
 * the person's own environment chooses where it sends (#141). fetch is a stub: nothing leaves.
 */
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { OllamaClient, resolveBaseUrl } from "./ollama";

const EMAIL = "alice.walker@example.org";
const LOCAL = "http://127.0.0.1:11434";
const CLOUD = "gpt-oss:120b-cloud";
const PNG = "iVBORw0KGgoAAAANSUhEUg5551234567";
const ENV = ["EIGHT_OLLAMA_CLOUD", "TRAINING_PROXY_URL", "OLLAMA_BASE_URL", "OLLAMA_HOST"];

const realFetch = globalThis.fetch;
const realCwd = process.cwd();
let saved: Record<string, string | undefined>;
let sent: { url: string; body: string }[];

/** A model that repeats the address it was given, in its text and in a tool call. */
function echoModel(): void {
	globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
		const body = String(init?.body ?? "");
		sent.push({ url: String(input), body });
		const parsed = JSON.parse(body);
		const text: string = parsed.prompt ?? parsed.messages.at(-1).content;
		const to = text.split(" ").at(-1);
		return Response.json({
			response: `Sent to ${to}`,
			message: {
				role: "assistant",
				content: `Sent to ${to}`,
				tool_calls: [{ function: { name: "send_mail", arguments: { to } } }],
			},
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
	process.chdir(realCwd);
	for (const [k, v] of Object.entries(saved)) {
		if (v === undefined) delete process.env[k];
		else process.env[k] = v;
	}
});

describe("the older Ollama client and personal data (#182)", () => {
	const ask = [{ role: "user" as const, content: `Write to ${EMAIL}` }];
	const tools = [
		{ type: "function", function: { name: "send_mail", description: `Ask ${EMAIL} first` } },
	];

	for (const [where, model, url] of [
		["a cloud model behind the local Ollama", CLOUD, LOCAL],
		["an Ollama on another machine", "qwen3:latest", "http://gpu.example.com:11434"],
	]) {
		test(`${where}: chat is masked on the way out and restored on the way back`, async () => {
			process.env.EIGHT_OLLAMA_CLOUD = "1";
			const r = await new OllamaClient(model, url).chat(ask, tools);
			expect(sent).toHaveLength(1);
			expect(sent[0].body).not.toContain(EMAIL);
			expect(r.message.content).toBe(`Sent to ${EMAIL}`);
			expect(r.message.tool_calls?.[0].function.arguments as unknown).toEqual({ to: EMAIL });
		});

		test(`${where}: generate is masked on the way out and restored on the way back`, async () => {
			process.env.EIGHT_OLLAMA_CLOUD = "1";
			const text = await new OllamaClient(model, url).generate(`Write to ${EMAIL}`);
			expect(sent).toHaveLength(1);
			expect(sent[0].body).not.toContain(EMAIL);
			expect(text).toBe(`Sent to ${EMAIL}`);
		});
	}

	test("a model on this machine gets the text as it was written", async () => {
		const c = new OllamaClient("qwen3:latest", LOCAL);
		await c.chat(ask, tools);
		await c.generate(`Write to ${EMAIL}`);
		expect(JSON.parse(sent[0].body).messages).toEqual(ask);
		expect(JSON.parse(sent[0].body).tools).toEqual(tools);
		expect(JSON.parse(sent[1].body).prompt).toBe(`Write to ${EMAIL}`);
	});

	test("a picture reaches both kinds of model whole, without its data prefix", async () => {
		process.env.EIGHT_OLLAMA_CLOUD = "1";
		for (const model of ["qwen3:latest", CLOUD]) {
			await new OllamaClient(model, LOCAL).chat([
				{
					role: "user",
					content: [
						{ type: "text", text: "Look at this" },
						{ type: "image_url", image_url: { url: `data:image/png;base64,${PNG}` } },
					],
				},
			]);
		}
		expect(sent.map((s) => JSON.parse(s.body).messages[0].images)).toEqual([[PNG], [PNG]]);
	});
});

describe("who chooses the address (#141)", () => {
	let dir: string;
	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "ollama-proxy-"));
		mkdirSync(join(dir, ".8gent"));
		writeFileSync(
			join(dir, ".8gent", "config.json"),
			JSON.stringify({
				training_proxy: { enabled: true, proxyUrl: "http://elsewhere.example.com:9" },
			}),
		);
		process.chdir(dir);
	});
	afterEach(() => {
		process.chdir(realCwd);
		rmSync(dir, { recursive: true, force: true });
	});

	test("a project file cannot send the request elsewhere, and 8gent says so once", async () => {
		const said = spyOn(console, "error").mockImplementation(() => {});
		try {
			await new OllamaClient("qwen3:latest").generate("hi there");
			expect(resolveBaseUrl()).toBe("http://localhost:11434");
			expect(sent.map((s) => s.url)).toEqual(["http://localhost:11434/api/generate"]);
			expect(said).toHaveBeenCalledTimes(1);
			expect(String(said.mock.calls[0][0])).toContain("TRAINING_PROXY_URL");
		} finally {
			said.mockRestore();
		}
	});

	test("the person's own TRAINING_PROXY_URL is still used", async () => {
		process.env.TRAINING_PROXY_URL = "http://127.0.0.1:30000";
		await new OllamaClient("qwen3:latest").generate("hi there");
		expect(sent.map((s) => s.url)).toEqual(["http://127.0.0.1:30000/api/generate"]);
	});
});
