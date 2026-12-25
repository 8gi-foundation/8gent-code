/**
 * Roam slice 1 (#143): the roam listener on a real socket with a fake host. The peer address
 * comes from a test-only seam (x-test-src), because every test peer is loopback. Conditions are
 * named C1.. from the security read. Gateway-level cases (C1 against a real
 * pool, C12 telegram, C13 sentinel, flood vs loopback) are in roam.gateway.test.ts.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { createHmac } from "node:crypto";
import * as fs from "node:fs";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	DeviceStore,
	Pairing,
	RoamBindError,
	type RoamHost,
	type RoamService,
	createRoamServer,
	macFor,
	validateRoamBind,
} from "./roam";
// biome-ignore lint/suspicious/noExplicitAny: the page script is plain JS with no types.
const page: any = require("./roam-page.js");

// biome-ignore lint/suspicious/noExplicitAny: protocol frames read in assertions.
type Frame = Record<string, any>;

class Peer {
	frames: Frame[] = [];
	closed = false;
	private ws: WebSocket;
	opened: Promise<void>;
	constructor(port: number, opts: { src?: string; origin?: string | null } = {}) {
		const headers: Record<string, string> = { "x-test-src": opts.src ?? "10.0.0.2" };
		if (opts.origin !== null) headers.origin = opts.origin ?? `http://127.0.0.1:${port}`;
		// biome-ignore lint/suspicious/noExplicitAny: Bun accepts a headers option.
		this.ws = new (WebSocket as any)(`ws://127.0.0.1:${port}/roam/ws`, { headers });
		this.ws.onmessage = (ev) => this.frames.push(JSON.parse(String(ev.data)));
		this.ws.onclose = () => {
			this.closed = true;
		};
		this.opened = new Promise((r) => {
			this.ws.onopen = () => r();
			this.ws.onerror = () => {
				this.closed = true;
				r();
			};
		});
	}
	send(f: unknown) {
		this.ws.send(typeof f === "string" ? f : JSON.stringify(f));
	}
	async until(pred: () => boolean, ms = 1500): Promise<boolean> {
		const t = Date.now();
		while (Date.now() - t < ms) {
			if (pred()) return true;
			await new Promise((r) => setTimeout(r, 10));
		}
		return pred();
	}
	frame(type: string) {
		return this.frames.find((f) => f.type === type);
	}
	waitFrame(type: string) {
		return this.until(() => !!this.frame(type)).then(() => this.frame(type));
	}
	waitClosed(ms = 1500) {
		return this.until(() => this.closed, ms);
	}
	close() {
		this.ws.close();
	}
}

let dir: string;
let devices: DeviceStore;
let pairing: Pairing;
let svc: RoamService;
let clock = 1_000_000;
let hostFrames: Array<{ type: string; [k: string]: unknown }> = [];
let audits: Array<{ action: string; label: string; source: string; detail?: string }> = [];
let srcOverride = new Map<string, string>();
let pairRequests: Array<{ label: string; source: string; replaces: boolean }> = [];
let host: RoamHost;
const PHONE = "10.0.0.2";

function start(extra: { authDeadlineMs?: number } = {}) {
	svc = createRoamServer({
		hostname: "127.0.0.1",
		port: 0,
		devices,
		pairing,
		host,
		audit: (e) => audits.push(e),
		assets: {
			html: fs.readFileSync(join(import.meta.dir, "roam-page.html"), "utf8"),
			js: fs.readFileSync(join(import.meta.dir, "roam-page.js"), "utf8"),
			css: fs.readFileSync(join(import.meta.dir, "roam-page.css"), "utf8"),
		},
		onPairRequest: (p) => pairRequests.push(p),
		now: () => clock,
		peer: {
			http: (req) => req.headers.get("x-test-src") ?? "127.0.0.1",
			// biome-ignore lint/suspicious/noExplicitAny: ws.data in tests.
			ws: (ws: any) => srcOverride.get(ws.data.connId) ?? ws.data.src,
		},
		...extra,
	});
}

/** Pair a phone the way a person does: window, code on the phone, yes on the Mac. */
async function pairPhone(src = PHONE, label = "phone") {
	const w = pairing.open(clock);
	const p = new Peer(svc.port, { src });
	await p.opened;
	p.send({ type: "roam:pair", code: w.code, label });
	await p.waitFrame("roam:pair-wait");
	expect(svc.approve(true)).toBe(label);
	const paid = await p.waitFrame("roam:paired");
	return { deviceId: paid?.deviceId as string, secret: paid?.secret as string };
}

