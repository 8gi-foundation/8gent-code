/**
 * 8gi-ops#95: founder cell mode. One tenant's always-on 8gent team, its daily
 * token cap, the usage meter (allow / stop / unreachable), the health reply,
 * and the guards that keep the cell to its one tenant.
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { removeDir } from "../../tests/temp-dirs";
import {
	CellMeter,
	DAILY_CAP_MESSAGE,
	METER_STOP_MESSAGE,
	applyCellEnv,
	bootCell,
	cellHealth,
	cellSandboxProbe,
	readCellConfig,
} from "./cell-mode";

/** Invented: the same sixteen signs four times. */
const KEY = "0123456789abcdef".repeat(4);
/** A stand-in for the founders-only rented model key. Never a real key. */
const MODEL_KEY = "rented-model-key-for-tests-0123456789";

function founderEnv(
	extra: Record<string, string | undefined> = {},
): Record<string, string | undefined> {
	return {
		CELL_MODE: "founder",
		CELL_TENANT: "acme",
		CELL_PLAN: "founder",
		CELL_MODEL_URL: "http://model.internal:8000",
		CELL_DAILY_TOKEN_CAP: "1000",
		...extra,
	};
}

let dir: string;
const savedData = process.env.EIGHT_DATA_DIR;
let AgentPool: typeof import("./agent-pool").AgentPool;

beforeAll(async () => {
	dir = mkdtempSync(join(tmpdir(), "cell95-"));
	process.env.EIGHT_DATA_DIR = dir;
	({ AgentPool } = await import("./agent-pool"));
});

afterAll(() => {
	if (savedData === undefined) delete process.env.EIGHT_DATA_DIR;
	else process.env.EIGHT_DATA_DIR = savedData;
	removeDir(dir);
});

