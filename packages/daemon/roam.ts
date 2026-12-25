/**
 * Roam, slice 1 (#143): WATCH a running 8gent Code session from a phone browser, over our
 * own WireGuard. Viewer only. A viewer lists, attaches, reads the transcript and sees live
 * events; it can never send a prompt (8SO read, conditions C1-C18).
 *
 * This file is the whole policy and is pure of the gateway: the listener, the device
 * store, pairing, the nonce proof and every limit. gateway.ts supplies a RoamHost (how a
 * roam socket sees sessions). Nothing here imports the daemon's HTTP routes, so the roam
 * port serves /roam, /roam/app.js and the /roam/ws upgrade and nothing else (C6).
 *
 * Credential scheme (C7), stated once: devices.json holds each device's raw 256-bit secret
 * (file 0600, dir 0700). The phone proves it with HMAC-SHA256(secret, nonce|connId|role|id).
 * The secret is shown to the phone once and never logged. Whoever steals devices.json can
 * answer the proof for those devices, but only from the paired WireGuard address, only until
 * expiry or /roam revoke, only as a viewer, and it is NOT the daemon token. node:crypto only.
 */

import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";

export const ROAM_DEFAULT_PORT = 18790;
export const ROAM_FRAME_TYPES = [
	"session:list",
	"session:attach",
	"session:detach",
	"session:abort",
	"ping",
] as const;

const PRE_AUTH_MAX_BYTES = 64 * 1024;
const AUTH_DEADLINE_MS = 10_000;
const NONCE_TTL_MS = 30_000;
const PAIR_TTL_MS = 5 * 60_000;
const PAIR_TRIES = 3;
const PAIR_CONFIRM_MS = 60_000;
const DEVICE_TTL_MS = 30 * 24 * 3600_000;
const MAX_SOCKETS = 4;
const RATE_WINDOW_MS = 10_000;
const RATE_MAX_FRAMES = 40;
const CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"; // 32 symbols, 8 chars = 40 bits

// ---------------------------------------------------------------- bind (C3)

export class RoamBindError extends Error {}

function ipv4(s: string): number | null {
	const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(s);
	if (!m) return null;
	let n = 0;
	for (let i = 1; i <= 4; i++) {
		const part = m[i] as string;
		if (part.length > 1 && part.startsWith("0")) return null;
		const o = Number(part);
		if (o > 255) return null;
		n = n * 256 + o;
	}
	return n;
}

/** Throws unless `host` is a single IPv4 address inside the WireGuard subnet. Never a wildcard, never loopback. */
export function validateRoamBind(host: string, subnet: string): void {
	const addr = ipv4(host);
	if (addr === null) throw new RoamBindError(`roam bind must be an IPv4 address, got "${host}"`);
	if (addr === 0) throw new RoamBindError("roam never binds 0.0.0.0");
	if (Math.floor(addr / 2 ** 24) === 127) throw new RoamBindError("roam never binds loopback");
	const [net, bitsRaw] = subnet.split("/");
	const base = ipv4(net ?? "");
	const bits = Number(bitsRaw);
	if (base === null || !Number.isInteger(bits) || bits < 8 || bits > 30) {
		throw new RoamBindError(`bad roam subnet "${subnet}"`);
	}
	const size = 2 ** (32 - bits);
	const start = base - (base % size);
	if (addr < start || addr >= start + size) {
		throw new RoamBindError(`${host} is not inside the WireGuard subnet ${subnet}`);
	}
	if (addr === start || addr === start + size - 1) {
		throw new RoamBindError(`${host} is the network or broadcast address`);
	}
}

// ---------------------------------------------------------------- devices (C7)

export interface Device {
	id: string;
	label: string;
	role: "viewer";
	secret: string;
	address: string;
	created: number;
	expires: number;
}

