/**
 * Founder cell mode (8gi-ops#95): the daemon as ONE tenant's always-on 8gent
 * team. Started by packages/daemon/cell.ts when the image runs with
 * CELL_MODE=founder; with no CELL_MODE the image is the board vessel, as before.
 *
 * This file reads the cell's env, rewrites the daemon env for one tenant, and
 * holds the gate every model call passes: a local daily token cap, and, when
 * USAGE_URL is set, the usage meter (8gi-governance PR 1307).
 *
 * The cell holds only its own key, USAGE_KEY = HMAC-SHA256(root, "usage:" + slug)
 * as hex, made by the provisioner and sent as x-usage-key. A cell that finds the
 * root USAGE_SECRET in its env refuses to start: that is a provisioning bug.
 *
 * The local cap's ledger sits in <data>/keys/, which no 8gent tool may read or
 * write, and fails closed: a missing ledger on a day this process has made calls,
 * or any unreadable or garbled one, counts as the cap reached (8SO B1).
 *
 * The meter: GET /usage/allowed before each call, POST /usage/record after.
 * Any answer that is not `{ allowed: true }` is a stop (fail closed). Only a
 * meter that cannot be reached (network error or timeout) falls back to the
 * local daily cap alone. The local cap applies on every path.
 *
 * Nothing here logs the usage key, the model endpoint or any figure the
 * founder could see. Imports nothing from the daemon: cell.ts runs this before
 * the daemon modules read their env at import time. The run_command sandbox
 * module is imported only inside cellSandboxProbe, after the env is applied.
 */

import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

export const FOUNDER_MODE = "founder";
export const DEFAULT_CELL_DATA_DIR = "/data";
export const DEFAULT_CELL_PORT = "8080";

/** Founder-facing. No figures. */
export const DAILY_CAP_MESSAGE =
	"Your 8gent team has used today's included usage. It picks up again tomorrow.";
/** Founder-facing, the meter's own wording (gov-meter USAGE_STOP_WORDING). No figures. */
export const METER_STOP_MESSAGE =
	"You have used this month's included usage. We will be in touch to raise it.";

/** Founder-facing, for a gate that failed outright (fail closed). No figures. */
export const CELL_GATE_FAILED_MESSAGE =
	"Your 8gent team is paused for a moment. Please try again shortly.";

/** The meter's slug shape (gov-meter src/lib/onboard-plan.ts SLUG_SHAPE). */
const SLUG_SHAPE = /^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$/;
const PLAN_SHAPE = /^[a-z0-9-]{1,32}$/;
/** A rented model service's key: the founders-only key's shape (gov-meter provision-live-os modelKeyOk). */
const MODEL_KEY_SHAPE = /^[A-Za-z0-9._-]{20,3000}$/;
/** The meter refuses a single record above this (gov-meter MAX_CALL_CENTS). */
const MAX_CALL_CENTS = 100_00;
const METER_TIMEOUT_MS = 5_000;
/** The cell's own meter key: HMAC-SHA256 as hex. */
const USAGE_KEY_SHAPE = /^[0-9a-f]{64}$/;

/** Channels a founder cell never opens: board officers (table, day8) and Telegram. */
export const CELL_REFUSED_CHANNELS: ReadonlySet<string> = new Set(["table", "day8", "telegram"]);

/** Env a founder cell drops, so no board, Telegram or mesh path can start. */
const DROPPED_ENV = [
	"TELEGRAM_BOT_TOKEN",
	"TELEGRAM_AUTHORIZED_CHAT_IDS",
	"EIGHT_TELEGRAM_LOCAL",
	"GROVE_ENABLED",
	"BOARD_MEMBER_CODE",
	"EIGHT_DAEMON_LOCAL",
	"EIGHT_AUTO_APPROVE",
	"CONTROL_PLANE_URL",
	"VESSEL_MODE",
];

type Env = Record<string, string | undefined>;

export interface CellConfig {
	mode: typeof FOUNDER_MODE;
	tenant: string;
	plan: string;
	modelUrl: string;
	/**
	 * CELL_MODEL. When it is unset this is "" until bootCell reads the one model
	 * the endpoint at CELL_MODEL_URL serves from its own list: no model name is
	 * written into this file.
	 */
	model: string;
	/**
	 * CELL_MODEL_KEY: the key of a rented model service at CELL_MODEL_URL, named as
	 * rented; null for our own model server, which takes none. Held by the pool only.
	 */
	modelKey: string | null;
	dataDir: string;
	dailyTokenCap: number;
	/** Euro cents per million tokens, for POST /usage/record. Above 0 when the meter is on. */
	centsPerMillionTokens: number;
	usage: { url: string; key: string } | null;
}