describe("readCellConfig", () => {
	test("no CELL_MODE is the board vessel: no cell config", () => {
		expect(readCellConfig({})).toBeNull();
		expect(readCellConfig({ BOARD_MEMBER_CODE: "8EO", VESSEL_MODE: "daemon" })).toBeNull();
	});

	test("an unknown CELL_MODE refuses to start", () => {
		expect(() => readCellConfig({ CELL_MODE: "board" })).toThrow(/CELL_MODE/);
	});

	test("founder mode reads tenant, plan, model endpoint, model and cap", () => {
		const cfg = readCellConfig(founderEnv({ CELL_MODEL: "my-model" }));
		expect(cfg).not.toBeNull();
		expect(cfg?.tenant).toBe("acme");
		expect(cfg?.plan).toBe("founder");
		expect(cfg?.modelUrl).toBe("http://model.internal:8000");
		expect(cfg?.model).toBe("my-model");
		expect(cfg?.dailyTokenCap).toBe(1000);
		expect(cfg?.dataDir).toBe("/data");
		expect(cfg?.usage).toBeNull();
	});

	test("with no CELL_MODEL the config names no model: bootCell reads it from the endpoint", () => {
		expect(readCellConfig(founderEnv())?.model).toBe("");
	});

	test("a bad slug, a missing endpoint or a missing cap refuses to start", () => {
		expect(() => readCellConfig(founderEnv({ CELL_TENANT: "../other" }))).toThrow(/CELL_TENANT/);
		expect(() => readCellConfig(founderEnv({ CELL_TENANT: undefined }))).toThrow(/CELL_TENANT/);
		expect(() => readCellConfig(founderEnv({ CELL_MODEL_URL: undefined }))).toThrow(
			/CELL_MODEL_URL/,
		);
		expect(() => readCellConfig(founderEnv({ CELL_MODEL_URL: "not a url" }))).toThrow(
			/CELL_MODEL_URL/,
		);
		expect(() => readCellConfig(founderEnv({ CELL_DAILY_TOKEN_CAP: undefined }))).toThrow(
			/CELL_DAILY_TOKEN_CAP/,
		);
		expect(() => readCellConfig(founderEnv({ CELL_DAILY_TOKEN_CAP: "0" }))).toThrow(
			/CELL_DAILY_TOKEN_CAP/,
		);
	});

	test("the meter is on with USAGE_URL; it needs the cell's key and a rate", () => {
		expect(readCellConfig(founderEnv({ USAGE_KEY: KEY }))?.usage).toBeNull();
		const cfg = readCellConfig(
			founderEnv({
				USAGE_URL: "https://meter.example/",
				USAGE_KEY: KEY,
				CELL_CENTS_PER_MTOK: "50",
			}),
		);
		expect(cfg?.usage?.url).toBe("https://meter.example");
		expect(cfg?.usage?.key).toBe(KEY);
		expect(cfg?.centsPerMillionTokens).toBe(50);
		const on = { USAGE_URL: "https://meter.example", CELL_CENTS_PER_MTOK: "50" };
		for (const bad of [undefined, "", "abc", KEY.slice(1), `${KEY}0`, `${KEY.slice(1)}g`]) {
			expect(() => readCellConfig(founderEnv({ ...on, USAGE_KEY: bad }))).toThrow(/USAGE_KEY/);
		}
	});

	test("the root USAGE_SECRET in the env refuses to start, without its value", () => {
		const root = "root-usage-secret-must-never-be-echoed-0123456789";
		for (const extra of [
			{ USAGE_SECRET: root },
			{
				USAGE_SECRET: root,
				USAGE_URL: "https://meter.example",
				USAGE_KEY: KEY,
				CELL_CENTS_PER_MTOK: "50",
			},
			{ USAGE_SECRET: "" },
		]) {
			let msg = "";
			try {
				readCellConfig(founderEnv(extra));
			} catch (err) {
				msg = String(err);
			}
			expect(msg).toContain("root usage secret present");
			expect(msg).not.toContain(root);
		}
	});

	test("meter on with no, zero or a non-whole rate refuses to start (never 0)", () => {
		const on = { USAGE_URL: "https://meter.example", USAGE_KEY: KEY };
		for (const rate of [undefined, "", "0", "00", "-5", "1.5", "abc", "1e3", " "]) {
			expect(() => readCellConfig(founderEnv({ ...on, CELL_CENTS_PER_MTOK: rate }))).toThrow(
				/CELL_CENTS_PER_MTOK/,
			);
		}
	});

	test("an error never carries the secret", () => {
		try {
			readCellConfig(founderEnv({ CELL_TENANT: "BAD SLUG", USAGE_KEY: KEY, USAGE_URL: "x" }));
		} catch (err) {
			expect(String(err)).not.toContain(KEY);
		}
	});

	test("our own model takes no key; a rented one's key is read, https only off loopback", () => {
		expect(readCellConfig(founderEnv())?.modelKey).toBeNull();
		const rented = founderEnv({ CELL_MODEL_URL: "https://api.minimax.io", CELL_MODEL_KEY: MODEL_KEY });
		expect(readCellConfig(rented)?.modelKey).toBe(MODEL_KEY);
		const local = founderEnv({ CELL_MODEL_URL: "http://127.0.0.1:9", CELL_MODEL_KEY: MODEL_KEY });
		expect(readCellConfig(local)?.modelKey).toBe(MODEL_KEY);
	});

	test("a key over plain http off this host, or not key-shaped, refuses to start without its value", () => {
		const cases: Array<[string, string, RegExp]> = [
			["http://model.internal:8000", MODEL_KEY, /https/],
			["http://api.minimax.io", MODEL_KEY, /https/],
			["https://api.minimax.io", "too-short", /shape/],
			["https://api.minimax.io", `${MODEL_KEY} with spaces`, /shape/],
		];
		for (const [url, key, why] of cases) {
			let err = "";
			try {
				readCellConfig(founderEnv({ CELL_MODEL_URL: url, CELL_MODEL_KEY: key }));
			} catch (e) {
				err = String(e);
			}
			expect(err).toMatch(/CELL_MODEL_KEY/);
			expect(err).toMatch(why);
			expect(err).not.toContain(MODEL_KEY);
		}
	});
});