export class DeviceStore {
	private rows: Device[] = [];
	constructor(readonly file: string) {
		try {
			const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
			if (Array.isArray(parsed)) this.rows = parsed as Device[];
		} catch {
			this.rows = [];
		}
	}
	private save(): void {
		fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
		const tmp = `${this.file}.${process.pid}.tmp`;
		fs.writeFileSync(tmp, JSON.stringify(this.rows), { mode: 0o600 });
		fs.chmodSync(tmp, 0o600);
		fs.renameSync(tmp, this.file);
	}
	list(): Device[] {
		return [...this.rows];
	}
	byId(id: unknown): Device | null {
		return typeof id === "string" ? (this.rows.find((d) => d.id === id) ?? null) : null;
	}
	/** True when a live (unexpired) device is paired from this address. */
	hasAddress(address: string, now: number): boolean {
		return this.rows.some((d) => d.address === address && d.expires > now);
	}
	mint(label: string, address: string, now: number): Device {
		// One row per label: pairing again under the same label replaces the old device.
		this.rows = this.rows.filter((d) => d.label !== label);
		const d: Device = {
			id: randomBytes(8).toString("hex"),
			label,
			role: "viewer",
			secret: randomBytes(32).toString("hex"),
			address,
			created: now,
			expires: now + DEVICE_TTL_MS,
		};
		this.rows.push(d);
		this.save();
		return d;
	}
	revoke(label: string): Device | null {
		const d = this.rows.find((r) => r.label === label) ?? null;
		if (!d) return null;
		this.rows = this.rows.filter((r) => r !== d);
		this.save();
		return d;
	}
	/** Rotating expiry: a device in use stays paired. */
	touch(id: string, now: number): void {
		const d = this.byId(id);
		if (d) {
			d.expires = now + DEVICE_TTL_MS;
			this.save();
		}
	}
}

// ---------------------------------------------------------------- proof (C8)

export function macFor(
	secret: string,
	nonce: string,
	connId: string,
	role: string,
	deviceId: string,
): string {
	return createHmac("sha256", secret)
		.update(`roam1|${nonce}|${connId}|${role}|${deviceId}`)
		.digest("hex");
}

function safeEqualHex(a: unknown, b: string): boolean {
	if (typeof a !== "string" || a.length !== b.length || !/^[0-9a-f]+$/.test(a)) return false;
	return timingSafeEqual(Buffer.from(a, "hex"), Buffer.from(b, "hex"));
}

// ---------------------------------------------------------------- pairing (C5)

export interface PairPending {
	source: string;
	label: string;
	until: number;
	/** The phone socket waiting for the verdict. */
	ws: object;
}

/**
 * One active window at a time, opened only by /roam pair on the Mac. ONE global attempt
 * counter (3 across every source). A correct code is spent at once and the device is minted
 * only after the Mac user says yes, which defaults to No after 60 s.
 */
export class Pairing {
	private code: string | null = null;
	private expires = 0;
	private tries = 0;
	pending: PairPending | null = null;
	open(now: number): { code: string; expiresAt: number } {
		const bytes = randomBytes(8);
		this.code = [...bytes].map((b) => CODE_ALPHABET[b % 32]).join("");
		this.expires = now + PAIR_TTL_MS;
		this.tries = 0;
		this.pending = null;
		return { code: this.code, expiresAt: this.expires };
	}
	isOpen(now: number): boolean {
		return this.code !== null && now < this.expires;
	}
	close(): void {
		this.code = null;
		this.pending = null;
	}
	/** "ok": code right, waiting for the Mac. "bad": wrong guess. "closed": no window. */
	attempt(
		guess: unknown,
		source: string,
		label: string,
		ws: object,
		now: number,
	): "ok" | "bad" | "closed" {
		if (!this.isOpen(now) || this.pending) return "closed";
		const want = this.code as string;
		const good =
			typeof guess === "string" &&
			guess.length === want.length &&
			timingSafeEqual(Buffer.from(guess), Buffer.from(want));
		if (!good) {
			this.tries++;
			if (this.tries >= PAIR_TRIES) this.code = null;
			return "bad";
		}
		this.code = null; // single use
		this.pending = { source, label, until: now + PAIR_CONFIRM_MS, ws };
		return "ok";
	}
	/** Remove and return the pending pairing, whatever the verdict. */
	take(): PairPending | null {
		const p = this.pending;
		this.pending = null;
		return p;
	}
}

// ---------------------------------------------------------------- the listener

/** How a roam socket sees sessions. gateway.ts implements it; tests fake it. */
export interface RoamHost {
	/** An authenticated roam socket exists. `send` writes one JSON frame to it. */
	opened(ws: object, send: (m: unknown) => void, label: string, address: string): void;
	/** A list/attach/detach/abort frame, already reduced to the allowed fields. Returns the reply. */
	frame(ws: object, frame: { type: string; [k: string]: unknown }): unknown;
	closed(ws: object): void;
}

export type RoamAudit = (event: {
	action: string;
	label: string;
	source: string;
	sessionId?: string | null;
	detail?: string;
}) => void;

