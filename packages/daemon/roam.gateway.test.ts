/**
 * Roam slice 1 (#143) against a real gateway: the real roam host, the real shared-session
 * handler, a real pool stand-in with a chat spy, and (where this machine has a non-loopback
 * IPv4 address) the real startRoam / `/roam` path on that address.
 */

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { execSync } from "node:child_process";
import * as fs from "node:fs";
import { mkdtempSync, rmSync } from "node:fs";
import { networkInterfaces, tmpdir } from "node:os";
import { join } from "node:path";
import { queryAccess, resetAccessAuditStore } from "../audit/index";
import type { AgentPool } from "./agent-pool";
import { bus } from "./events";
import { FileNotes } from "./file-notes";
import { makeRoamHost, startGateway } from "./gateway";
import { DeviceStore, Pairing, type RoamService, createRoamServer, macFor } from "./roam";
import { roamRunning, startRoam, stopRoamListener } from "./roam-runtime";

class Agent {
	history: Array<{ role: string; content: string }> = [{ role: "system", content: "sys" }];
	getMessageHistory() {
		return [...this.history];
	}
	restoreFromCheckpoint() {}
}

const chatted: string[] = [];
class Pool {
	live = new Map<string, { channel: string; agent: Agent }>();
	get size() {
		return this.live.size;
	}
	createSession(id: string, channel: string) {
		this.live.set(id, { channel, agent: new Agent() });
	}
	hasSession(id: string) {
		return this.live.has(id);
	}
	destroySession(id: string) {
		this.live.delete(id);
	}
	getAgent(id: string) {
		return this.live.get(id)?.agent ?? null;
	}
	getSessionInfo(id: string) {
		const e = this.live.get(id);
		return e
			? { channel: e.channel, messageCount: 0, busy: false, createdAt: 1, lastActiveAt: 2 }
			: null;
	}
	getActiveSessions() {
		return [...this.live].map(([sessionId, e]) => ({ sessionId, channel: e.channel }));
	}
	getStatus() {
		return {};
	}
	canCreate() {
		return true;
	}
	abort() {
		return true;
	}
	async chat(sessionId: string, text: string): Promise<string> {
		chatted.push(text);
		const reply = `echo: ${text}`;
		bus.emit("tool:start", { sessionId, tool: "run_command", input: { command: "TOOLSECRET" } });
		bus.emit("agent:stream", { sessionId, chunk: reply, final: true });
		return reply;
	}
}

// biome-ignore lint/suspicious/noExplicitAny: protocol frames read in assertions.
type Frame = Record<string, any>;
class Sock {
	frames: Frame[] = [];
	closed = false;
	private ws: WebSocket;
	ready: Promise<void>;
	constructor(url: string, headers: Record<string, string> = {}) {
		// biome-ignore lint/suspicious/noExplicitAny: Bun accepts a headers option.
		this.ws = new (WebSocket as any)(url, { headers });
		this.ws.onmessage = (ev: MessageEvent) => this.frames.push(JSON.parse(String(ev.data)));
		this.ws.onclose = () => {
			this.closed = true;
		};
		this.ready = new Promise((r) => {
			this.ws.onopen = () => r();
			this.ws.onerror = () => {
				this.closed = true;
				r();
			};
		});
	}
	send(f: unknown) {
		this.ws.send(JSON.stringify(f));
	}
	async next(pred: (f: Frame) => boolean, ms = 2000): Promise<Frame> {
		const t = Date.now();
		while (Date.now() - t < ms) {
			const f = this.frames.find(pred);
			if (f) return f;
			await new Promise((r) => setTimeout(r, 10));
		}
		throw new Error(`no matching frame; got ${JSON.stringify(this.frames)}`);
	}
	async closedWithin(ms: number) {
		const t = Date.now();
		while (Date.now() - t < ms && !this.closed) await new Promise((r) => setTimeout(r, 10));
		return this.closed;
	}
	events(name: string) {
		return this.frames.filter((f) => f.type === "event" && f.event === name);
	}
	close() {
		this.ws.close();
	}
}
const settle = (ms = 120) => new Promise((r) => setTimeout(r, ms));