/** The cell config, or null when this is not a founder cell (the board vessel). Throws on bad env. */
export function readCellConfig(env: Env): CellConfig | null {
	const mode = env.CELL_MODE?.trim();
	if (!mode) return null;
	if (mode !== FOUNDER_MODE) throw new Error(`CELL_MODE must be "${FOUNDER_MODE}" or unset`);
	// The root secret signs every tenant's key. A cell never holds it, so its
	// presence is a provisioning bug. The value is never read or echoed.
	if (env.USAGE_SECRET !== undefined) throw new Error("root usage secret present");

	const tenant = env.CELL_TENANT?.trim() ?? "";
	if (!SLUG_SHAPE.test(tenant)) throw new Error("CELL_TENANT must be a tenant slug (a-z, 0-9, -)");

	const plan = env.CELL_PLAN?.trim() || "founder";
	if (!PLAN_SHAPE.test(plan)) throw new Error("CELL_PLAN must be a plan id (a-z, 0-9, -)");

	const modelUrl = (env.CELL_MODEL_URL?.trim() ?? "").replace(/\/+$/, "");
	if (!isHttpUrl(modelUrl)) throw new Error("CELL_MODEL_URL must be an http(s) URL");

	// A rented model service needs its key. It goes only to CELL_MODEL_URL, never
	// over plain http off this host, and no error ever carries its value.
	const rawModelKey = env.CELL_MODEL_KEY?.trim() ?? "";
	let modelKey: string | null = null;
	if (rawModelKey) {
		if (!MODEL_KEY_SHAPE.test(rawModelKey)) throw new Error("CELL_MODEL_KEY is not of a model key's shape");
		const u = new URL(modelUrl);
		if (u.protocol !== "https:" && !LOOPBACK.has(u.hostname)) {
			throw new Error("CELL_MODEL_KEY needs an https CELL_MODEL_URL (plain http only on loopback)");
		}
		modelKey = rawModelKey;
	}

	const dailyTokenCap = Number(env.CELL_DAILY_TOKEN_CAP);
	if (!Number.isInteger(dailyTokenCap) || dailyTokenCap <= 0) {
		throw new Error("CELL_DAILY_TOKEN_CAP must be a whole number above zero");
	}

	// The meter is on whenever USAGE_URL is set. Then the key and a real rate are
	// required: a missing key or a zero rate would let the cell run unmetered.
	const usageUrl = (env.USAGE_URL?.trim() ?? "").replace(/\/+$/, "");
	let usage: CellConfig["usage"] = null;
	let centsPerMillionTokens = 0;
	if (usageUrl) {
		if (!isHttpUrl(usageUrl)) throw new Error("USAGE_URL must be an http(s) URL");
		const key = env.USAGE_KEY?.trim().toLowerCase() ?? "";
		if (!USAGE_KEY_SHAPE.test(key)) throw new Error("USAGE_KEY must be 64 hex characters");
		const rawRate = env.CELL_CENTS_PER_MTOK?.trim() ?? "";
		const rate = /^\d+$/.test(rawRate) ? Number(rawRate) : Number.NaN;
		if (!Number.isSafeInteger(rate) || rate <= 0) {
			throw new Error(
				"CELL_CENTS_PER_MTOK must be a whole number above zero when USAGE_URL is set",
			);
		}
		usage = { url: usageUrl, key };
		centsPerMillionTokens = rate;
	}

	return {
		mode: FOUNDER_MODE,
		tenant,
		plan,
		modelUrl,
		model: env.CELL_MODEL?.trim() ?? "",
		modelKey,
		dataDir: (env.CELL_DATA_DIR?.trim() || DEFAULT_CELL_DATA_DIR).replace(/\/+$/, "") || "/",
		dailyTokenCap,
		centsPerMillionTokens,
		usage,
	};
}

const LOOPBACK: ReadonlySet<string> = new Set(["localhost", "127.0.0.1", "[::1]"]);

function isHttpUrl(s: string): boolean {
	try {
		const u = new URL(s);
		return u.protocol === "http:" || u.protocol === "https:";
	} catch {
		return false;
	}
}

/**
 * Point the daemon at one tenant: its data on the volume, its model, its port,
 * a token on the gateway. Drops board, Telegram and mesh env, and removes the
 * usage key from the env so no tool an 8gent runs inherits it.
 */