describe("applyCellEnv", () => {
	test("memory on the volume, one tenant, the cell's model, no Telegram, no mesh, no board", () => {
		const env = founderEnv({
			CELL_MODEL: "cell-model",
			CELL_DATA_DIR: "/data",
			USAGE_URL: "https://meter.example",
			USAGE_KEY: KEY,
			CELL_CENTS_PER_MTOK: "50",
			TELEGRAM_BOT_TOKEN: "tg-token",
			TELEGRAM_AUTHORIZED_CHAT_IDS: "1",
			EIGHT_TELEGRAM_LOCAL: "1",
			GROVE_ENABLED: "1",
			BOARD_MEMBER_CODE: "8EO",
			EIGHT_DAEMON_LOCAL: "1",
			EIGHGENT_DEFAULT_TENANT: "other",
		});
		const cfg = readCellConfig(env);
		if (!cfg) throw new Error("expected a cell config");
		applyCellEnv(cfg, env);
		expect(env.EIGHT_DATA_DIR).toBe("/data/.8gent");
		expect(env.HOME).toBe("/data");
		expect(env.EIGHGENT_DEFAULT_TENANT).toBe("acme");
		expect(env.DEFAULT_RUNTIME).toBe("lmstudio");
		expect(env.DEFAULT_MODEL).toBe("cell-model");
		expect(env.EIGHT_DAEMON_PORT).toBe("8080");
		expect(env.DAEMON_HOSTNAME).toBe("0.0.0.0");
		expect(env.EIGHT_DAEMON_REQUIRE_TOKEN).toBe("1");
		for (const k of [
			"TELEGRAM_BOT_TOKEN",
			"TELEGRAM_AUTHORIZED_CHAT_IDS",
			"EIGHT_TELEGRAM_LOCAL",
			"GROVE_ENABLED",
			"BOARD_MEMBER_CODE",
			"EIGHT_DAEMON_LOCAL",
		]) {
			expect(env[k]).toBeUndefined();
		}
		// The key is held by the meter only: tools the 8gents run never inherit it.
		expect(env.USAGE_KEY).toBeUndefined();
		expect(cfg.usage?.key).toBe(KEY);
	});

	test("the rented model's key leaves the env; only the config holds it", () => {
		const env = founderEnv({ CELL_MODEL_URL: "https://api.minimax.io", CELL_MODEL_KEY: MODEL_KEY });
		const cfg = readCellConfig(env);
		if (!cfg) throw new Error("expected a cell config");
		applyCellEnv(cfg, env);
		expect(env.CELL_MODEL_KEY).toBeUndefined();
		expect(Object.values(env)).not.toContain(MODEL_KEY);
		expect(cfg.modelKey).toBe(MODEL_KEY);
	});

	test("PORT, when the host sets one, is the daemon port", () => {
		const env = founderEnv({ PORT: "3000" });
		const cfg = readCellConfig(env);
		if (!cfg) throw new Error("expected a cell config");
		applyCellEnv(cfg, env);
		expect(env.EIGHT_DAEMON_PORT).toBe("3000");
	});

	// 8SO B1 hold: without the run_command OS sandbox a shell can delete the ledger.
	for (const weaker of [undefined, "", "0", "off", "false", "no"]) {
		test(`EIGHT_SEATBELT=${JSON.stringify(weaker)} is forced to require`, () => {
			const env = founderEnv({ EIGHT_SEATBELT: weaker });
			const cfg = readCellConfig(env);
			if (!cfg) throw new Error("expected a cell config");
			applyCellEnv(cfg, env);
			expect(env.EIGHT_SEATBELT).toBe("require");
		});
	}
});