export interface RoamOptions {
	hostname: string;
	port: number;
	devices: DeviceStore;
	pairing: Pairing;
	host: RoamHost;
	audit: RoamAudit;
	/** The page and its two assets, served at /roam, /roam/app.js and /roam/app.css and nowhere else. */
	assets: { html: string; js: string; css: string };
	/** A phone entered the right code: tell the Mac user who and from where, so they can say yes or no. */
	onPairRequest?: (p: { label: string; source: string; replaces: boolean }) => void;
	now?: () => number;
	/** TEST SEAM. startRoam never passes it. Resolves the peer address of a request or socket. */
	peer?: { http(req: Request): string; ws(ws: object): string };
	authDeadlineMs?: number;
}

interface WsData {
	connId: string;
	src: string;
	authed: boolean;
	deviceId?: string;
	label?: string;
	frames: number[];
	timer?: ReturnType<typeof setTimeout>;
}
type Sock = {
	data: WsData;
	send(s: string): unknown;
	close(code?: number): unknown;
	remoteAddress?: string;
};

export interface RoamService {
	port: number;
	/** Drop one device and every live socket of it. Survives restart (the row is gone). */
	revoke(label: string): boolean;
	/** The Mac user's verdict on the pending pairing. Returns the label paired, or null. */
	approve(yes: boolean): string | null;
	sockets(): number;
	/** /roam off: close every socket and the listener. */
	stop(): void;
}