export function applyCellEnv(cfg: CellConfig, env: Env = process.env): void {
	for (const k of DROPPED_ENV) delete env[k];
	delete env.USAGE_KEY;
	// The rented model's key, likewise: the pool holds it, no tool inherits it.
	delete env.CELL_MODEL_KEY;
	env.HOME = cfg.dataDir;
	env.EIGHT_DATA_DIR = `${cfg.dataDir === "/" ? "" : cfg.dataDir}/.8gent`;
	env.EIGHGENT_DEFAULT_TENANT = cfg.tenant;
	env.DEFAULT_RUNTIME = "lmstudio"; // the OpenAI-compatible client; the endpoint is CELL_MODEL_URL
	env.DEFAULT_MODEL = cfg.model;
	env.EIGHT_DAEMON_PORT = env.PORT?.trim() || DEFAULT_CELL_PORT;
	env.DAEMON_HOSTNAME = "0.0.0.0";
	// Listening beyond loopback needs a token: the one in <data>/.8gent/daemon.token.
	env.EIGHT_DAEMON_REQUIRE_TOKEN = "1";
	// 8SO B1: the ledger is only out of a shell's reach inside the run_command OS
	// sandbox, so a cell never runs a command without it, whatever the caller set.
	env.EIGHT_SEATBELT = "require";
}

/** What the boot probe reports: can run_command's OS sandbox be applied here. */
export type CellSandboxStatus =
	| { applied: true; mechanism: "seatbelt" | "bwrap" }
	| { applied: false; reason: string };

/**
 * The boot probe: run_command's own status check (bwrap on Linux, seatbelt on
 * macOS), read through the sandbox module's env snapshot. Imported here, after
 * applyCellEnv, so that snapshot holds EIGHT_SEATBELT=require; a snapshot that
 * does not (the module loaded too early) is a refusal too.
 */
export async function cellSandboxProbe(): Promise<CellSandboxStatus> {
	const sb = await import("../permissions/run-command-sandbox");
	sb.refreshSecurityEnvForTests(); // a no-op outside test mode
	if (sb.securityEnvSnapshot().values.EIGHT_SEATBELT !== "require")
		return { applied: false, reason: "EIGHT_SEATBELT=require did not reach run_command" };
	const status = sb.runCommandSandboxStatus();
	return status.applied
		? { applied: true, mechanism: status.mechanism }
		: { applied: false, reason: status.reason };
}

/**
 * The models the endpoint at CELL_MODEL_URL serves, from its own OpenAI-compatible
 * list, asked with the cell's model key when it has one. The URL is never put in
 * an error: a refusal names CELL_MODEL_URL, not its value.
 */
export async function listCellModels(modelUrl: string, key: string | null): Promise<string[]> {
	const base = modelUrl.replace(/\/+$/, "");
	const res = await fetch(`${/\/v1$/.test(base) ? base : `${base}/v1`}/models`, {
		headers: key ? { Authorization: `Bearer ${key}` } : {},
		signal: AbortSignal.timeout(10_000),
	});
	if (!res.ok) throw new Error(`it answered HTTP ${res.status}`);
	const body = (await res.json()) as { data?: { id?: unknown }[] };
	return (body.data ?? [])
		.map((m) => m.id)
		.filter((id): id is string => typeof id === "string" && id !== "");
}

/**
 * Read the cell env, apply it, then refuse to start unless run_command's OS
 * sandbox can be applied on this host. Throws one line naming what is missing.
 * On success logs one line naming the sandbox applied, so a deploy check is a log read.
 * With no CELL_MODEL the cell runs the one model its endpoint lists; none, several
 * or an unreadable list refuses to start rather than guess.
 */
export async function bootCell(
	env: Env,
	probe: () => Promise<CellSandboxStatus> = cellSandboxProbe,
	log: (line: string) => void = (l) => console.log(l),
	listModels: (modelUrl: string, key: string | null) => Promise<string[]> = listCellModels,
): Promise<CellConfig> {
	const cfg = readCellConfig(env);
	if (!cfg) throw new Error("CELL_MODE is unset");
	applyCellEnv(cfg, env);
	const status = await probe();
	if (!status.applied)
		throw new Error(`run_command OS sandbox cannot be applied: ${status.reason}`);
	if (!cfg.model) {
		let models: string[];
		try {
			models = await listModels(cfg.modelUrl, cfg.modelKey);
		} catch (err) {
			const why =
				err instanceof Error && err.message.startsWith("it answered") ? err.message : "no answer";
			throw new Error(
				`CELL_MODEL is unset and the model list at CELL_MODEL_URL could not be read (${why})`,
			);
		}
		if (models.length !== 1) {
			throw new Error(
				models.length === 0
					? "CELL_MODEL is unset and CELL_MODEL_URL lists no model"
					: `CELL_MODEL is unset and CELL_MODEL_URL serves ${models.length} models: set CELL_MODEL to one of them`,
			);
		}
		cfg.model = models[0];
		env.DEFAULT_MODEL = cfg.model;
	}
	log(`[cell] run_command OS sandbox applied: ${status.mechanism}`);
	return cfg;
}

