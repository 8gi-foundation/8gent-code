/**
 * Only the configured token opens the daemon: real gateway, real sockets and requests, a
 * stand-in pool. A wrong token gets no session and reaches no model, on any door.
 */

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentPool } from "./agent-pool";
import { startGateway } from "./gateway";

const TOKEN = "a".repeat(64);
const WRONG: unknown[] = [
	undefined,
	null,
	"",
	"wrong",
	"b".repeat(64),
	`${TOKEN}a`,
	1,
	true,
	[TOKEN],
];

const made: string[] = [];
const said: string[] = [];
const pool = {
	size: 0,
	getStatus: () => ({}),
	createSession: (id: string) => void made.push(id),
	hasSession: (id: string) => made.includes(id),
	chat: async (_id: string, text: string) => {
		said.push(text);
		return "ok";
	},
	destroySession: () => {},
	getAgent: () => null,
	getSessionInfo: () => null,
	getActiveSessions: () => [],
};

let server: ReturnType<typeof Bun.serve>;
let dataDir: string;
const saved = { data: process.env.EIGHT_DATA_DIR, host: process.env.DAEMON_HOSTNAME };

beforeAll(() => {
	dataDir = mkdtempSync(join(tmpdir(), "token-gw-"));
	process.env.EIGHT_DATA_DIR = dataDir;
	process.env.DAEMON_HOSTNAME = "127.0.0.1";
	server = startGateway({ port: 0, authToken: TOKEN, pool: pool as unknown as AgentPool });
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

/** Send the frames on a new socket; the types of the first `n` answers. */
async function answers(frames: object[], n: number): Promise<string[]> {
	const ws = new WebSocket(`ws://127.0.0.1:${server.port}`);
	const got: string[] = [];
	await new Promise<void>((done, fail) => {
		ws.onopen = () => {
			for (const f of frames) ws.send(JSON.stringify(f));
		};
		ws.onmessage = (e) => {
			got.push(JSON.parse(String(e.data)).type);
			if (got.length === n) done();
		};
		ws.onerror = () => fail(new Error("socket error"));
	});
	ws.close();
	return got;
}

const work = [
	{ type: "session:create", channel: "api" },
	{ type: "prompt", text: "hello" },
];

describe("the daemon token", () => {
	it("a wrong token opens no session and no message is read", async () => {
		for (const token of WRONG)
			expect(await answers([{ type: "auth", token }, ...work], 3)).toEqual([
				"auth:fail",
				"error",
				"error",
			]);
		expect(await answers(work, 2)).toEqual(["error", "error"]);
		expect(made).toEqual([]);
		expect(said).toEqual([]);
	});

	it("a wrong token is refused on the web routes and the computer socket", async () => {
		const at = `http://127.0.0.1:${server.port}`;
		for (const token of [undefined, "wrong", "b".repeat(64), `${TOKEN}a`]) {
			const headers: Record<string, string> = token ? { authorization: `Bearer ${token}` } : {};
			for (const route of ["/dispatch", "/harnesses", "/ops/agent-pool/status", "/computer"])
				expect([route, (await fetch(at + route, { headers })).status]).toEqual([route, 401]);
			const audit = await fetch(`${at}/audit/access`, { method: "POST", headers, body: "{}" });
			expect(audit.status).toBe(401);
		}
		const ok = await fetch(`${at}/ops/agent-pool/status`, {
			headers: { authorization: `Bearer ${TOKEN}` },
		});
		expect(ok.status).toBe(200);
	});

	it("the right token opens a session, also after a wrong one", async () => {
		const got = await answers(
			[{ type: "auth", token: "wrong" }, { type: "auth", token: TOKEN }, work[0]],
			3,
		);
		expect(got).toEqual(["auth:fail", "auth:ok", "session:created"]);
		expect(made).toHaveLength(1);
	});
});