const pool = new Pool();
let server: ReturnType<typeof Bun.serve>;
let dataDir: string;
const saved = {
	data: process.env.EIGHT_DATA_DIR,
	host: process.env.DAEMON_HOSTNAME,
	roam: process.env.EIGHT_ROAM,
};
const logs: string[] = [];
const origLog = { log: console.log, warn: console.warn, error: console.error };
let roam: RoamService;
let devices: DeviceStore;
let pairing: Pairing;
const audits: Array<Record<string, unknown>> = [];
const PHONE = "10.0.0.2";

beforeAll(() => {
	dataDir = mkdtempSync(join(tmpdir(), "roam-gw-"));
	process.env.EIGHT_DATA_DIR = dataDir;
	process.env.DAEMON_HOSTNAME = "127.0.0.1";
	process.env.EIGHT_ROAM = undefined as unknown as string;
	// biome-ignore lint/performance/noDelete: an unset variable, not the string "undefined".
	delete process.env.EIGHT_ROAM;
	for (const k of ["log", "warn", "error"] as const) {
		console[k] = (...a: unknown[]) => {
			logs.push(a.map(String).join(" "));
		};
	}
	server = startGateway({
		port: 0,
		authToken: null,
		operatorToken: "c".repeat(64),
		pool: pool as unknown as AgentPool,
	});
	devices = new DeviceStore(join(dataDir, "roam-seam", "devices.json"));
	pairing = new Pairing();
	roam = createRoamServer({
		hostname: "127.0.0.1",
		port: 0,
		devices,
		pairing,
		host: makeRoamHost(pool as unknown as AgentPool),
		audit: (e) => audits.push(e),
		assets: { html: "h", js: "j", css: "c" },
		peer: {
			http: (req) => req.headers.get("x-test-src") ?? "127.0.0.1",
			// biome-ignore lint/suspicious/noExplicitAny: ws.data in tests.
			ws: (ws: any) => ws.data.src,
		},
	});
});

afterAll(() => {
	roam.stop();
	stopRoamListener();
	server.stop(true);
	Object.assign(console, origLog);
	for (const [k, v] of [
		["EIGHT_DATA_DIR", saved.data],
		["DAEMON_HOSTNAME", saved.host],
		["EIGHT_ROAM", saved.roam],
	] as const) {
		if (v === undefined) delete process.env[k];
		else process.env[k] = v;
	}
	for (const k of ["EIGHT_ROAM_BIND", "EIGHT_ROAM_SUBNET", "EIGHT_ROAM_PORT"])
		delete process.env[k];
	resetAccessAuditStore();
	rmSync(dataDir, { recursive: true, force: true });
});

async function tui(): Promise<Sock> {
	const c = new Sock(`ws://127.0.0.1:${server.port}`);
	await c.ready;
	return c;
}

async function phone(
	src = PHONE,
	label = "phone",
	rport = roam.port,
	pr = pairing,
	svc = roam,
	host = "127.0.0.1",
) {
	const w = pr.open(Date.now());
	const p = new Sock(`ws://${host}:${rport}/roam/ws`, {
		origin: `http://${host}:${rport}`,
		"x-test-src": src,
	});
	await p.ready;
	p.send({ type: "roam:pair", code: w.code, label });
	await p.next((f) => f.type === "roam:pair-wait");
	expect(svc.approve(true)).toBe(label);
	const paired = await p.next((f) => f.type === "roam:paired");
	const q = new Sock(`ws://${host}:${rport}/roam/ws`, {
		origin: `http://${host}:${rport}`,
		"x-test-src": src,
	});
	await q.ready;
	const ch = await q.next((f) => f.type === "roam:challenge");
	q.send({
		type: "roam:auth",
		deviceId: paired.deviceId,
		role: "viewer",
		mac: macFor(paired.secret, ch.nonce, ch.connId, "viewer", paired.deviceId),
	});
	await q.next((f) => f.type === "roam:ready");
	return q;
}