/** Connect and prove, returning the ready peer. */
async function connect(cred: { deviceId: string; secret: string }, src = PHONE) {
	const p = new Peer(svc.port, { src });
	await p.opened;
	const ch = await p.waitFrame("roam:challenge");
	p.send({
		type: "roam:auth",
		deviceId: cred.deviceId,
		role: "viewer",
		mac: macFor(cred.secret, ch?.nonce, ch?.connId, "viewer", cred.deviceId),
	});
	await p.waitFrame("roam:ready");
	return { p, ch: ch as Frame };
}

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "roam-"));
	devices = new DeviceStore(join(dir, "roam", "devices.json"));
	pairing = new Pairing();
	clock = 1_000_000;
	hostFrames = [];
	audits = [];
	pairRequests = [];
	srcOverride = new Map();
	host = {
		opened() {},
		frame(_ws, frame) {
			hostFrames.push(frame);
			if (frame.type === "session:list") return { type: "session:list", live: [], past: [] };
			if (frame.type === "session:attach")
				return { type: "session:attached", sessionId: frame.sessionId };
			return { type: "session:detached", sessionId: null };
		},
		closed() {},
	};
});
afterEach(() => {
	svc?.stop();
	rmSync(dir, { recursive: true, force: true });
});

describe("C3 bind validation", () => {
	it("accepts only a WireGuard-subnet host address", () => {
		expect(() => validateRoamBind("10.8.0.100", "10.8.0.0/24")).not.toThrow();
		for (const bad of [
			"0.0.0.0",
			"::",
			"::1",
			"127.0.0.1",
			"127.9.9.9",
			"192.168.1.20",
			"10.8.0.0",
			"10.8.0.255",
			"localhost",
			"10.8.0.1.5",
			"10.8.0.01",
			"",
		]) {
			expect(() => validateRoamBind(bad, "10.8.0.0/24"), bad).toThrow(RoamBindError);
		}
		expect(() => validateRoamBind("10.8.0.100", "0.0.0.0/0")).toThrow(RoamBindError);
	});
});

describe("C1 viewer only", () => {
	it("a viewer's prompt frame is refused and never reaches the host", async () => {
		start();
		const cred = await pairPhone();
		const { p } = await connect(cred);
		p.send({ type: "prompt", text: "run something" });
		const e = await p.waitFrame("error");
		expect(e?.message).toBe("viewer cannot send prompts");
		p.send({ type: "session:create", channel: "tui" });
		p.send({ type: "prompt", text: "again" });
		await p.until(() => p.frames.filter((f) => f.type === "error").length >= 3);
		expect(hostFrames.filter((f) => f.type === "prompt" || f.type === "session:create")).toEqual(
			[],
		);
	});
});