describe("bootCell: no run_command OS sandbox, no cell (8SO B1)", () => {
	test("refuses to start when the sandbox probe fails, naming what is missing", async () => {
		const env = founderEnv({ EIGHT_SEATBELT: "0" });
		let seen: string | undefined;
		const probe = async () => {
			seen = env.EIGHT_SEATBELT;
			return { applied: false as const, reason: "bwrap not installed" };
		};
		await expect(bootCell(env, probe)).rejects.toThrow(
			"run_command OS sandbox cannot be applied: bwrap not installed",
		);
		// The probe ran with the cell's env already applied: require, not the caller's 0.
		expect(seen).toBe("require");
	});

	test("starts when the sandbox applies", async () => {
		const env = founderEnv({ EIGHT_SEATBELT: "0", CELL_MODEL: "named-model" });
		const lines: string[] = [];
		let listed = false;
		const cfg = await bootCell(
			env,
			async () => ({ applied: true as const, mechanism: "bwrap" as const }),
			(l) => lines.push(l),
			async () => {
				listed = true;
				return [];
			},
		);
		expect(cfg.tenant).toBe("acme");
		expect(cfg.model).toBe("named-model");
		// A named model is used as given: the endpoint's list is not read.
		expect(listed).toBe(false);
		expect(lines).toEqual(["[cell] run_command OS sandbox applied: bwrap"]);
		expect(env.EIGHT_SEATBELT).toBe("require");
	});

	describe("no CELL_MODEL: the one model the endpoint lists", () => {
		const applies = async () => ({ applied: true as const, mechanism: "bwrap" as const });
		const quiet = () => {};

		test("one model listed: the cell runs it, and the daemon is told", async () => {
			const env = founderEnv({ CELL_MODEL_KEY: MODEL_KEY, CELL_MODEL_URL: "https://m.example/v1" });
			const asked: [string, string | null][] = [];
			const cfg = await bootCell(env, applies, quiet, async (url, key) => {
				asked.push([url, key]);
				return ["served-model"];
			});
			expect(cfg.model).toBe("served-model");
			expect(env.DEFAULT_MODEL).toBe("served-model");
			// Asked at the cell's own endpoint with the cell's own key.
			expect(asked).toEqual([["https://m.example/v1", MODEL_KEY]]);
		});

		test("several listed: refuses to start rather than pick one", async () => {
			await expect(bootCell(founderEnv(), applies, quiet, async () => ["a", "b"])).rejects.toThrow(
				"CELL_MODEL is unset and CELL_MODEL_URL serves 2 models",
			);
		});

		test("none listed: refuses to start", async () => {
			await expect(bootCell(founderEnv(), applies, quiet, async () => [])).rejects.toThrow(
				"CELL_MODEL_URL lists no model",
			);
		});

		test("an unreadable list refuses to start and never names the endpoint", async () => {
			const env = founderEnv({ CELL_MODEL_URL: "https://secret-host.example" });
			const err = await bootCell(env, applies, quiet, async () => {
				throw new Error("connect failed to https://secret-host.example");
			}).catch((e: Error) => e);
			expect(String(err)).toContain("the model list at CELL_MODEL_URL could not be read");
			expect(String(err)).not.toContain("secret-host");
		});

		test("listCellModels reads the endpoint's own OpenAI-compatible list with its key", async () => {
			const { listCellModels } = await import("./cell-mode");
			const seen: { path: string; auth: string | null }[] = [];
			const server = Bun.serve({
				port: 0,
				hostname: "127.0.0.1",
				fetch(req) {
					seen.push({ path: new URL(req.url).pathname, auth: req.headers.get("authorization") });
					return Response.json({ data: [{ id: "only-model" }] });
				},
			});
			try {
				expect(await listCellModels(`http://127.0.0.1:${server.port}`, MODEL_KEY)).toEqual([
					"only-model",
				]);
				expect(await listCellModels(`http://127.0.0.1:${server.port}/v1/`, null)).toEqual([
					"only-model",
				]);
			} finally {
				server.stop(true);
			}
			expect(seen).toEqual([
				{ path: "/v1/models", auth: `Bearer ${MODEL_KEY}` },
				{ path: "/v1/models", auth: null },
			]);
		});
	});

	test("bad env refuses before the probe runs", async () => {
		let probed = false;
		await expect(
			bootCell(founderEnv({ CELL_TENANT: "Bad Slug" }), async () => {
				probed = true;
				return { applied: true as const, mechanism: "bwrap" as const };
			}),
		).rejects.toThrow("CELL_TENANT");
		expect(probed).toBe(false);
	});

	test("the real probe sees require through run_command's own snapshot, whatever the caller set", async () => {
		const saved = { ...process.env };
		try {
			Object.assign(process.env, founderEnv({ CELL_DATA_DIR: dir, EIGHT_SEATBELT: "0" }));
			const cfg = readCellConfig(process.env);
			if (!cfg) throw new Error("expected a cell config");
			applyCellEnv(cfg, process.env);
			const status = await cellSandboxProbe();
			const sb = await import("../permissions/run-command-sandbox");
			expect(sb.securityEnvSnapshot().values.EIGHT_SEATBELT).toBe("require");
			// The same answer run_command itself gets on this host.
			expect(status.applied).toBe(sb.runCommandSandboxStatus().applied);
		} finally {
			for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
			Object.assign(process.env, saved);
			(await import("../permissions/run-command-sandbox")).refreshSecurityEnvForTests();
		}
	});
});