describe("C1 and C12 against the real host and pool", () => {
	it("a viewer's prompt or session:create never reaches pool.chat", async () => {
		const owner = await tui();
		owner.send({ type: "session:create", channel: "tui" });
		const sid = (await owner.next((f) => f.type === "session:created")).sessionId;
		await settle();
		const v = await phone();
		v.send({ type: "session:attach", sessionId: sid, channel: "tui" });
		await v.next((f) => f.type === "session:attached");
		const before = chatted.length;
		v.send({ type: "prompt", text: "from the phone" });
		v.send({ type: "session:create", channel: "tui" });
		v.send({ type: "prompt", text: "again" });
		await settle(300);
		expect(chatted.length).toBe(before);
		expect(v.frames.filter((f) => f.type === "error").map((f) => f.message)).toContain(
			"viewer cannot send prompts",
		);
		v.close();
		owner.close();
	});

	it("shows a live reply to a prompt typed in the TUI, with no tool traffic", async () => {
		const owner = await tui();
		owner.send({ type: "session:create", channel: "tui" });
		const sid = (await owner.next((f) => f.type === "session:created")).sessionId;
		await settle();
		const v = await phone("10.0.0.3", "tablet");
		v.send({ type: "session:list" });
		const list = await v.next((f) => f.type === "session:list");
		expect(list.live.map((s: Frame) => s.sessionId)).toContain(sid);
		v.send({ type: "session:attach", sessionId: sid });
		const att = await v.next((f) => f.type === "session:attached");
		expect(att.transcript).toBeDefined();
		owner.send({ type: "prompt", text: "hello from the Mac" });
		await v.next(
			(f) =>
				f.type === "event" &&
				f.event === "agent:stream" &&
				f.payload.chunk === "echo: hello from the Mac",
		);
		expect(v.events("tool:start")).toEqual([]);
		expect(JSON.stringify(v.frames)).not.toContain("TOOLSECRET");
		v.close();
		owner.close();
	});

	it("never attaches a telegram session, a past session, or the home alias", async () => {
		pool.createSession("s_tele", "telegram");
		const v = await phone("10.0.0.4", "third");
		for (const [sessionId, msg] of [
			["s_tele", "session cannot be shared"],
			["s_not_live", "session not found"],
			["home", "session not found"],
		] as const) {
			v.frames.length = 0;
			v.send({ type: "session:attach", sessionId });
			const e = await v.next((f) => f.type === "error");
			expect(e.message, sessionId).toBe(msg);
		}
		v.send({ type: "session:list" });
		const list = await v.next((f) => f.type === "session:list");
		expect(list.live.map((s: Frame) => s.sessionId)).not.toContain("s_tele");
		expect(list.past).toEqual([]);
		v.close();
	});
});

describe("C11 a flood on the roam port does not touch the loopback listener", () => {
	it("the TUI still lists and attaches while a phone floods and strangers knock", async () => {
		const v = await phone("10.0.0.5", "flooder");
		const strangers = Array.from(
			{ length: 12 },
			(_, i) =>
				new Sock(`ws://127.0.0.1:${roam.port}/roam/ws`, {
					origin: `http://127.0.0.1:${roam.port}`,
					"x-test-src": `10.9.9.${i + 1}`,
				}),
		);
		for (let i = 0; i < 200; i++) v.send({ type: "ping" });
		const owner = await tui();
		const t = Date.now();
		owner.send({ type: "session:list" });
		await owner.next((f) => f.type === "session:list");
		expect(Date.now() - t).toBeLessThan(1000);
		expect(await v.closedWithin(2000)).toBe(true);
		for (const s of strangers) expect(s.frames).toEqual([]);
		owner.close();
	});
});