describe("C5 unpaired source, pairing window", () => {
	it("a stranger gets silence: closed with no frame, empty 404 over HTTP", async () => {
		start();
		const p = new Peer(svc.port, { src: "10.0.0.99" });
		await p.waitClosed();
		expect(p.frames).toEqual([]);
		const r = await fetch(`http://127.0.0.1:${svc.port}/roam`, {
			headers: { "x-test-src": "10.0.0.99" },
		});
		expect(r.status).toBe(404);
		expect(await r.text()).toBe("");
	});
	it("one global counter of 3 across sources, then even the right code is dead", async () => {
		start();
		const w = pairing.open(clock);
		for (const src of ["10.0.0.5", "10.0.0.6", "10.0.0.7"]) {
			const p = new Peer(svc.port, { src });
			await p.opened;
			p.send({ type: "roam:pair", code: "WRONG123", label: "x" });
			await p.waitClosed();
		}
		const p4 = new Peer(svc.port, { src: "10.0.0.8" });
		await p4.waitClosed();
		expect(p4.frames).toEqual([]);
		expect(pairing.attempt(w.code, "10.0.0.8", "x", {}, clock)).toBe("closed");
	});
	it("the code dies after 5 minutes and after one success", async () => {
		start();
		const w = pairing.open(clock);
		clock += 5 * 60_000 + 1;
		expect(pairing.attempt(w.code, PHONE, "p", {}, clock)).toBe("closed");
		const w2 = pairing.open(clock);
		expect(pairing.attempt(w2.code, PHONE, "p", {}, clock)).toBe("ok");
		expect(pairing.attempt(w2.code, PHONE, "p", {}, clock)).toBe("closed");
	});
	it("a right code alone pairs nothing: the Mac must say yes, and No is the default", async () => {
		start();
		const w = pairing.open(clock);
		const p = new Peer(svc.port, { src: PHONE });
		await p.opened;
		p.send({ type: "roam:pair", code: w.code, label: "phone" });
		await p.waitFrame("roam:pair-wait");
		expect(devices.list()).toEqual([]);
		expect(pairRequests).toEqual([{ label: "phone", source: PHONE, replaces: false }]); // the Mac user is shown who is asking
		expect(svc.approve(false)).toBe(null);
		expect(devices.list()).toEqual([]);
		await p.waitFrame("roam:pair-denied");
		// no answer in time is also No
		const w2 = pairing.open(clock);
		const q = new Peer(svc.port, { src: PHONE });
		await q.opened;
		q.send({ type: "roam:pair", code: w2.code, label: "late" });
		await q.waitFrame("roam:pair-wait");
		clock += 61_000;
		expect(svc.approve(true)).toBe(null);
		expect(devices.list()).toEqual([]);
	});
});

describe("C6 the roam port serves nothing else", () => {
	it("serves /roam, /roam/app.js, /roam/app.css and 404s every daemon route", async () => {
		start();
		await pairPhone();
		const get = (p: string, init: RequestInit = {}) =>
			fetch(`http://127.0.0.1:${svc.port}${p}`, { ...init, headers: { "x-test-src": PHONE } });
		for (const ok of ["/roam", "/roam/app.js", "/roam/app.css"])
			expect((await get(ok)).status, ok).toBe(200);
		for (const no of [
			"/",
			"/health",
			"/audit/access",
			"/live",
			"/live/ws",
			"/computer",
			"/dispatch",
			"/store",
			"/ops/agent-pool/status",
			"/harness/run",
			"/huddle/x/stage",
			"/table/audio/a/b",
			"/roam/ws/x",
			"/roam/../health",
		]) {
			const r = await get(no);
			expect(r.status, no).toBe(404);
			expect(await r.text(), no).toBe("");
		}
		expect((await get("/audit/access", { method: "POST", body: "{}" })).status).toBe(404);
	});
	it("the legacy auth frame with a token gets nothing on the roam port", async () => {
		start();
		await pairPhone();
		const p = new Peer(svc.port, { src: PHONE });
		await p.opened;
		await p.waitFrame("roam:challenge");
		p.send({ type: "auth", token: "d".repeat(64) });
		await p.waitClosed();
		expect(p.frames.map((f) => f.type)).toEqual(["roam:challenge"]); // no auth:ok, no error text
	});
});

describe("C7 credential store", () => {
	it("devices.json is 0600 in a 0700 dir, shows the secret once, never logs it", async () => {
		start();
		const cred = await pairPhone();
		const file = join(dir, "roam", "devices.json");
		expect(statSync(file).mode & 0o777).toBe(0o600);
		expect(statSync(join(dir, "roam")).mode & 0o777).toBe(0o700);
		const row = JSON.parse(fs.readFileSync(file, "utf8"))[0];
		expect(row.secret).toBe(cred.secret);
		expect(row.secret).toMatch(/^[0-9a-f]{64}$/);
		expect(row.role).toBe("viewer");
		expect(row.address).toBe(PHONE);
		expect(JSON.stringify(audits)).not.toContain(cred.secret);
		// a restart reads the same file; no daemon token is in it
		expect(new DeviceStore(file).byId(cred.deviceId)?.secret).toBe(cred.secret);
		expect(fs.readFileSync(file, "utf8")).not.toMatch(/authToken|operatorToken/);
	});
});