describe("cellHealth", () => {
	test("status, mode and tenant slug, nothing else", () => {
		const cfg = readCellConfig(
			founderEnv({
				USAGE_URL: "https://meter.example",
				USAGE_KEY: KEY,
				CELL_CENTS_PER_MTOK: "50",
				CELL_PLAN: "startup",
			}),
		);
		if (!cfg) throw new Error("expected a cell config");
		const body = cellHealth(cfg);
		expect(body).toEqual({ status: "ok", mode: "founder", tenant: "acme" });
		const text = JSON.stringify(body);
		for (const priv of [KEY, "meter.example", "model.internal", "1000", "startup"]) {
			expect(text).not.toContain(priv);
		}
	});
});

type Call = { url: string; method: string; headers: Headers; body: string | null };

function fakeFetch(answer: (call: Call) => Response | Promise<Response>) {
	const calls: Call[] = [];
	const fn = (async (input: string | URL | Request, init?: RequestInit) => {
		const call: Call = {
			url: String(input),
			method: init?.method ?? "GET",
			headers: new Headers(init?.headers),
			body: typeof init?.body === "string" ? init.body : null,
		};
		calls.push(call);
		return answer(call);
	}) as unknown as typeof fetch;
	return { fn, calls };
}

function meter(opts: {
	cap?: number;
	usage?: boolean;
	fetch?: typeof fetch;
	now?: () => number;
	log?: (line: string) => void;
	centsPerMillionTokens?: number;
}) {
	const ledgerDir = mkdtempSync(join(dir, "ledger-"));
	return new CellMeter({
		tenant: "acme",
		dailyTokenCap: opts.cap ?? 1000,
		ledgerPath: join(ledgerDir, "cell-usage.json"),
		usage: opts.usage === false ? null : { url: "https://meter.example", key: KEY },
		fetch: opts.fetch,
		now: opts.now,
		log: opts.log ?? (() => {}),
		centsPerMillionTokens: opts.centsPerMillionTokens ?? 0,
	});
}

