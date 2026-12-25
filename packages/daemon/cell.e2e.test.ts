/**
 * 8gi-ops#95: the real founder cell, booted as the image boots it. A stand-in
 * usage meter and model endpoint run in this process. Proves the cell starts
 * as one tenant, answers /health with nothing private, keeps its memory under
 * CELL_DATA_DIR, ignores Telegram and board env, and never prints the secret.
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { removeDir } from "../../tests/temp-dirs";

const ROOT = resolve(import.meta.dir, "../..");
/** Invented: the same sixteen signs four times. */
const KEY = "0123456789abcdef".repeat(4);
const TG = "123456:telegram-token-should-never-be-used";
/** A stand-in for the rented model service's key (CELL_MODEL_KEY). */
const MODEL_KEY = "rented-model-key-for-e2e-0123456789";

let dataDir: string;
let stub: ReturnType<typeof Bun.serve>;
let cell: ReturnType<typeof Bun.spawn>;
let port: number;
let output = "";
const meterCalls: Array<{ path: string; key: string | null }> = [];
let modelCalls = 0;
let modelAuth: string | null = null;

async function freePort(): Promise<number> {
	const s = Bun.serve({ port: 0, fetch: () => new Response() });
	const p = s.port as number;
	s.stop(true);
	return p;
}

async function drain(stream: ReadableStream<Uint8Array> | null | undefined) {
	if (!stream) return;
	const dec = new TextDecoder();
	const reader = stream.getReader();
	for (;;) {
		const { done, value } = await reader.read();
		if (done) return;
		output += dec.decode(value);
	}
}

beforeAll(async () => {
	dataDir = mkdtempSync(join(tmpdir(), "cell-e2e-"));
	stub = Bun.serve({
		port: 0,
		fetch(req) {
			const url = new URL(req.url);
			if (url.pathname.startsWith("/usage/")) {
				meterCalls.push({
					path: url.pathname + url.search,
					key: req.headers.get("x-usage-key"),
				});
				return Response.json({ allowed: true });
			}
			if (url.pathname === "/v1/chat/completions") {
				modelCalls++;
				modelAuth = req.headers.get("authorization");
				return Response.json({
					id: "c",
					object: "chat.completion",
					created: 0,
					model: "cell-model",
					choices: [
						{
							index: 0,
							message: { role: "assistant", content: "Hello from the cell." },
							finish_reason: "stop",
						},
					],
					usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
				});
			}
			return Response.json({ data: [{ id: "cell-model" }] });
		},
	});
	port = await freePort();
	cell = Bun.spawn(["bun", "run", "packages/daemon/cell.ts"], {
		cwd: ROOT,
		env: {
			PATH: process.env.PATH ?? "",
			CELL_MODE: "founder",
			CELL_TENANT: "acme",
			CELL_PLAN: "founder",
			CELL_MODEL_URL: `http://127.0.0.1:${stub.port}`,
			CELL_MODEL: "cell-model",
			CELL_MODEL_KEY: MODEL_KEY,
			CELL_DAILY_TOKEN_CAP: "5000",
			CELL_DATA_DIR: dataDir,
			PORT: String(port),
			USAGE_URL: `http://127.0.0.1:${stub.port}`,
			USAGE_KEY: KEY,
			CELL_CENTS_PER_MTOK: "50",
			TELEGRAM_BOT_TOKEN: TG,
			EIGHT_TELEGRAM_LOCAL: "1",
			BOARD_MEMBER_CODE: "8EO",
			GROVE_ENABLED: "1",
		},
		stdout: "pipe",
		stderr: "pipe",
	});
	void drain(cell.stdout as ReadableStream<Uint8Array>);
	void drain(cell.stderr as ReadableStream<Uint8Array>);
	const deadline = Date.now() + 30_000;
	while (Date.now() < deadline) {
		try {
			const r = await fetch(`http://127.0.0.1:${port}/health`);
			if (r.ok) return;
		} catch {}
		await Bun.sleep(200);
	}
	throw new Error(`cell did not come up:\n${output}`);
}, 40_000);

afterAll(async () => {
	cell?.kill();
	await cell?.exited;
	stub?.stop(true);
	removeDir(dataDir);
});

describe("founder cell, booted", () => {
	test("GET /health: 200 with the tenant slug and mode, nothing private", async () => {
		const r = await fetch(`http://127.0.0.1:${port}/health`);
		expect(r.status).toBe(200);
		const body = await r.json();
		expect(body).toEqual({ status: "ok", mode: "founder", tenant: "acme" });
	});

	test("memory and state live under CELL_DATA_DIR", () => {
		expect(existsSync(join(dataDir, ".8gent"))).toBe(true);
		expect(existsSync(join(dataDir, ".8gent", "daemon.token"))).toBe(true);
	});

	test("a session is created for this tenant only, on the cell's model", async () => {
		const token = readFileSync(join(dataDir, ".8gent", "daemon.token"), "utf8").trim();
		const ws = new WebSocket(`ws://127.0.0.1:${port}/`);
		const frames: Array<Record<string, unknown>> = [];
		ws.onmessage = (e) => frames.push(JSON.parse(String(e.data)));
		await new Promise((res, rej) => {
			ws.onopen = res;
			ws.onerror = rej;
		});
		const next = async (type: string) => {
			const end = Date.now() + 10_000;
			while (Date.now() < end) {
				const f = frames.find((x) => x.type === type);
				if (f) return f;
				await Bun.sleep(50);
			}
			throw new Error(`no ${type} frame; got ${JSON.stringify(frames)}`);
		};
		ws.send(JSON.stringify({ type: "auth", token }));
		await next("auth:ok");
		ws.send(JSON.stringify({ type: "session:create", channel: "app" }));
		await next("session:created");
		const end = Date.now() + 15_000;
		while (Date.now() < end && !/created session \S+ \(channel=app/.test(output))
			await Bun.sleep(100);
		const line = output.split("\n").find((l) => /created session \S+ \(channel=app/.test(l)) ?? "";
		expect(line).toContain("tenant=acme");
		expect(line).toContain("runtime=lmstudio");
		expect(line).toContain("model=cell-model");

		// A prompt: meter asked first, the cell's model answers, the use is recorded.
		ws.send(JSON.stringify({ type: "prompt", text: "Say hello." }));
		const replyEnd = Date.now() + 20_000;
		const isReply = (f: Record<string, unknown>) =>
			f.type === "event" &&
			f.event === "agent:stream" &&
			(f.payload as { final?: boolean } | undefined)?.final === true;
		while (Date.now() < replyEnd && !frames.some(isReply)) await Bun.sleep(100);
		ws.close();
		const reply = frames.find(isReply)?.payload as { chunk?: string } | undefined;
		expect(reply?.chunk).toBe("Hello from the cell.");
		expect(modelCalls).toBe(1);
		// The rented model's key reached the model endpoint, and only as its bearer.
		expect(modelAuth).toBe(`Bearer ${MODEL_KEY}`);
		const paths = meterCalls.map((c) => c.path);
		expect(paths).toEqual(["/usage/allowed?tenant=acme", "/usage/record"]);
		for (const c of meterCalls) expect(c.key).toBe(KEY);
	}, 45_000);

	test("no Telegram, no board, no mesh, and the secrets are never printed", () => {
		expect(output).toContain("[cell] founder cell for tenant acme");
		expect(output).not.toContain("telegram bridge attached");
		expect(output).not.toContain("grove mesh started");
		expect(output).not.toContain("CEO");
		expect(output).not.toContain(KEY);
		expect(output).not.toContain(TG);
		expect(output).not.toContain(MODEL_KEY);
	});
});