describe("C8 nonce and proof", () => {
	it("a replayed auth frame on a new connection is refused", async () => {
		start();
		const cred = await pairPhone();
		// capture a real proof from connection A
		const a = new Peer(svc.port, { src: PHONE });
		await a.opened;
		const cha = await a.waitFrame("roam:challenge");
		const proof = {
			type: "roam:auth",
			deviceId: cred.deviceId,
			role: "viewer",
			mac: macFor(cred.secret, cha?.nonce, cha?.connId, "viewer", cred.deviceId),
		};
		a.send(proof);
		await a.waitFrame("roam:ready");
		const b = new Peer(svc.port, { src: PHONE });
		await b.opened;
		await b.waitFrame("roam:challenge");
		b.send(proof);
		expect(await b.waitFrame("roam:refused")).toBeTruthy();
		await b.waitClosed();
		expect(b.frame("roam:ready")).toBeUndefined();
	});
	it("the same nonce twice, an expired nonce and a wrong role are refused", async () => {
		start();
		const cred = await pairPhone();
		// twice on one connection
		const { p, ch } = await connect(cred);
		p.send({
			type: "roam:auth",
			deviceId: cred.deviceId,
			role: "viewer",
			mac: macFor(cred.secret, ch.nonce, ch.connId, "viewer", cred.deviceId),
		});
		// (already authenticated, so this is just a normal frame and is rejected as not allowed)
		expect(await p.waitFrame("error")).toBeTruthy();
		// expired
		const e = new Peer(svc.port, { src: PHONE });
		await e.opened;
		const che = await e.waitFrame("roam:challenge");
		clock += 31_000;
		e.send({
			type: "roam:auth",
			deviceId: cred.deviceId,
			role: "viewer",
			mac: macFor(cred.secret, che?.nonce, che?.connId, "viewer", cred.deviceId),
		});
		expect(await e.waitFrame("roam:refused")).toBeTruthy();
		clock -= 31_000;
		// the MAC covers the role: an operator claim is refused even with a MAC over "operator"
		const r = new Peer(svc.port, { src: PHONE });
		await r.opened;
		const chr = await r.waitFrame("roam:challenge");
		r.send({
			type: "roam:auth",
			deviceId: cred.deviceId,
			role: "operator",
			mac: macFor(cred.secret, chr?.nonce, chr?.connId, "operator", cred.deviceId),
		});
		expect(await r.waitFrame("roam:refused")).toBeTruthy();
		// and a viewer MAC computed for another connection id is refused
		const c = new Peer(svc.port, { src: PHONE });
		await c.opened;
		const chc = await c.waitFrame("roam:challenge");
		c.send({
			type: "roam:auth",
			deviceId: cred.deviceId,
			role: "viewer",
			mac: macFor(cred.secret, chc?.nonce, "0000000000000000", "viewer", cred.deviceId),
		});
		expect(await c.waitFrame("roam:refused")).toBeTruthy();
	});
});

