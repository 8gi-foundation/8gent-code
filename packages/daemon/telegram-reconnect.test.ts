/**
 * Telegram reconnect resume (#3538).
 *
 * A real gateway on a loopback port, a recording fake pool, and the two
 * sockets the Telegram bridge actually opens in its default (multi-step)
 * mode: the bridge's own `ws` and the DaemonClient the task adapter uses.
 * Each reconnect used to send session:create and leak one never-evicted
 * telegram agent; these tests pin resume-on-reconnect and destroy-on-reset.
 */

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { DaemonClient } from "../telegram-bot/daemon-client";
import { failureSentence } from "../telegram-bot/run-display";
import type { AgentPool } from "./agent-pool";
import { bridgeSecret } from "./channel-approvals";
import { startGateway } from "./gateway";
import { TelegramDaemonBridge } from "./telegram-bridge";

class RecordingPool {
	live = new Map<string, string>();
	created: Array<{ id: string; channel: string }> = [];
	destroyed: string[] = [];
	size = 0;
	refuse = false;
	said: string[] = [];
	async chat(id: string, text: string) {
		if (this.live.has(id)) this.said.push(text);
		return "ok";
	}
	createSession(id: string, channel: string) {
		if (this.refuse) throw new Error("no model to run it on");
		this.created.push({ id, channel });
		this.live.set(id, channel);
	}
	hasSessionCalls = 0;
	hasSession(id: string) {
		this.hasSessionCalls++;
		return this.live.has(id);
	}
	destroySession(id: string) {
		this.destroyed.push(id);
		this.live.delete(id);
	}
	getActiveSessions() {
		return [];
	}
	getSessionInfo(id: string) {
		const channel = this.live.get(id);
		return channel
			? { channel, messageCount: 0, busy: false, createdAt: 0, lastActiveAt: 0 }
			: null;
	}
	getStatus() {
		return {};
	}
	telegramCount() {
		return [...this.live.values()].filter((c) => c === "telegram").length;
	}
}

const pool = new RecordingPool();
let server: ReturnType<typeof Bun.serve>;
let url: string;
const prevHost = process.env.DAEMON_HOSTNAME;

async function until(cond: () => boolean, ms = 2000): Promise<void> {
	const start = Date.now();
	while (!cond()) {
		if (Date.now() - start > ms) throw new Error("condition not met in time");
		await new Promise((r) => setTimeout(r, 10));
	}
}

beforeAll(() => {
	process.env.DAEMON_HOSTNAME = "127.0.0.1";
	server = startGateway({ port: 0, authToken: null, pool: pool as unknown as AgentPool });
	url = `ws://127.0.0.1:${server.port}`;
});

afterAll(() => {
	server.stop(true);
	if (prevHost === undefined) delete process.env.DAEMON_HOSTNAME;
	else process.env.DAEMON_HOSTNAME = prevHost;
});

function reset() {
	pool.live.clear();
	pool.created.length = 0;
	pool.destroyed.length = 0;
	pool.hasSessionCalls = 0;
	pool.refuse = false;
	pool.said.length = 0;
}

/** As the bridge makes it: only the registered bridge gets a telegram session back (#3929). */
const telegramClient = () =>
	new DaemonClient({
		url,
		channel: "telegram",
		reconnectDelayMs: 10,
		approvalSecret: bridgeSecret(),
	});

describe("DaemonClient against the real gateway", () => {
	it("keeps one telegram agent across repeated reconnects", async () => {
		reset();
		const client = telegramClient();
		await client.connect();
		await until(() => pool.created.length === 1);
		const id = client.getSessionId();

		for (let i = 0; i < 3; i++) {
			(client as unknown as { ws: WebSocket }).ws.close();
			await new Promise((r) => setTimeout(r, 30));
			await client.connect();
		}

		expect(client.getSessionId()).toBe(id);
		expect(pool.created.length).toBe(1);
		expect(pool.telegramCount()).toBe(1);
		client.close();
	});

	it("recreates a lost session under the telegram channel, not api", async () => {
		reset();
		const client = telegramClient();
		await client.connect();
		await until(() => pool.created.length === 1);
		const id = client.getSessionId() as string;

		// Simulate the daemon having lost the agent (restart, crash).
		pool.live.clear();
		(client as unknown as { ws: WebSocket }).ws.close();
		await new Promise((r) => setTimeout(r, 30));
		await client.connect();

		expect(pool.created.at(-1)).toEqual({ id, channel: "telegram" });
		client.close();
	});

	it("resetSession destroys the old agent", async () => {
		reset();
		const client = telegramClient();
		await client.connect();
		await until(() => pool.created.length === 1);
		const old = client.getSessionId() as string;

		client.resetSession();
		await until(() => pool.created.length === 2);

		expect(pool.destroyed).toEqual([old]);
		expect(pool.telegramCount()).toBe(1);
		client.close();
	});
});