/** GET /health in a founder cell: the tenant slug and mode, nothing private. */
export function cellHealth(cfg: CellConfig): { status: "ok"; mode: string; tenant: string } {
	return { status: "ok", mode: cfg.mode, tenant: cfg.tenant };
}

export type GateResult = { allowed: true } | { allowed: false; message: string };

/** What AgentPool asks before and tells after each model call in a cell. */
export interface CellGate {
	before(): Promise<GateResult>;
	after(tokens: number): Promise<void>;
}

export interface CellMeterOptions {
	tenant: string;
	dailyTokenCap: number;
	/** The day's count, on the volume, so a restart does not reset it. */
	ledgerPath: string;
	usage: { url: string; key: string } | null;
	centsPerMillionTokens?: number;
	source?: string;
	fetch?: typeof fetch;
	now?: () => number;
	log?: (line: string) => void;
	timeoutMs?: number;
}

type Ledger = { day: string; tokens: number };

/**
 * Where the daily cap ledger lives: <data dir>/keys/cell-usage.json (8SO B1).
 * keys/ is the dir the signing key already lives in, and every tool layer
 * refuses it for read and write: the file tools' path guard (path-guard.ts
 * PROTECTED_DIRS and the data-dir key dirs) and the run_command OS sandbox
 * (run-command-sandbox.ts PROTECTED_DATA_DIRS and READ_DENIED_DATA_DIRS). It
 * stays on the volume, so a restart does not reset the count.
 */
export function cellLedgerPath(dataDir: string): string {
	return join(dataDir, "keys", "cell-usage.json");
}

const LEDGER_DAY = /^\d{4}-\d{2}-\d{2}$/;

/** A ledger, or null for anything that is not exactly one. */
function parseLedger(raw: string): Ledger | null {
	let v: unknown;
	try {
		v = JSON.parse(raw);
	} catch {
		return null;
	}
	if (!v || typeof v !== "object" || Array.isArray(v)) return null;
	const { day, tokens } = v as { day?: unknown; tokens?: unknown };
	if (typeof day !== "string" || !LEDGER_DAY.test(day)) return null;
	if (typeof tokens !== "number" || !Number.isSafeInteger(tokens) || tokens < 0) return null;
	return { day, tokens };
}

/** The daily token cap and the usage meter, behind one gate. */
export class CellMeter implements CellGate {
	private readonly o: Required<Omit<CellMeterOptions, "usage">> & {
		usage: CellMeterOptions["usage"];
	};

	/**
	 * The highest count this process has seen or written, and its day. Set on the
	 * first recorded call of a day, so it also says "this process has made calls today".
	 */
	private seen: Ledger | null = null;

	constructor(opts: CellMeterOptions) {
		this.o = {
			tenant: opts.tenant,
			dailyTokenCap: opts.dailyTokenCap,
			ledgerPath: opts.ledgerPath,
			usage: opts.usage,
			centsPerMillionTokens: opts.centsPerMillionTokens ?? 0,
			source: opts.source ?? "cell",
			fetch: opts.fetch ?? globalThis.fetch,
			now: opts.now ?? Date.now,
			log: opts.log ?? ((l) => console.log(l)),
			timeoutMs: opts.timeoutMs ?? METER_TIMEOUT_MS,
		};
	}

	/** A meter call bounded by the timeout, even if the fetch ignores its abort signal. */
	private call(url: string, init: RequestInit): Promise<Response> {
		const ms = this.o.timeoutMs;
		let timer: ReturnType<typeof setTimeout> | undefined;
		const timeout = new Promise<never>((_, reject) => {
			timer = setTimeout(() => reject(new DOMException("meter timeout", "TimeoutError")), ms);
		});
		return Promise.race([
			this.o.fetch(url, { ...init, signal: AbortSignal.timeout(ms) }),
			timeout,
		]).finally(() => clearTimeout(timer));
	}