describe("C9 source address on every frame", () => {
	it("the secret from another wg address is refused and audited as wrong network", async () => {
		start();
		const cred = await pairPhone();
		const p = new Peer(svc.port, { src: PHONE });
		await p.opened;
		await p.waitFrame("roam:challenge");
		// the thief has the secret but connects from 10.0.0.77: no paired address, no window, silence
		const thief = new Peer(svc.port, { src: "10.0.0.77" });
		await thief.waitClosed();
		expect(thief.frames).toEqual([]);
		// a second paired phone's address presenting the first one's secret: the proof is refused
		const other = await pairPhone("10.0.0.3", "tablet");
		void other;
		const t2 = new Peer(svc.port, { src: "10.0.0.3" });
		await t2.opened;
		const ch = await t2.waitFrame("roam:challenge");
		t2.send({
			type: "roam:auth",
			deviceId: cred.deviceId,
			role: "viewer",
			mac: macFor(cred.secret, ch?.nonce, ch?.connId, "viewer", cred.deviceId),
		});
		await t2.waitFrame("roam:refused");
		expect(audits.some((a) => a.detail === "roam: wrong network" && a.source === "10.0.0.3")).toBe(
			true,
		);
	});
	it("an address that changes after auth is refused on the next frame", async () => {
		start();
		const cred = await pairPhone();
		const { p, ch } = await connect(cred);
		p.send({ type: "ping" });
		expect(await p.waitFrame("pong")).toBeTruthy();
		srcOverride.set(ch.connId, "10.0.0.50");
		p.send({ type: "session:list" });
		expect(await p.waitFrame("roam:refused")).toBeTruthy();
		await p.waitClosed();
		expect(hostFrames).toEqual([]);
		expect(audits.some((a) => a.detail === "roam: wrong network" && a.source === "10.0.0.50")).toBe(
			true,
		);
	});
	it("an expired device is refused", async () => {
		start();
		const cred = await pairPhone();
		clock += 31 * 24 * 3600_000;
		const p = new Peer(svc.port, { src: PHONE });
		await p.waitClosed(); // its address no longer counts as paired: silence
		expect(p.frames).toEqual([]);
		void cred;
	});
});