export function createRoamServer(opts: RoamOptions): RoamService {
	const now = opts.now ?? Date.now;
	const peerHttp: (req: Request) => string =
		opts.peer?.http ?? ((req: Request) => server.requestIP(req)?.address ?? "");
	const peerWs = opts.peer?.ws ?? ((ws: object) => (ws as Sock).remoteAddress ?? "");
	const socks = new Set<Sock>();
	const nonces = new Map<string, { nonce: string; exp: number }>();
	const buckets = new Map<string, number[]>();
	const deadline = opts.authDeadlineMs ?? AUTH_DEADLINE_MS;
	const origin = () => `http://${opts.hostname}:${server.port}`;

	const sendTo = (s: Sock, m: unknown) => {
		try {
			s.send(JSON.stringify(m));
		} catch {
			// socket gone
		}
	};
	const drop = (s: Sock, frame?: unknown) => {
		if (frame) sendTo(s, frame);
		try {
			s.close();
		} catch {
			// already closed
		}
	};
	const limited = (src: string): boolean => {
		const t = now();
		const b = (buckets.get(src) ?? []).filter((x) => t - x < RATE_WINDOW_MS);
		b.push(t);
		buckets.set(src, b);
		return b.length > RATE_MAX_FRAMES;
	};
	const csp = (): Record<string, string> => ({
		// connect-src names this listener's own ws address, never a wildcard: older iOS Safari
		// does not match ws:// to 'self'.
		"content-security-policy": `default-src 'self'; connect-src 'self' ws://${opts.hostname}:${server.port}; frame-ancestors 'none'; base-uri 'none'; form-action 'none'`,
		"x-frame-options": "DENY",
		"x-content-type-options": "nosniff",
		"cache-control": "no-store",
		"referrer-policy": "no-referrer",
	});
	const empty404 = () => new Response(null, { status: 404 });
	/** A cleared device must never be retried; anything else may be a slow connect or a moved address. */
	const REVOKED = { type: "roam:refused", reason: "revoked" } as const;
	const RETRY = { type: "roam:refused", reason: "retry" } as const;
	const safeSession = (v: unknown): string | null =>
		typeof v === "string" && /^[\w-]{1,64}$/.test(v) ? v : null;

	const server: ReturnType<typeof Bun.serve<WsData>> = Bun.serve<WsData>({
		port: opts.port,
		hostname: opts.hostname,
		fetch(req, srv) {
			const url = new URL(req.url);
			const t = now();
			const src = peerHttp(req);
			if (!src) return empty404();
			// C5: an unpaired source with no pairing window gets an empty 404, nothing else.
			if (!opts.devices.hasAddress(src, t) && !opts.pairing.isOpen(t)) return empty404();
			// C10: exact Host, always.
			if (req.headers.get("host") !== `${opts.hostname}:${server.port}`) {
				return new Response(null, { status: 403 });
			}
			const asset =
				req.method !== "GET"
					? null
					: url.pathname === "/roam"
						? [opts.assets.html, "text/html"]
						: url.pathname === "/roam/app.js"
							? [opts.assets.js, "text/javascript"]
							: url.pathname === "/roam/app.css"
								? [opts.assets.css, "text/css"]
								: null;
			if (asset)
				return new Response(asset[0], {
					headers: { "content-type": `${asset[1]}; charset=utf-8`, ...csp() },
				});
			if (url.pathname === "/roam/ws") {
				// C10: the page that opens the socket must be this listener's own page.
				if (req.headers.get("origin") !== origin()) return new Response(null, { status: 403 });
				const data: WsData = {
					connId: randomBytes(8).toString("hex"),
					src,
					authed: false,
					frames: [],
				};
				if (srv.upgrade(req, { data })) return undefined;
				return new Response(null, { status: 426 });
			}
			return empty404(); // C6: no other route exists here
		},
		websocket: {
			// Bun buffers a whole message before our 64 KiB check; cap it at the socket.
			maxPayloadLength: PRE_AUTH_MAX_BYTES + 1024,
			open(raw) {
				const s = raw as unknown as Sock;
				const t = now();
				const src = peerWs(raw);
				s.data.src = src;
				if (!src) return drop(s); // an empty peer address is never admitted
				const paired = opts.devices.hasAddress(src, t);
				// Silence for strangers (C5) and the limits (C11): close, no frame, no text.
				if (!paired && !opts.pairing.isOpen(t)) return drop(s);
				if (socks.size >= MAX_SOCKETS) return drop(s);
				for (const o of socks) if (!o.data.authed && o.data.src === src) return drop(s);
				socks.add(s);
				s.data.timer = setTimeout(() => {
					if (!s.data.authed && !pairingWaiting(s)) drop(s);
				}, deadline);
				if (paired) {
					const nonce = randomBytes(16).toString("hex");
					nonces.set(s.data.connId, { nonce, exp: t + NONCE_TTL_MS });
					sendTo(s, { type: "roam:challenge", nonce, connId: s.data.connId });
				}
			},
			message(raw, data) {
				const s = raw as unknown as Sock;
				const text = typeof data === "string" ? data : new TextDecoder().decode(data);
				if (Buffer.byteLength(text) > PRE_AUTH_MAX_BYTES) return drop(s);
				if (limited(s.data.src)) {
					opts.audit({
						action: "roam:rate-limited",
						label: s.data.label ?? "-",
						source: s.data.src,
					});
					return drop(s);
				}
				let msg: { type?: unknown; [k: string]: unknown };
				try {
					msg = JSON.parse(text);
				} catch {
					return drop(s);
				}
				if (typeof msg !== "object" || msg === null || typeof msg.type !== "string") return drop(s);
				if (!s.data.authed) return preAuth(s, msg as { type: string; [k: string]: unknown });
				postAuth(s, msg as { type: string; [k: string]: unknown });
			},
			close(raw) {
				const s = raw as unknown as Sock;
				if (s.data.timer) clearTimeout(s.data.timer);
				nonces.delete(s.data.connId);
				if (opts.pairing.pending?.ws === raw) opts.pairing.pending = null;
				if (socks.delete(s) && s.data.authed) {
					opts.host.closed(raw);
					opts.audit({ action: "roam:detach", label: s.data.label ?? "-", source: s.data.src });
				}
			},
		},
	});

	const pairingWaiting = (s: Sock) => opts.pairing.pending?.ws === (s as unknown as object);

	function preAuth(s: Sock, msg: { type: string; [k: string]: unknown }) {
		const t = now();
		if (msg.type === "roam:pair") {
			const label =
				typeof msg.label === "string" ? msg.label.replace(/[^\w .-]/g, "").slice(0, 32) : "";
			if (!label) return drop(s);
			const r = opts.pairing.attempt(msg.code, s.data.src, label, s as unknown as object, t);
			opts.audit({ action: `roam:pair-${r}`, label, source: s.data.src });
			if (r === "closed") return drop(s);
			if (r === "bad") return drop(s, { type: "roam:pair-bad" });
			sendTo(s, { type: "roam:pair-wait" });
			opts.onPairRequest?.({
				label,
				source: s.data.src,
				replaces: opts.devices.list().some((d) => d.label === label),
			});
			setTimeout(() => {
				// Default No: nobody said yes in time. Also frees the slot if a newer /roam pair
				// replaced this pending request while it waited.
				if (opts.pairing.pending?.ws === (s as unknown as object)) {
					opts.pairing.take();
					opts.audit({ action: "roam:pair-timeout", label, source: s.data.src });
					drop(s, { type: "roam:pair-denied", reason: "timeout" });
				} else if (!s.data.authed) drop(s);
			}, PAIR_CONFIRM_MS + 50);
			return;
		}
		if (msg.type !== "roam:auth") return drop(s); // nothing else before the proof, not even an error
		const refuse = (why: string, label = "-", frame: unknown = RETRY) => {
			opts.audit({ action: "roam:refused", label, source: s.data.src, detail: why });
			drop(s, frame);
		};
		const n = nonces.get(s.data.connId);
		nonces.delete(s.data.connId); // single use, spent whether or not the proof is right
		if (!n || t > n.exp) return refuse("no live nonce");
		const d = opts.devices.byId(msg.deviceId);
		if (!d || d.expires <= t) return refuse("unknown or expired device", "-", REVOKED);
		if (d.address !== s.data.src) return refuse("roam: wrong network", d.label);
		if (msg.role !== d.role) return refuse("role mismatch", d.label);
		if (!safeEqualHex(msg.mac, macFor(d.secret, n.nonce, s.data.connId, d.role, d.id))) {
			return refuse("bad proof", d.label);
		}
		if (s.data.timer) clearTimeout(s.data.timer);
		s.data.authed = true;
		s.data.deviceId = d.id;
		s.data.label = d.label;
		opts.devices.touch(d.id, t);
		opts.host.opened(s as unknown as object, (m) => sendTo(s, m), d.label, s.data.src);
		opts.audit({ action: "roam:attach-auth", label: d.label, source: s.data.src });
		sendTo(s, { type: "roam:ready", role: d.role, label: d.label });
	}

	function postAuth(s: Sock, msg: { type: string; [k: string]: unknown }) {
		const t = now();
		const d = opts.devices.byId(s.data.deviceId);
		// C9 and C14: the device, its expiry and its address are re-checked on EVERY frame.
		if (!d) {
			opts.audit({
				action: "roam:refused",
				label: s.data.label ?? "-",
				source: s.data.src,
				detail: "revoked",
			});
			return drop(s, REVOKED);
		}
		if (d.expires <= t) return drop(s, REVOKED);
		const now_src = peerWs(s as unknown as object);
		if (now_src !== d.address) {
			opts.audit({
				action: "roam:refused",
				label: d.label,
				source: now_src,
				detail: "roam: wrong network",
			});
			return drop(s, RETRY);
		}
		const type = msg.type;
		if (type === "prompt") {
			opts.audit({ action: "roam:prompt-refused", label: d.label, source: now_src });
			return sendTo(s, { type: "error", message: "viewer cannot send prompts" });
		}
		if (!(ROAM_FRAME_TYPES as readonly string[]).includes(type)) {
			opts.audit({
				action: "roam:frame-refused",
				label: d.label,
				source: now_src,
				detail: type.replace(/[^\w:.-]/g, "_").slice(0, 40),
			});
			return sendTo(s, { type: "error", message: "frame not allowed for a viewer" });
		}
		if (type === "ping") return sendTo(s, { type: "pong" });
		// Reduce to the fields a viewer may set: no channel, no persist, no resume secret.
		const frame: { type: string; [k: string]: unknown } = { type };
		if (type === "session:list") {
			frame.past = false;
			if (Number.isInteger(msg.limit)) frame.limit = msg.limit;
		}
		// A session id is at most 64 id characters; anything else is passed on as absent and the host refuses it.
		if (type === "session:attach") frame.sessionId = safeSession(msg.sessionId) ?? "";
		if (type === "session:abort" && typeof msg.sessionId === "string")
			frame.sessionId = safeSession(msg.sessionId) ?? "";
		const reply = opts.host.frame(s as unknown as object, frame);
		opts.audit({
			action: `roam:${type.slice(8)}`,
			label: d.label,
			source: now_src,
			sessionId: safeSession(frame.sessionId),
		});
		sendTo(s, reply);
	}

	return {
		get port() {
			return server.port as number;
		},
		revoke(label) {
			const d = opts.devices.revoke(label);
			if (!d) return false;
			for (const s of [...socks]) if (s.data.deviceId === d.id) drop(s, REVOKED);
			opts.audit({ action: "roam:revoke", label, source: "mac" });
			return true;
		},
		approve(yes) {
			const p = opts.pairing.take();
			if (!p) return null;
			const s = p.ws as unknown as Sock;
			// Default No: only an explicit yes inside the confirm window pairs.
			if (!yes || now() >= p.until) {
				opts.audit({ action: "roam:pair-denied", label: p.label, source: p.source });
				drop(s, { type: "roam:pair-denied", reason: yes ? "timeout" : "no" });
				return null;
			}
			const d = opts.devices.mint(p.label, p.source, now());
			sendTo(s, {
				type: "roam:paired",
				deviceId: d.id,
				secret: d.secret,
				role: d.role,
				label: d.label,
			});
			opts.audit({ action: "roam:pair", label: d.label, source: p.source });
			try {
				s.close();
			} catch {
				// phone already left; the device exists and can be revoked
			}
			return d.label;
		},
		sockets: () => socks.size,
		stop() {
			for (const s of [...socks]) drop(s);
			server.stop(true);
		},
	};
}
