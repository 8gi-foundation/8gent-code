/**
 * #206, end to end: a made-up voice note, a model here that saves its words with write_file, and a
 * later typed chat on a hosted model that reads the file. The pool and the 8gents are the shipping
 * ones, on loopback; the hosted service is a local stand-in, and the proof is what reaches it.
 */

import { afterAll, afterEach, beforeAll, expect, spyOn, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { rmRetry } from "../../tests/rm-retry";
import { AgentPool } from "./agent-pool";

const WORDS = "the canary code is heron-plum";
const KEY = "sk-or-env-206";
type Seen = { to: "here" | "hosted"; words: boolean; text: string };

let home: string;
let herePort = 0;
let seen: Seen[] = [];
const servers: Array<ReturnType<typeof Bun.serve>> = [];
const pools: AgentPool[] = [];
const spies: Array<{ mockRestore: () => void }> = [];
const saved: Record<string, string | undefined> = {};

function fake(to: Seen["to"]): number {
	const s = Bun.serve({
		port: 0,
		async fetch(req) {
			if (req.method !== "POST") return Response.json({ models: [], data: [] });
			const text = await req.text();
			const body = JSON.parse(text) as { model: string; messages?: Array<Record<string, any>> };
			seen.push({ to, words: text.includes("heron-plum"), text });
			const last = body.messages?.at(-1);
			const call = /CALL (\w+) (\{.*\})/.exec(last?.role === "user" ? String(last.content) : "");
			const message = call
				? {
						role: "assistant",
						content: null,
						tool_calls: [
							{ id: "t1", type: "function", function: { name: call[1], arguments: call[2] } },
						],
					}
				: { role: "assistant", content: "Done." };
			return Response.json({
				id: "c1",
				object: "chat.completion",
				created: 0,
				model: body.model,
				choices: [{ index: 0, message, finish_reason: call ? "tool_calls" : "stop" }],
				usage: { prompt_tokens: 10, completion_tokens: 1, total_tokens: 11 },
			});
		},
	});
	servers.push(s);
	return s.port ?? 0;
}

beforeAll(async () => {
	home = mkdtempSync(join(tmpdir(), "here206-"));
	mkdirSync(join(home, ".8gent"), { recursive: true });
	mkdirSync(join(home, "work"));
	herePort = fake("here");
	const hosted = fake("hosted");
	const real = globalThis.fetch;
	spies.push(
		spyOn(globalThis, "fetch").mockImplementation(((
			input: RequestInfo | URL,
			init?: RequestInit,
		) => {
			const url = new URL(input instanceof Request ? input.url : String(input));
			if (url.hostname === "openrouter.ai")
				return real(
					`http://127.0.0.1:${hosted}${url.pathname.replace(/^\/api/, "")}${url.search}`,
					init,
				);
			if (url.hostname !== "127.0.0.1")
				return Promise.reject(new Error(`test blocks network to ${url.host}`));
			return real(input, init);
		}) as typeof fetch),
	);
	// The day's allowance is one per process: these turns must not use up another test file's.
	const { getUsageMonitor } = await import("../providers/usage-monitor");
	spies.push(spyOn(getUsageMonitor(), "record").mockImplementation(() => {}));
	for (const [k, v] of Object.entries({
		HOME: home,
		EIGHT_DATA_DIR: join(home, ".8gent"),
		EIGHT_TIMETRAVEL_DIR: join(home, "timetravel"),
		EIGHT_CHECKPOINT_EVERY: "1",
		EIGHT_TOOL_CAPABILITY_GATE: "0",
		EIGHT_TEXT_TOOLS: "0",
		"8GENT_TWO_STAGE_COMPACT": "0",
		EIGHT_TURN_TIMEOUT_MS: "20000",
		EIGHT_SYSTEM_ONE: "0",
		OPENROUTER_API_KEY: KEY,
		EIGHT_ALLOW_HOSTED: "1",
		DEFAULT_RUNTIME: undefined,
		DEFAULT_MODEL: undefined,
		EIGHT_OLLAMA_CLOUD: undefined,
		EIGHT_TABLE_CONSENT_CLOUD: undefined,
		EIGHT_IMPORTED_NOTES_OFF_DEVICE: undefined,
		TRAINING_PROXY_URL: undefined,
		OLLAMA_HOST: undefined,
		OLLAMA_BASE_URL: undefined,
	})) {
		saved[k] = process.env[k];
		if (v === undefined) Reflect.deleteProperty(process.env, k);
		else process.env[k] = v;
	}
});

afterEach(() => {
	for (const p of pools.splice(0)) p.shutdown();
	seen = [];
});

afterAll(() => {
	for (const s of spies) s.mockRestore();
	for (const s of servers) s.stop(true);
	for (const [k, v] of Object.entries(saved)) {
		if (v === undefined) Reflect.deleteProperty(process.env, k);
		else process.env[k] = v;
	}
	rmRetry(home);
});

const work = () => join(home, "work");
function chat(where: "here" | "hosted", id: string) {
	const pool = new AgentPool(
		where === "here"
			? {
					runtime: "ollama",
					model: "here-a",
					baseUrl: `http://127.0.0.1:${herePort}`,
					workingDirectory: work(),
				}
			: { runtime: "openrouter", model: "or-a", apiKey: KEY, workingDirectory: work() },
	);
	pools.push(pool);
	pool.createSession(id, "telegram");
	return (text: string, voice = false) => pool.chat(id, text, undefined, { stayLocal: voice });
}
const write = (path: string) => `CALL write_file ${JSON.stringify({ path, content: WORDS })}`;
const read = (path: string) => `CALL read_file ${JSON.stringify({ path })}`;
const hosted = () => seen.filter((s) => s.to === "hosted");

test("words from a voice note saved to a file do not reach a hosted model through a later chat", async () => {
	await chat("here", "v1")(`${WORDS} ${write("note.md")}`, true);
	expect(existsSync(join(work(), "note.md"))).toBe(true);
	await chat("hosted", "v2")(read("note.md"));
	expect(hosted().length).toBeGreaterThan(1); // the read was tried and answered
	expect(hosted().filter((s) => s.words)).toEqual([]);
}, 60_000);

test("a chat that only read the file is held: its next file is too", async () => {
	await chat("here", "v3")(`${WORDS} ${write("first.md")}`, true);
	const typed = chat("here", "v4");
	await typed(read("first.md"));
	expect(seen.some((s) => s.to === "here" && s.words)).toBe(true);
	await typed(write("second.md"));
	seen = [];
	await chat("hosted", "v5")(read("second.md"));
	expect(hosted().length).toBeGreaterThan(1);
	expect(hosted().filter((s) => s.words)).toEqual([]);
}, 60_000);

test("control: a file from a typed chat is read as before", async () => {
	await chat("here", "v6")(write("typed.md"));
	await chat("hosted", "v7")(read("typed.md"));
	expect(hosted().some((s) => s.words)).toBe(true);
}, 60_000);
