/**
 * A session is ready before it takes messages: what a client sends in the same breath as
 * session:create reaches that session, in order, on the channel it asked for. Real gateway,
 * real sockets, a stand-in pool. Nothing here waits between the create and what follows it.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentPool } from "./agent-pool";
import { bus } from "./events";
import { startGateway } from "./gateway";

class ReadyPool {
	live = new Map<string, string>();
	said: Array<{ sessionId: string; text: string }> = [];
	refuse: string | null = null;
	get size() {
		return this.live.size;
	}
	createSession(id: string, channel: string) {
		if (this.refuse) throw new Error(this.refuse);
		this.live.set(id, channel);
	}
	hasSession(id: string) {
		return this.live.has(id);
	}
	destroySession(id: string) {
		this.live.delete(id);
	}
	getAgent() {
		return null;
	}
	getSessionInfo(id: string) {
		const channel = this.live.get(id);
		return channel
			? { channel, messageCount: 0, busy: false, createdAt: 1, lastActiveAt: 1 }
			: null;
	}
	getActiveSessions() {
		return [...this.live].map(([sessionId, channel]) => ({ sessionId, channel }));
	}
	getStatus() {
		return {};
	}
	/** Like the real pool: a turn for a session that is not there is an error, not a turn. */
	async chat(sessionId: string, text: string) {
		if (!this.live.has(sessionId)) {
			bus.emit("agent:error", { sessionId, error: "session not found" });
			return "[error] session not found";
		}
		this.said.push({ sessionId, text });
		bus.emit("agent:stream", { sessionId, chunk: `echo: ${text}`, final: true });
		return "ok";
	}
}

// biome-ignore lint/suspicious/noExplicitAny: wire frames
type Frame = Record<string, any>;

const pool = new ReadyPool();
let server: ReturnType<typeof Bun.serve>;
let dataDir: string;
const saved = { data: process.env.EIGHT_DATA_DIR, host: process.env.DAEMON_HOSTNAME };

beforeAll(() => {
	dataDir = mkdtempSync(join(tmpdir(), "ready-gw-"));
	process.env.EIGHT_DATA_DIR = dataDir;
	process.env.DAEMON_HOSTNAME = "127.0.0.1";
	server = startGateway({ port: 0, authToken: null, pool: pool as unknown as AgentPool });
});
beforeEach(() => {
	pool.live.clear();
	pool.said = [];
	pool.refuse = null;
});
afterAll(() => {
	server.stop(true);
	for (const [k, v] of [
		["EIGHT_DATA_DIR", saved.data],
		["DAEMON_HOSTNAME", saved.host],
	] as const) {
		if (v === undefined) Reflect.deleteProperty(process.env, k);
		else process.env[k] = v;
	}
	rmSync(dataDir, { recursive: true, force: true });
});

async function client(path = "") {
	const ws = new WebSocket(`ws://127.0.0.1:${server.port}${path}`);
	const frames: Frame[] = [];
	ws.onmessage = (e) => frames.push(JSON.parse(String(e.data)));
	await new Promise<void>((r) => {
		ws.onopen = () => r();
	});
	return {
		frames,
		send: (...all: Frame[]) => {
			for (const f of all) ws.send(JSON.stringify(f));
		},
		until: async (ok: () => boolean) => {
			for (let i = 0; i < 200 && !ok(); i++) await Bun.sleep(10);
			if (!ok()) throw new Error(`not seen; got ${JSON.stringify(frames)}`);
		},
		close: () => ws.close(),
	};
}

describe("a session is ready before it takes messages", () => {
	it("two creates in a row each keep their own channel", async () => {
		const c = await client();
		c.send(
			{ type: "session:create", channel: "classroom" },
			{ type: "session:create", channel: "api" },
		);
		await c.until(() => pool.live.size === 2);
		const made = c.frames.filter((f) => f.type === "session:created");
		expect(made.map((f) => pool.live.get(f.sessionId))).toEqual(["classroom", "api"]);
		c.close();
	});

	it("messages sent with the create all arrive, in order", async () => {
		const c = await client();
		const texts = Array.from({ length: 20 }, (_, i) => `message ${i}`);
		c.send(
			{ type: "session:create", channel: "api" },
			...texts.map((text) => ({ type: "prompt", text })),
		);
		await c.until(() => c.frames.filter((f) => f.event === "session:end").length === 20);
		const id = c.frames.find((f) => f.type === "session:created")?.sessionId;
		expect(pool.said).toEqual(texts.map((text) => ({ sessionId: id, text })));
		expect(c.frames.some((f) => f.event === "agent:error")).toBe(false);
		c.close();
	});

	it("a message sent the moment the session is announced arrives", async () => {
		for (let i = 0; i < 25; i++) {
			const ws = new WebSocket(`ws://127.0.0.1:${server.port}`);
			ws.onopen = () => ws.send(JSON.stringify({ type: "session:create", channel: "api" }));
			const heard = await new Promise<Frame>((r) => {
				ws.onmessage = (e) => {
					const f = JSON.parse(String(e.data)) as Frame;
					if (f.type === "session:created") ws.send(JSON.stringify({ type: "prompt", text: "hi" }));
					if (f.event === "agent:stream" || f.event === "agent:error") r(f);
				};
			});
			expect(heard.payload.error).toBeUndefined();
			expect(heard.payload.chunk).toBe("echo: hi");
			ws.close();
		}
	});

	it("a session that could not be made says so, and so does every message sent with it", async () => {
		const c = await client();
		c.send({ type: "session:create", channel: "api" });
		await c.until(() => pool.live.size === 1);
		c.frames.length = 0;
		pool.refuse = "no model to run it on";
		c.send(
			{ type: "session:create", channel: "classroom" },
			{ type: "prompt", text: "one" },
			{ type: "prompt", text: "two" },
		);
		await c.until(() => c.frames.length >= 3);
		expect(c.frames).toEqual([
			{ type: "error", message: "no model to run it on" },
			{ type: "error", message: "no active session" },
			{ type: "error", message: "no active session" },
		]);
		// No session gets either text.
		expect(pool.said).toEqual([]);
		c.close();
	});

	it("the computer route: an intent sent on the first frame arrives, and a failure is said once", async () => {
		const ask = async () => {
			const ws = new WebSocket(`ws://127.0.0.1:${server.port}/computer`);
			const frames: Frame[] = [];
			await new Promise<void>((r) => {
				ws.onmessage = (e) => {
					const f = JSON.parse(String(e.data)) as Frame;
					frames.push(f);
					if (frames.length === 1) ws.send(JSON.stringify({ type: "intent", text: "open it" }));
					if (frames.length === 2) r();
				};
			});
			ws.close();
			return frames;
		};
		const ok = await ask();
		expect(ok[0].payload).toMatchObject({ type: "session:created", channel: "computer" });
		expect(pool.said.map((s) => s.text)).toEqual(["open it"]);
		pool.refuse = "no model to run it on";
		const bad = await ask();
		expect(bad.map((f) => [f.type, f.payload.message])).toEqual([
			["error", "failed to create session: no model to run it on"],
			["error", "no active session"],
		]);
	});
});