describe("C13 a sentinel typed in the TUI is in no log and no audit row", () => {
	it("is absent from console output and the access audit, though the viewer reads it", async () => {
		const owner = await tui();
		owner.send({ type: "session:create", channel: "tui" });
		const sid = (await owner.next((f) => f.type === "session:created")).sessionId;
		await settle();
		const v = await phone("10.0.0.6", "reader");
		v.send({ type: "session:attach", sessionId: sid });
		await v.next((f) => f.type === "session:attached");
		owner.send({ type: "prompt", text: "SENTINEL-c13-9d41" });
		await v.next((f) => f.type === "event" && f.event === "user:message");
		await settle(300);
		expect(JSON.stringify(v.frames)).toContain("SENTINEL-c13-9d41"); // the viewer is meant to see it
		expect(logs.join("\n")).not.toContain("SENTINEL-c13-9d41");
		expect(JSON.stringify(audits)).not.toContain("SENTINEL-c13-9d41");
		v.close();
		owner.close();
	});
});

describe("fix round 1: what a phone is shown (N6, N7)", () => {
	it("gets stream text only, a plain error line, and never a Mac-side notice", async () => {
		const owner = await tui();
		owner.send({ type: "session:create", channel: "tui" });
		const sid = (await owner.next((f) => f.type === "session:created")).sessionId;
		await settle();
		const v = await phone("10.0.0.7", "viewer7");
		v.send({ type: "session:attach", sessionId: sid });
		await v.next((f) => f.type === "session:attached");
		bus.emit("agent:error", {
			sessionId: sid,
			error: "ENOENT /Users/x/.ssh/id key=sk-ant-SECRET123",
		});
		bus.emit("agent:stream", {
			sessionId: sid,
			chunk: "visible",
			final: true,
			audio: { mime: "audio/wav", base64: "AAAA" },
		});
		const notice = { sessionId: sid, chunk: "Pairing code QWERTY12", final: true, local: true };
		bus.emit("agent:stream", notice);
		const err = await v.next((f) => f.type === "event" && f.event === "agent:error");
		expect(err.payload.error).not.toContain("SECRET123");
		expect(err.payload.error).not.toContain("/Users");
		const ok = await v.next(
			(f) => f.type === "event" && f.event === "agent:stream" && f.payload.chunk === "visible",
		);
		expect(ok.payload.audio).toBeUndefined();
		expect(Object.keys(ok.payload).sort()).toEqual(["chunk", "final", "sessionId"]);
		await settle(200);
		expect(JSON.stringify(v.frames)).not.toContain("QWERTY12");
		await owner.next(
			(f) => f.type === "event" && f.event === "agent:stream" && /QWERTY12/.test(f.payload.chunk),
		);
		v.close();
		owner.close();
	});
});

describe("N12 and N12b: Mac-side /roam output never reaches a phone on the session", () => {
	it("a bare /roam, /roam pair and /roam no are invisible to an attached phone, and the typed line is not echoed", async () => {
		const owner = await tui();
		owner.send({ type: "session:create", channel: "tui" });
		const sid = (await owner.next((f) => f.type === "session:created")).sessionId;
		await settle();
		const v = await phone("10.0.0.21", "watcher2");
		v.send({ type: "session:attach", sessionId: sid });
		await v.next((f) => f.type === "session:attached");
		for (const line of ["/roam", "/roam pair", "/roam no", "/roam revoke nobody"]) {
			owner.send({ type: "prompt", text: line });
			await settle(150);
			expect(owner.events("agent:stream").length).toBeGreaterThan(0); // the Mac did get its answer
			owner.frames.length = 0;
		}
		await settle(200);
		const seen = JSON.stringify(v.frames);
		expect(seen).not.toMatch(/Roam is|Roam stays|Pairing|Usage|\/roam/);
		v.close();
		owner.close();
	});
	it("a normal prompt is still echoed to the phone, through the same reduced view", async () => {
		const owner = await tui();
		owner.send({ type: "session:create", channel: "tui" });
		const sid = (await owner.next((f) => f.type === "session:created")).sessionId;
		await settle();
		const v = await phone("10.0.0.22", "watcher3");
		v.send({ type: "session:attach", sessionId: sid });
		await v.next((f) => f.type === "session:attached");
		owner.send({ type: "prompt", text: "plain words" });
		const e = await v.next((f) => f.type === "event" && f.event === "user:message");
		expect(e.payload).toEqual({ sessionId: sid, text: "plain words" }); // no channel field
		v.close();
		owner.close();
	});
});