describe("TelegramDaemonBridge daemon socket against the real gateway", () => {
	it("resumes its session on reconnect", async () => {
		reset();
		const bridge = new TelegramDaemonBridge({
			telegramToken: "test-token",
			chatId: "1",
			daemonUrl: url,
			authorizedChatIds: ["1"],
		});
		const b = bridge as unknown as {
			connectDaemon(): Promise<void>;
			ws: WebSocket | null;
			sessionId: string | null;
		};
		await b.connectDaemon();
		await until(() => pool.created.length === 1);
		const id = b.sessionId;

		b.ws?.close();
		// The bridge redials after its fixed 5 s delay. Wait for whichever frame
		// it sends on the new socket: a resume (fixed) or a second create (leak).
		await until(() => pool.hasSessionCalls + pool.created.length >= 2, 8000);
		await new Promise((r) => setTimeout(r, 50));

		expect(b.sessionId).toBe(id);
		expect(pool.created.length).toBe(1);
		expect(pool.telegramCount()).toBe(1);

		// "New task" (and the legacy retry timer) replace the session: the old
		// agent must be destroyed, not abandoned.
		(bridge as unknown as { freshSession(): void }).freshSession();
		await until(() => pool.created.length === 2);
		expect(pool.destroyed).toEqual([id as string]);
		expect(pool.telegramCount()).toBe(1);

		// Detach the redial before closing so the test leaves no timer behind.
		if (b.ws) b.ws.onclose = null;
		b.ws?.close();
	}, 10000);

	it("ignores the old session's end event when replacing a busy session", async () => {
		reset();
		const bridge = new TelegramDaemonBridge({
			telegramToken: "test-token",
			chatId: "1",
			daemonUrl: url,
			authorizedChatIds: ["1"],
		});
		const b = bridge as unknown as {
			connectDaemon(): Promise<void>;
			freshSession(): void;
			ws: WebSocket | null;
			sessionId: string | null;
			agentBusy: boolean;
			_retryTimer: ReturnType<typeof setTimeout> | null;
		};
		await b.connectDaemon();
		await until(() => pool.created.length === 1);
		const old = b.sessionId as string;

		// The legacy retry timer path: the turn is still running, the session is
		// replaced, and the next attempt arms its own timer straight away.
		b.agentBusy = true;
		b.freshSession();
		let fired = false;
		b._retryTimer = setTimeout(() => {
			fired = true;
		}, 60000);
		const armed = b._retryTimer;

		await until(() => pool.created.length === 2);
		await until(() => b.sessionId !== null && b.sessionId !== old);
		await new Promise((r) => setTimeout(r, 150));

		expect(pool.destroyed).toEqual([old]);
		expect(b.agentBusy).toBe(true);
		expect(b._retryTimer).toBe(armed);
		expect(fired).toBe(false);

		clearTimeout(armed);
		b._retryTimer = null;
		if (b.ws) b.ws.onclose = null;
		b.ws?.close();
	});
});

describe("a message sent with a new session is never lost in silence", () => {
	const LINE = "I could not start a session just now. Please send that again in a minute.";
	const sent: string[] = [];
	const realFetch = globalThis.fetch;
	beforeAll(() => {
		globalThis.fetch = (async (_u: unknown, init?: { body?: string }) => {
			sent.push(String(init?.body ?? ""));
			return Response.json({ ok: true, result: {} });
		}) as unknown as typeof fetch;
	});
	afterAll(() => {
		globalThis.fetch = realFetch;
	});

	it("the bridge's retry reaches the session it has just asked for", async () => {
		reset();
		const bridge = new TelegramDaemonBridge({ telegramToken: "t", chatId: "1", daemonUrl: url });
		const b = bridge as unknown as {
			connectDaemon(): Promise<void>;
			freshSession(): void;
			retryPrompt(text: string, attempt: number, stayLocal: boolean): void;
			ws: WebSocket;
			_retryTimer: ReturnType<typeof setTimeout>;
		};
		await b.connectDaemon();
		// What the retry timer does: a new session, and the question again, in one breath.
		b.freshSession();
		b.retryPrompt("what is the plan", 2, false);
		clearTimeout(b._retryTimer);
		await until(() => pool.said.length === 1);
		expect(pool.said[0]).toContain("what is the plan");
		b.ws.onclose = null;
		b.ws.close();
	});

	it("a refused session: the bridge still starts, says the message failed, and asks again", async () => {
		reset();
		pool.refuse = true;
		const bridge = new TelegramDaemonBridge({ telegramToken: "t", chatId: "1", daemonUrl: url });
		const b = bridge as unknown as {
			connectDaemon(): Promise<void>;
			ws: WebSocket;
			sessionId: string | null;
		};
		await b.connectDaemon();
		expect(b.sessionId).toBeNull();
		pool.refuse = false;
		sent.length = 0;
		b.ws.send(JSON.stringify({ type: "prompt", text: "hello" }));
		await until(() => b.sessionId !== null);
		expect(sent.join()).toContain(LINE);
		expect(sent.join()).not.toContain("no active session");
		b.ws.onclose = null;
		b.ws.close();
	});

	it("a refused reset: the task client reports the message as failed and asks again", async () => {
		reset();
		const client = telegramClient();
		await client.connect();
		const errors: string[] = [];
		client.on("agent:error", (p) => errors.push(p.error));
		pool.refuse = true;
		client.resetSession();
		client.sendPrompt("hello");
		await until(() => errors.length === 1);
		expect(errors).toEqual([LINE]);
		expect(failureSentence(errors[0])).toBe(LINE);
		pool.refuse = false;
		client.sendPrompt("hello again");
		await until(() => client.getSessionId() !== null);
		client.close();
	});
});