	async before(): Promise<GateResult> {
		const used = this.usedToday();
		if (used === null) {
			this.o.log("[cell] daily usage ledger missing or unreadable; treating the cap as reached");
			return { allowed: false, message: DAILY_CAP_MESSAGE };
		}
		if (used >= this.o.dailyTokenCap) {
			return { allowed: false, message: DAILY_CAP_MESSAGE };
		}
		const usage = this.o.usage;
		if (!usage) return { allowed: true };
		let res: Response;
		try {
			res = await this.call(
				`${usage.url}/usage/allowed?tenant=${encodeURIComponent(this.o.tenant)}`,
				{ method: "GET", headers: { "x-usage-key": usage.key } },
			);
		} catch (err) {
			this.o.log(`[cell] usage meter unreachable (${errName(err)}); local daily cap only`);
			return { allowed: true };
		}
		let body: unknown = null;
		try {
			body = await res.json();
		} catch {}
		if (res.ok && (body as { allowed?: unknown } | null)?.allowed === true)
			return { allowed: true };
		this.o.log(`[cell] usage meter says stop (status ${res.status})`);
		return { allowed: false, message: METER_STOP_MESSAGE };
	}

	async after(tokens: number): Promise<void> {
		const n = Number.isFinite(tokens) && tokens > 0 ? Math.ceil(tokens) : 0;
		const day = this.today();
		const used = this.usedToday();
		const seenToday = this.seen?.day === day ? this.seen.tokens : 0;
		// The in-memory mark always grows, whatever the file says.
		this.seen = { day, tokens: Math.max(used ?? 0, seenToday) + n };
		if (used === null) {
			// A missing or bad ledger is not rebuilt from here: it stays refused until a valid one exists.
			this.o.log("[cell] daily usage ledger missing or unreadable; not rewritten");
		} else {
			try {
				this.writeLedger(this.seen);
			} catch (err) {
				this.o.log(`[cell] could not write the daily usage ledger (${errName(err)})`);
			}
		}
		const usage = this.o.usage;
		if (!usage) return;
		const costCents = Math.min(
			MAX_CALL_CENTS,
			Math.round(((n * this.o.centsPerMillionTokens) / 1_000_000) * 10_000) / 10_000,
		);
		try {
			const res = await this.call(`${usage.url}/usage/record`, {
				method: "POST",
				headers: { "content-type": "application/json", "x-usage-key": usage.key },
				// PR 1307 names the slug tenantSlug; its HTTP route reads tenant. Both are sent.
				body: JSON.stringify({
					tenantSlug: this.o.tenant,
					tenant: this.o.tenant,
					costCents,
					source: this.o.source,
				}),
			});
			if (!res.ok) this.o.log(`[cell] usage record refused (status ${res.status})`);
		} catch (err) {
			this.o.log(`[cell] usage meter unreachable on record (${errName(err)})`);
		}
	}

	private today(): string {
		return new Date(this.o.now()).toISOString().slice(0, 10);
	}

	/**
	 * Today's count, or null when the cap must be treated as reached (fail closed):
	 * - no ledger: 0 only if this process has recorded no call today, else null;
	 * - unreadable or garbled ledger: null;
	 * - a ledger for an earlier day: 0 only if this process has recorded no call
	 *   today, else null; a ledger for a later day: null;
	 * - today's ledger: the higher of it and this process's own mark.
	 */
	private usedToday(): number | null {
		const day = this.today();
		const seen = this.seen?.day === day ? this.seen.tokens : null;
		let raw: string;
		try {
			raw = readFileSync(this.o.ledgerPath, "utf8");
		} catch (err) {
			const absent = (err as { code?: unknown } | null)?.code === "ENOENT";
			return absent && seen === null ? 0 : null;
		}
		const l = parseLedger(raw);
		if (!l) return null;
		if (l.day === day) return Math.max(l.tokens, seen ?? 0);
		return l.day < day && seen === null ? 0 : null;
	}

	private writeLedger(l: Ledger): void {
		mkdirSync(dirname(this.o.ledgerPath), { recursive: true, mode: 0o700 });
		const tmp = `${this.o.ledgerPath}.tmp`;
		writeFileSync(tmp, JSON.stringify(l), { mode: 0o600 });
		renameSync(tmp, this.o.ledgerPath);
	}
}

/** An error's class name only: a message can carry a URL or a header. */
function errName(err: unknown): string {
	return err instanceof Error ? err.name : "error";
}