describe("round 3: a file note is never in what a phone attaches to", () => {
	it("an attach after a note turn returns the person's words only; the Mac-side attach is unchanged", async () => {
		const notes = new FileNotes();
		const file = "/Users/someone/private/project/secret-plan.ts";
		notes.toolEnd("s_reader_1", "/w", "read_file", { path: file }, "c1", true);
		notes.toolStart("s_writer_77", "/w", "write_file", { path: file }, "c2");
		notes.toolEnd("s_writer_77", "/w", "write_file", { path: file }, "c2", true);
		const note = notes.take("s_reader_1") as string;
		expect(note).toContain("/Users/someone/private");
		const owner = await tui();
		owner.send({ type: "session:create", channel: "tui" });
		const sid = (await owner.next((f) => f.type === "session:created")).sessionId;
		await settle();
		const hist = pool.live.get(sid)?.agent.history as Array<{ role: string; content: string }>;
		hist.push(
			{ role: "user", content: `${note}\n\nhello` },
			{ role: "assistant", content: "hi" },
			{ role: "user", content: `${note}` },
			{ role: "user", content: "second\n\nparagraph" },
		);
		const v = await phone("10.0.0.23", "watcher4");
		v.send({ type: "session:attach", sessionId: sid });
		const att = await v.next((f) => f.type === "session:attached");
		expect(att.transcript.map((m: Frame) => m.content)).toEqual([
			"hello",
			"hi",
			"second\n\nparagraph",
		]);
		const seen = JSON.stringify(v.frames);
		for (const leak of ["/Users", "s_writer_77", "file note", "secret-plan"])
			expect(seen, leak).not.toContain(leak);
		// the Mac side still sees the whole history
		const mac = await tui();
		mac.send({ type: "session:attach", sessionId: sid });
		const macAtt = await mac.next((f) => f.type === "session:attached");
		expect(JSON.stringify(macAtt.transcript)).toContain("[file note]");
		mac.close();
		v.close();
		owner.close();
	});
});

describe("fix round 1: plain /roam wording (H4)", () => {
	it("a bare /roam leads with the next step, not a command list or an env name", async () => {
		const owner = await tui();
		owner.send({ type: "session:create", channel: "tui" });
		await owner.next((f) => f.type === "session:created");
		owner.send({ type: "prompt", text: "/roam" });
		const s = await owner.next(
			(f) => f.type === "event" && f.event === "agent:stream" && /Roam is/.test(f.payload.chunk),
		);
		expect(s.payload.chunk).toContain("type /roam on");
		expect(s.payload.chunk).not.toContain("on|off");
		expect(s.payload.chunk).not.toContain("EIGHT_");
		owner.close();
	});
});

// The real path: startRoam on this machine's own non-loopback address, /roam through the gateway.
const lan = Object.values(networkInterfaces())
	.flat()
	.find((i) => i && i.family === "IPv4" && !i.internal)?.address;
const realPath = lan ? describe : describe.skip;
const RPORT = 20000 + Math.floor(Math.random() * 20000);