describe("C10 origin, host, headers", () => {
	it("refuses a foreign or missing Origin and a foreign Host, and sets the page headers", async () => {
		start();
		await pairPhone();
		for (const origin of [
			"http://evil.example",
			`http://127.0.0.1:${svc.port + 1}`,
			"null",
			null,
		]) {
			const p = new Peer(svc.port, { origin });
			await p.waitClosed();
			expect(p.frames, String(origin)).toEqual([]);
		}
		// A raw request, because fetch will not send a foreign Host: exact Host or 403.
		const raw = async (hostHeader: string) => {
			let out = "";
			await new Promise<void>((done) => {
				Bun.connect({
					hostname: "127.0.0.1",
					port: svc.port,
					socket: {
						open(s) {
							s.write(
								`GET /roam HTTP/1.1\r\nHost: ${hostHeader}\r\nx-test-src: ${PHONE}\r\nConnection: close\r\n\r\n`,
							);
						},
						data(_s, d) {
							out += d.toString();
						},
						close() {
							done();
						},
					},
				});
			});
			return out.split("\r\n")[0];
		};
		expect(await raw("evil.example")).toContain("403");
		expect(await raw(`127.0.0.1:${svc.port + 1}`)).toContain("403");
		expect(await raw(`127.0.0.1:${svc.port}`)).toContain("200");
		const ok = await fetch(`http://127.0.0.1:${svc.port}/roam`, {
			headers: { "x-test-src": PHONE },
		});
		expect(ok.headers.get("content-security-policy")).toContain("default-src 'self'");
		expect(ok.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
		expect(ok.headers.get("x-frame-options")).toBe("DENY");
		expect(ok.headers.get("cache-control")).toBe("no-store");
	});
	it("the page has no inline script, no inline style, no third-party URL", () => {
		const html = fs.readFileSync(join(import.meta.dir, "roam-page.html"), "utf8");
		expect(html).not.toMatch(/<script(?![^>]*\bsrc=)/);
		expect(html).not.toMatch(/\sstyle=|<style|\sonclick=/);
		expect(html.match(/(?:src|href)="([^"]+)"/g)?.every((m) => /"\/roam\//.test(m))).toBe(true);
		const js = fs.readFileSync(join(import.meta.dir, "roam-page.js"), "utf8");
		expect(js).not.toMatch(/https?:\/\/|innerHTML|document\.write|eval\(/);
	});
});

describe("C11 limits", () => {
	it("closes an unauthenticated socket after the auth deadline", async () => {
		start({ authDeadlineMs: 150 });
		await pairPhone();
		const p = new Peer(svc.port, { src: PHONE });
		await p.opened;
		expect(await p.waitClosed(1500)).toBe(true);
	});
	it("allows 1 unauthenticated socket per source and 4 in all", async () => {
		start();
		await pairPhone();
		await pairPhone("10.0.0.3", "b");
		const a1 = new Peer(svc.port, { src: PHONE });
		await a1.opened;
		const a2 = new Peer(svc.port, { src: PHONE });
		await a2.waitClosed();
		expect(a1.closed).toBe(false);
		const b1 = new Peer(svc.port, { src: "10.0.0.3" });
		await b1.opened;
		pairing.open(clock);
		const more: Peer[] = [];
		for (const s of ["10.0.0.11", "10.0.0.12", "10.0.0.13"]) {
			const x = new Peer(svc.port, { src: s });
			await x.opened;
			more.push(x);
		}
		await new Promise((r) => setTimeout(r, 100));
		expect(svc.sockets()).toBeLessThanOrEqual(4);
	});
	it("closes a pre-auth frame over 64 KiB and rate-limits a flood", async () => {
		start();
		await pairPhone();
		const p = new Peer(svc.port, { src: PHONE });
		await p.opened;
		p.send(JSON.stringify({ type: "roam:auth", pad: "x".repeat(64 * 1024) }));
		await p.waitClosed();
		const { p: q } = await connect(await pairPhone("10.0.0.4", "d"), "10.0.0.4");
		for (let i = 0; i < 60; i++) q.send({ type: "ping" });
		await q.waitClosed();
		expect(audits.some((a) => a.action === "roam:rate-limited")).toBe(true);
	});
});

describe("C12 frame allowlist", () => {
	it("passes only list, attach, detach, abort, ping and strips what a viewer may not set", async () => {
		start();
		const { p } = await connect(await pairPhone());
		for (const type of [
			"session:create",
			"session:resume",
			"session:destroy",
			"session:compact",
			"cron:add",
			"approvals:register",
			"home:declare",
			"goal.start",
			"channel:post",
			"message:send",
			"auth",
			"identify",
			"roam:pair",
			"roam:auth",
		]) {
			p.send({ type, channel: "telegram", sessionId: "s_x", text: "hi" });
		}
		await p.until(() => p.frames.filter((f) => f.type === "error").length >= 12, 2500);
		expect(hostFrames).toEqual([]);
		p.send({ type: "session:attach", sessionId: "s_ok", channel: "telegram", resumeSecret: "z" });
		await p.waitFrame("session:attached");
		p.send({ type: "session:list", past: true, channel: "x" });
		await p.waitFrame("session:list");
		expect(hostFrames).toEqual([
			{ type: "session:attach", sessionId: "s_ok" },
			{ type: "session:list", past: false },
		]);
	});
});

describe("C13 audit is metadata only", () => {
	it("records pair, attach, list, refusal and revoke with label and source, no text", async () => {
		start();
		const cred = await pairPhone();
		const { p } = await connect(cred);
		p.send({ type: "prompt", text: "SENTINEL-8f3a" });
		p.send({ type: "session:attach", sessionId: "s_ok", note: "SENTINEL-8f3a" });
		await p.waitFrame("session:attached");
		svc.revoke("phone");
		const all = JSON.stringify(audits);
		expect(all).not.toContain("SENTINEL-8f3a");
		expect(all).not.toContain(cred.secret);
		for (const a of [
			"roam:pair",
			"roam:attach-auth",
			"roam:prompt-refused",
			"roam:attach",
			"roam:revoke",
		]) {
			expect(
				audits.some((x) => x.action === a && x.label !== undefined && x.source !== undefined),
				a,
			).toBe(true);
		}
	});
});

describe("C14 revoke and off", () => {
	it("revoke drops live sockets within 1 s and survives a restart", async () => {
		start();
		const cred = await pairPhone();
		const { p } = await connect(cred);
		const t = Date.now();
		expect(svc.revoke("phone")).toBe(true);
		await p.waitClosed(1000);
		expect(Date.now() - t).toBeLessThan(1000);
		expect(p.closed).toBe(true);
		// a new daemon reads the same file: the device is still gone, and its address is no longer paired
		svc.stop();
		const again = new DeviceStore(join(dir, "roam", "devices.json"));
		expect(again.byId(cred.deviceId)).toBeNull();
		expect(again.hasAddress(PHONE, clock)).toBe(false);
	});
	it("off closes every socket and the listener", async () => {
		start();
		const { p } = await connect(await pairPhone());
		const port = svc.port;
		svc.stop();
		await p.waitClosed();
		await expect(
			fetch(`http://127.0.0.1:${port}/roam`, { headers: { "x-test-src": PHONE } }),
		).rejects.toBeTruthy();
	});
});

describe("fix round 1: refusal reasons (H2)", () => {
	it("a revoked device is told revoked; a moved address or a replayed proof is told retry", async () => {
		start();
		const cred = await pairPhone();
		const { p, ch } = await connect(cred);
		svc.revoke("phone");
		expect((await p.waitFrame("roam:refused"))?.reason).toBe("revoked");
		// a replay is a retry, not a removal
		const cred2 = await pairPhone("10.0.0.8", "other");
		const { p: q, ch: ch2 } = await connect(cred2, "10.0.0.8");
		srcOverride.set(ch2.connId, "10.0.0.51");
		q.send({ type: "ping" });
		expect((await q.waitFrame("roam:refused"))?.reason).toBe("retry");
		void ch;
		const r = new Peer(svc.port, { src: "10.0.0.8" });
		await r.opened;
		await r.waitFrame("roam:challenge");
		r.send({ type: "roam:auth", deviceId: cred2.deviceId, role: "viewer", mac: "00".repeat(32) });
		expect((await r.waitFrame("roam:refused"))?.reason).toBe("retry");
	});
	it("an expired device is told revoked on its next frame", async () => {
		start();
		const { p } = await connect(await pairPhone());
		clock += 31 * 24 * 3600_000;
		p.send({ type: "ping" });
		expect((await p.waitFrame("roam:refused"))?.reason).toBe("revoked");
	});
});

describe("fix round 1: pairing answers and the label (H7, N5)", () => {
	it("tells the phone no versus timed out, and tells the Mac when a label is replaced", async () => {
		start();
		await pairPhone(PHONE, "phone");
		const w = pairing.open(clock);
		const p = new Peer(svc.port, { src: "10.0.0.9" });
		await p.opened;
		p.send({ type: "roam:pair", code: w.code, label: "phone" });
		await p.waitFrame("roam:pair-wait");
		expect(pairRequests.at(-1)).toEqual({ label: "phone", source: "10.0.0.9", replaces: true });
		svc.approve(false);
		expect((await p.waitFrame("roam:pair-denied"))?.reason).toBe("no");
		const w2 = pairing.open(clock);
		const q = new Peer(svc.port, { src: "10.0.0.9" });
		await q.opened;
		q.send({ type: "roam:pair", code: w2.code, label: "fresh" });
		await q.waitFrame("roam:pair-wait");
		expect(pairRequests.at(-1)?.replaces).toBe(false);
		clock += 61_000;
		svc.approve(true);
		expect((await q.waitFrame("roam:pair-denied"))?.reason).toBe("timeout");
	});
});

describe("fix round 1 (N2, N3, N4, N10)", () => {
	it("N4 an empty source address is never admitted", async () => {
		start();
		pairing.open(clock);
		const r = await fetch(`http://127.0.0.1:${svc.port}/roam`, { headers: { "x-test-src": "" } });
		expect(r.status).toBe(404);
		const p = new Peer(svc.port, { src: "" });
		await p.waitClosed();
		expect(p.frames).toEqual([]);
	});
	it("N2 a huge frame closes the socket", async () => {
		start();
		await pairPhone();
		const p = new Peer(svc.port, { src: PHONE });
		await p.opened;
		p.send(JSON.stringify({ type: "roam:auth", pad: "x".repeat(2 * 1024 * 1024) }));
		await p.waitClosed();
		expect(p.closed).toBe(true);
	});
	it("N3 an oversized or odd session id and frame type are capped before the audit", async () => {
		start();
		const { p } = await connect(await pairPhone());
		p.send({ type: "session:attach", sessionId: "A".repeat(60_000) });
		p.send({ type: "evil type\nforged line", sessionId: "x" });
		await p.until(
			() =>
				p.frames.filter((f) => f.type === "error").length >= 1 &&
				audits.some((a) => a.action === "roam:frame-refused"),
		);
		const all = JSON.stringify(audits);
		expect(all.length).toBeLessThan(5000);
		expect(all).not.toContain("AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA");
		expect(audits.find((a) => a.action === "roam:frame-refused")?.detail).toMatch(/^[\w:.-]+$/);
		expect(hostFrames[0]).toEqual({ type: "session:attach", sessionId: "" });
	});
	it("N10 the CSP names this listener's own ws address and no wildcard", async () => {
		start();
		await pairPhone();
		const r = await fetch(`http://127.0.0.1:${svc.port}/roam`, {
			headers: { "x-test-src": PHONE },
		});
		const csp = r.headers.get("content-security-policy") ?? "";
		expect(csp).toContain(`connect-src 'self' ws://127.0.0.1:${svc.port}`);
		expect(csp).not.toMatch(/\*/);
	});
});

describe("C17 and C15 hygiene", () => {
	it("roam code imports only node: modules and relative files", () => {
		for (const f of ["roam.ts", "roam-runtime.ts"]) {
			const src = fs.readFileSync(join(import.meta.dir, f), "utf8");
			const specs = [...src.matchAll(/from "([^"]+)"/g)].map((m) => m[1] as string);
			for (const s of specs)
				expect(s.startsWith("node:") || s.startsWith("./"), `${f}: ${s}`).toBe(true);
		}
	});
	it("DAEMON-PROTOCOL.md no longer says an attached prompt runs with no approval turn", () => {
		const doc = fs.readFileSync(
			join(import.meta.dir, "../../docs/specs/DAEMON-PROTOCOL.md"),
			"utf8",
		);
		expect(doc).not.toContain("runs with no approval turn");
		expect(doc).toContain("## Roam (v1.10)");
		expect(doc).toContain("viewer only");
	});
});

describe("C4 hub ACL check script (the real check is on the hub and is unproven here)", () => {
	const script = join(import.meta.dir, "../../scripts/roam-hub-acl-check.sh");
	const run = (args: string[]) => Bun.spawnSync(["sh", script, ...args]);
	it("fails when the port is reachable and when AllowedIPs are wider than /32, passes otherwise", async () => {
		const open = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {}, open() {} } });
		const wide = join(dir, "wide.txt");
		const narrow = join(dir, "narrow.txt");
		fs.writeFileSync(wide, "KEY1\t10.8.0.100/32\nKEY2\t10.8.0.0/24\n");
		fs.writeFileSync(narrow, "KEY1\t10.8.0.100/32\nKEY2\t10.8.0.50/32\n");
		expect(run(["127.0.0.1", String(open.port)]).exitCode).toBe(1);
		open.stop(true);
		expect(run(["127.0.0.1", String(open.port)]).exitCode).toBe(0);
		expect(run(["127.0.0.1", String(open.port), wide]).exitCode).toBe(1);
		expect(run(["127.0.0.1", String(open.port), narrow]).exitCode).toBe(0);
		expect(run([]).exitCode).toBe(2);
	});
});

describe("page crypto (C18: http is not a secure context, so no crypto.subtle)", () => {
	it("the page's SHA-256 and HMAC equal node:crypto", () => {
		const secret = "ab".repeat(32);
		for (const m of [
			"",
			"a",
			"roam1|n|c|viewer|id",
			"x".repeat(55),
			"x".repeat(56),
			"x".repeat(64),
			"x".repeat(1000),
		]) {
			expect(page.hmacHex(secret, m)).toBe(createHmac("sha256", secret).update(m).digest("hex"));
		}
		expect(page.hmacHex(secret, "roam1|n|c|viewer|id")).toBe(
			macFor(secret, "n", "c", "viewer", "id"),
		);
	});
});