describe("daily token cap", () => {
	test("allows under the cap and refuses past it, with no figures", async () => {
		const m = meter({ cap: 100, usage: false });
		expect((await m.before()).allowed).toBe(true);
		await m.after(60);
		expect((await m.before()).allowed).toBe(true);
		await m.after(60);
		const refused = await m.before();
		expect(refused.allowed).toBe(false);
		if (refused.allowed) throw new Error("expected a refusal");
		expect(refused.message).toBe(DAILY_CAP_MESSAGE);
		expect(refused.message.replaceAll("8gent", "")).not.toMatch(/\d/);
		expect(refused.message.toLowerCase()).not.toContain("agent");
	});

	test("the count starts again on a new UTC day", async () => {
		let t = Date.UTC(2026, 11, 17, 23, 0);
		const m = meter({ cap: 100, usage: false, now: () => t });
		await m.after(150);
		expect((await m.before()).allowed).toBe(false);
		t = Date.UTC(2026, 11, 18, 0, 5);
		expect((await m.before()).allowed).toBe(true);
	});

	test("the count survives a restart (it lives on the volume)", async () => {
		const ledgerDir = mkdtempSync(join(dir, "ledger-"));
		const ledgerPath = join(ledgerDir, "cell-usage.json");
		const opts = { tenant: "acme", dailyTokenCap: 100, ledgerPath, usage: null, log: () => {} };
		await new CellMeter(opts).after(150);
		expect((await new CellMeter(opts).before()).allowed).toBe(false);
		expect(JSON.parse(readFileSync(ledgerPath, "utf8")).tokens).toBe(150);
	});

	test("the meter allowing never lifts the local cap", async () => {
		const f = fakeFetch(() => Response.json({ allowed: true }));
		const m = meter({ cap: 10, fetch: f.fn });
		await m.after(20);
		expect((await m.before()).allowed).toBe(false);
	});
});