describe("C2 off by default", () => {
	it("a daemon started with nothing set has no roam listener, and /roam on says why it stays off", async () => {
		expect(roamRunning()).toBe(false);
		const out = execSync("lsof -nP -iTCP:18790 -sTCP:LISTEN || true").toString().trim();
		expect(out).toBe("");
		const r = startRoam();
		expect(r.ok).toBe(false);
		expect(r.ok === false && r.reason).toContain("phone network");
		expect(r.ok === false && r.reason).not.toContain("EIGHT_");
		const owner = await tui();
		owner.send({ type: "session:create", channel: "tui" });
		await owner.next((f) => f.type === "session:created");
		const before = chatted.length;
		owner.send({ type: "prompt", text: "/roam on" });
		const s = await owner.next(
			(f) =>
				f.type === "event" && f.event === "agent:stream" && /Roam stays off/.test(f.payload.chunk),
		);
		expect(s.payload.chunk).toContain("phone network");
		expect(s.payload.chunk).not.toContain("EIGHT_");
		expect(chatted.length).toBe(before); // a slash line never reaches the model
		expect(roamRunning()).toBe(false);
		owner.close();
	});
	it("without the range of the person's own network roam stays off and says how to set it", () => {
		process.env.EIGHT_ROAM_BIND = lan ?? "10.8.0.77";
		const r = startRoam();
		expect(r.ok).toBe(false);
		if (!r.ok) {
			expect(r.reason).toContain("DAEMON-PROTOCOL.md");
			expect(r.detail).toBe("EIGHT_ROAM_SUBNET is not set");
		}
		// biome-ignore lint/performance/noDelete: an unset variable, not the string "undefined".
		delete process.env.EIGHT_ROAM_BIND;
		expect(roamRunning()).toBe(false);
	});
	it("a roam bind of loopback, the wrong subnet or a non-local address stays off", () => {
		process.env.EIGHT_ROAM_SUBNET = "10.8.0.0/24";
		for (const bind of ["127.0.0.1", "0.0.0.0", "10.8.0.77", lan ?? "192.168.1.1"]) {
			process.env.EIGHT_ROAM_BIND = bind;
			const r = startRoam();
			expect(r.ok, bind).toBe(false); // (lan is outside 10.8.0.0/24)
		}
		process.env.EIGHT_ROAM_BIND = undefined as unknown as string;
		// biome-ignore lint/performance/noDelete: an unset variable, not the string "undefined".
		delete process.env.EIGHT_ROAM_BIND;
		// biome-ignore lint/performance/noDelete: an unset variable, not the string "undefined".
		delete process.env.EIGHT_ROAM_SUBNET;
		expect(roamRunning()).toBe(false);
	});
	it("/roam from a non-tui channel or a roam socket is refused", async () => {
		const api = await tui();
		api.send({ type: "session:create", channel: "api" });
		await api.next((f) => f.type === "session:created");
		api.send({ type: "prompt", text: "/roam pair" });
		const r = await api.next(
			(f) =>
				f.type === "event" && f.event === "agent:stream" && /runs only from/.test(f.payload.chunk),
		);
		expect(r.payload.chunk).toContain("terminal on this Mac");
		api.close();
	});
});