describe("usage meter", () => {
	test("allow: GET /usage/allowed with the tenant and secret header, then the call runs", async () => {
		const f = fakeFetch(() => Response.json({ allowed: true }));
		const m = meter({ fetch: f.fn });
		expect(await m.before()).toEqual({ allowed: true });
		expect(f.calls).toHaveLength(1);
		expect(f.calls[0].method).toBe("GET");
		expect(f.calls[0].url).toBe("https://meter.example/usage/allowed?tenant=acme");
		expect(f.calls[0].headers.get("x-usage-key")).toBe(KEY);
	});

	test("stop: the meter saying no refuses the call (fail closed)", async () => {
		const f = fakeFetch(() =>
			Response.json({ allowed: false, message: "You have used this month's included usage." }),
		);
		const r = await meter({ fetch: f.fn }).before();
		expect(r.allowed).toBe(false);
		if (r.allowed) throw new Error("expected a refusal");
		expect(r.message).toBe(METER_STOP_MESSAGE);
		expect(r.message).not.toMatch(/\d/);
	});

	test("stop: any answer that is not allowed:true is a stop (401, 500, junk)", async () => {
		for (const res of [
			() => new Response(null, { status: 401 }),
			() => new Response(null, { status: 500 }),
			() => new Response("not json", { status: 200 }),
			() => Response.json({ allowed: "yes" }),
		]) {
			const r = await meter({ fetch: fakeFetch(res).fn }).before();
			expect(r.allowed).toBe(false);
		}
	});

	test("unreachable: falls back to the local daily cap only", async () => {
		const lines: string[] = [];
		const f = fakeFetch(() => {
			throw new TypeError("fetch failed: connection refused");
		});
		const m = meter({ cap: 100, fetch: f.fn, log: (l) => lines.push(l) });
		expect((await m.before()).allowed).toBe(true);
		expect(lines.some((l) => l.includes("unreachable"))).toBe(true);
		await m.after(150);
		const r = await m.before();
		expect(r.allowed).toBe(false);
		if (r.allowed) throw new Error("expected a refusal");
		expect(r.message).toBe(DAILY_CAP_MESSAGE);
	});

	test("unreachable: a hung meter times out and falls back", async () => {
		const f = fakeFetch(
			(c) =>
				new Promise<Response>(() => {
					void c;
				}),
		);
		const m = new CellMeter({
			tenant: "acme",
			dailyTokenCap: 100,
			ledgerPath: join(mkdtempSync(join(dir, "ledger-")), "u.json"),
			usage: { url: "https://meter.example", key: KEY },
			fetch: f.fn,
			timeoutMs: 50,
			log: () => {},
		});
		expect((await m.before()).allowed).toBe(true);
	});

	test("record: POST /usage/record with the PR 1307 body after each call", async () => {
		const f = fakeFetch(() => Response.json({ allowed: true }));
		const m = meter({ fetch: f.fn, centsPerMillionTokens: 50 });
		await m.after(200_000);
		expect(f.calls).toHaveLength(1);
		const c = f.calls[0];
		expect(c.method).toBe("POST");
		expect(c.url).toBe("https://meter.example/usage/record");
		expect(c.headers.get("x-usage-key")).toBe(KEY);
		expect(c.headers.get("content-type")).toBe("application/json");
		const body = JSON.parse(c.body ?? "{}");
		expect(body.tenantSlug).toBe("acme");
		expect(body.tenant).toBe("acme");
		expect(body.costCents).toBe(10);
		expect(body.source).toBe("cell");
	});

	test("record: an unreachable meter never fails the turn", async () => {
		const f = fakeFetch(() => {
			throw new TypeError("fetch failed");
		});
		await meter({ fetch: f.fn }).after(10);
	});

	test("the secret never reaches a log line or the console, on any path", async () => {
		const lines: string[] = [];
		const consoleLines: string[] = [];
		const orig = { log: console.log, warn: console.warn, error: console.error };
		const capture = (...a: unknown[]) => consoleLines.push(a.map(String).join(" "));
		console.log = capture;
		console.warn = capture;
		console.error = capture;
		try {
			const answers: Array<() => Response | Promise<Response>> = [
				() => Response.json({ allowed: true }),
				() => Response.json({ allowed: false, message: KEY }),
				() => new Response(KEY, { status: 401 }),
				() => {
					throw new Error(`refused ${KEY}`);
				},
			];
			for (const a of answers) {
				const m = meter({ cap: 5, fetch: fakeFetch(a).fn, log: (l) => lines.push(l) });
				await m.before();
				await m.after(10);
				const r = await m.before();
				if (!r.allowed) expect(r.message).not.toContain(KEY);
			}
		} finally {
			console.log = orig.log;
			console.warn = orig.warn;
			console.error = orig.error;
		}
		expect(lines.length).toBeGreaterThan(0);
		for (const l of [...lines, ...consoleLines]) expect(l).not.toContain(KEY);
	});
});

class FakeAgent {
	calls = 0;
	chat = async (_t: string) => {
		this.calls++;
		return "done";
	};
	getModel() {
		return "fake";
	}
	getRuntime() {
		return "lmstudio";
	}
	getWorkingDirectory() {
		return dir;
	}
}

function stubAgent(pool: InstanceType<typeof AgentPool>, id: string): FakeAgent {
	const agent = new FakeAgent();
	// biome-ignore lint/suspicious/noExplicitAny: swaps the session's Agent for a stub
	(pool as any).sessions.get(id).agent = agent;
	return agent;
}

describe("AgentPool in founder cell mode", () => {
	const gate = (allowed: boolean) => {
		const used: number[] = [];
		return {
			used,
			before: async () =>
				allowed
					? ({ allowed: true } as const)
					: ({ allowed: false, message: DAILY_CAP_MESSAGE } as const),
			after: async (n: number) => {
				used.push(n);
			},
		};
	};

	test("every session is the cell's tenant", () => {
		const pool = new AgentPool(
			{ runtime: "lmstudio", model: "fake", workingDirectory: dir },
			{ cell: { tenant: "acme", gate: gate(true) } },
		);
		pool.createSession("s1", "api");
		// biome-ignore lint/suspicious/noExplicitAny: reads the private session entry
		expect((pool as any).sessions.get("s1").tenantId).toBe("acme");
		pool.destroySession("s1");
		pool.shutdown();
	});

	test("another tenant's session is refused", () => {
		const pool = new AgentPool(
			{ runtime: "lmstudio", model: "fake", workingDirectory: dir },
			{ cell: { tenant: "acme", gate: gate(true) } },
		);
		expect(() => pool.createSession("s2", "api", { tenantId: "other" })).toThrow(/tenant/);
		expect(pool.hasSession("s2")).toBe(false);
		pool.shutdown();
	});

	test("no board officers and no Telegram: table, day8 and telegram sessions are refused", () => {
		const pool = new AgentPool(
			{ runtime: "lmstudio", model: "fake", workingDirectory: dir },
			{ cell: { tenant: "acme", gate: gate(true) } },
		);
		for (const ch of ["table", "day8", "telegram"]) {
			expect(() => pool.createSession(`x-${ch}`, ch)).toThrow();
			expect(pool.hasSession(`x-${ch}`)).toBe(false);
		}
		pool.shutdown();
	});

	test("the cell's model endpoint reaches the session", () => {
		const pool = new AgentPool(
			{
				runtime: "lmstudio",
				model: "fake",
				workingDirectory: dir,
				baseUrl: "http://model.internal:8000",
			},
			{ cell: { tenant: "acme", gate: gate(true) } },
		);
		pool.createSession("s3", "api");
		// biome-ignore lint/suspicious/noExplicitAny: reads the session's agent config
		expect((pool as any).sessions.get("s3").agent.config.baseUrl).toBe(
			"http://model.internal:8000",
		);
		pool.destroySession("s3");
		pool.shutdown();
	});

	test("past the cap the model is never called and the founder gets the safe message", async () => {
		const pool = new AgentPool(
			{ runtime: "lmstudio", model: "fake", workingDirectory: dir },
			{ cell: { tenant: "acme", gate: gate(false) } },
		);
		pool.createSession("s4", "api");
		const agent = stubAgent(pool, "s4");
		const reply = await pool.chat("s4", "hello");
		expect(reply).toBe(DAILY_CAP_MESSAGE);
		expect(agent.calls).toBe(0);
		// The session is free again for the next message.
		// biome-ignore lint/suspicious/noExplicitAny: reads the private busy flag
		expect((pool as any).sessions.get("s4").busy).toBe(false);
		pool.destroySession("s4");
		pool.shutdown();
	});

	test("an allowed call runs and its tokens are recorded", async () => {
		const g = gate(true);
		const pool = new AgentPool(
			{ runtime: "lmstudio", model: "fake", workingDirectory: dir },
			{ cell: { tenant: "acme", gate: g } },
		);
		pool.createSession("s5", "api");
		const agent = stubAgent(pool, "s5");
		expect(await pool.chat("s5", "hello there")).toBe("done");
		expect(agent.calls).toBe(1);
		expect(g.used).toHaveLength(1);
		expect(g.used[0]).toBeGreaterThan(0);
		pool.destroySession("s5");
		pool.shutdown();
	});

	test("without cell mode nothing changes: other tenants and channels as before", () => {
		const pool = new AgentPool({ runtime: "lmstudio", model: "fake", workingDirectory: dir });
		pool.createSession("b1", "api", { tenantId: "other" });
		// biome-ignore lint/suspicious/noExplicitAny: reads the private session entry
		expect((pool as any).sessions.get("b1").tenantId).toBe("other");
		pool.createSession("b2", "telegram");
		expect(pool.hasSession("b2")).toBe(true);
		pool.destroySession("b1");
		pool.destroySession("b2");
		pool.shutdown();
	});
});