realPath("the real path on this machine's own address", () => {
	it("startRoam listens on the bind, /roam pair + yes pairs, viewer attaches, revoke and off close it", async () => {
		const owner = await tui();
		owner.send({ type: "session:create", channel: "tui" });
		const sid = (await owner.next((f) => f.type === "session:created")).sessionId;
		await settle();
		process.env.EIGHT_ROAM_BIND = lan as string;
		process.env.EIGHT_ROAM_SUBNET = `${(lan as string).split(".").slice(0, 3).join(".")}.0/24`;
		process.env.EIGHT_ROAM_PORT = String(RPORT);
		// A paired phone already watching this very session (the N12 case).
		const watcher = await phone("10.0.0.20", "watcher");
		watcher.send({ type: "session:attach", sessionId: sid });
		await watcher.next((f) => f.type === "session:attached");
		const say = async (text: string, re: RegExp) => {
			owner.send({ type: "prompt", text });
			return (
				await owner.next(
					(f) => f.type === "event" && f.event === "agent:stream" && re.test(f.payload.chunk),
				)
			).payload.chunk as string;
		};
		expect(await say("/roam on", /Roam is on/)).toContain(`http://${lan}:${RPORT}/roam`);
		expect(roamRunning()).toBe(true);
		// lsof: bound to the one address, not a wildcard
		const l = execSync(`lsof -nP -iTCP:${RPORT} -sTCP:LISTEN`).toString();
		expect(l).toContain(`${lan}:${RPORT}`);
		expect(l).not.toMatch(/\*:|0\.0\.0\.0:/);
		// the daemon's own routes do not exist there
		for (const p of ["/health", "/audit/access"])
			expect((await fetch(`http://${lan}:${RPORT}${p}`)).status).toBe(404);
		const code = (await say("/roam pair", /Pairing code/)).match(/code (\S+)/)?.[1] as string;
		const base = `ws://${lan}:${RPORT}/roam/ws`;
		const hdr = { origin: `http://${lan}:${RPORT}` };
		const pp = new Sock(base, hdr);
		await pp.ready;
		pp.send({ type: "roam:pair", code, label: "real-phone" });
		await pp.next((f) => f.type === "roam:pair-wait");
		// the TUI session is told who is asking, and the answer is the Mac user's
		const ask = await owner.next(
			(f) =>
				f.type === "event" &&
				f.event === "agent:stream" &&
				/entered the pairing code/.test(f.payload.chunk),
		);
		expect(ask.payload.chunk).toContain(`from ${lan}`);
		expect(await say("/roam yes", /Paired "real-phone"/)).toContain("viewer");
		const cred = await pp.next((f) => f.type === "roam:paired");
		const file = join(dataDir, "roam", "devices.json");
		expect(fs.statSync(file).mode & 0o777).toBe(0o600);
		const v = new Sock(base, hdr);
		await v.ready;
		const ch = await v.next((f) => f.type === "roam:challenge");
		v.send({
			type: "roam:auth",
			deviceId: cred.deviceId,
			role: "viewer",
			mac: macFor(cred.secret, ch.nonce, ch.connId, "viewer", cred.deviceId),
		});
		await v.next((f) => f.type === "roam:ready");
		v.send({ type: "session:attach", sessionId: sid });
		await v.next((f) => f.type === "session:attached");
		v.send({ type: "prompt", text: "no" });
		await v.next((f) => f.type === "error" && f.message === "viewer cannot send prompts");
		// the access audit has metadata rows for this, and no secret
		const rows = queryAccess({ targetTable: "roam", limit: 100 });
		expect(rows.some((r) => r.reason === "roam:pair" && r.actor === "roam:real-phone")).toBe(true);
		expect(JSON.stringify(rows)).not.toContain(cred.secret);
		// revoke closes the live socket inside a second, and the row is gone
		const t = Date.now();
		expect(await say("/roam revoke real-phone", /Revoked/)).toContain("closed");
		expect(await v.closedWithin(1000)).toBe(true);
		expect(Date.now() - t).toBeLessThan(1500);
		expect(JSON.parse(fs.readFileSync(file, "utf8"))).toEqual([]);
		// N12: nothing the real /roam commands printed reached the phone watching the session.
		await settle(200);
		const seen = JSON.stringify(watcher.frames);
		for (const secretish of [
			code,
			"Pairing code",
			"Roam is",
			"Paired",
			"Revoked",
			`from ${lan}`,
			"real-phone",
		]) {
			expect(seen, secretish).not.toContain(secretish);
		}
		watcher.close();
		// off: no listener, nothing answers
		await say("/roam off", /Roam is off/);
		expect(roamRunning()).toBe(false);
		expect(execSync(`lsof -nP -iTCP:${RPORT} -sTCP:LISTEN || true`).toString().trim()).toBe("");
		await expect(fetch(`http://${lan}:${RPORT}/roam`)).rejects.toBeTruthy();
		owner.close();
	});
});
