/**
 * A child 8gent calls the model with its spawner's key when it runs on the same endpoint. A founder's
 * cell holds its key in the session, not in the environment, so without this every child was refused.
 */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { rmRetry } from "../../tests/rm-retry";
import { AgentPool, type ChildRuntime, runAsParentSession } from "./index";

const dir = mkdtempSync(join(tmpdir(), "child-key-"));
const saved = { HOME: process.env.HOME, EIGHT_DATA_DIR: process.env.EIGHT_DATA_DIR };
const seen: { host: string; path: string; key: string | null }[] = [];
const serve = () =>
	Bun.serve({
		port: 0,
		hostname: "127.0.0.1",
		fetch(req) {
			const { host, pathname: path } = new URL(req.url);
			seen.push({ host, path, key: req.headers.get("authorization") });
			return Response.json({
				id: "c",
				object: "chat.completion",
				created: 0,
				model: "m",
				choices: [{ index: 0, message: { role: "assistant", content: "DONE: ok" }, finish_reason: "stop" }],
				usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
			});
		},
	});
const own = serve();
const other = serve();
const at = (s: typeof own) => `http://127.0.0.1:${s.port}/v1`;

beforeAll(() => {
	process.env.HOME = dir;
	process.env.EIGHT_DATA_DIR = join(dir, ".8gent");
});
afterAll(async () => {
	own.stop(true);
	other.stop(true);
	(await import("../memory/index")).resetMemoryManager();
	for (const [k, v] of Object.entries(saved)) {
		if (v === undefined) delete process.env[k];
		else process.env[k] = v;
	}
	rmRetry(dir);
});

for (const text of ["0", "1"])
	test(`the child uses its spawner's key, and only at the same endpoint (EIGHT_TEXT_TOOLS=${text})`, async () => {
		const before = process.env.EIGHT_TEXT_TOOLS;
		process.env.EIGHT_TEXT_TOOLS = text;
		try {
			seen.length = 0;
			const pool = new AgentPool(2);
			const parent: ChildRuntime = { runtime: "lmstudio", model: "m", baseUrl: at(own), apiKey: "the-cells-key" };
			const spawn = (baseUrl?: string) =>
				runAsParentSession(
					() => parent,
					() => pool.spawnAgent("say ok", { workingDirectory: dir, ...(baseUrl ? { baseUrl } : {}) }),
				);
			const kids = [await spawn(), await spawn(at(other))];
			for (let i = 0; i < 400 && kids.some((k) => !k.completedAt); i++) await Bun.sleep(25);
			const keys = (s: typeof own) => new Set(seen.filter((r) => at(s).includes(r.host)).map((r) => r.key));
			expect(seen.filter((r) => !/^\/v1\/(models|chat\/completions)$/.test(r.path))).toEqual([]);
			expect(keys(own)).toEqual(new Set(["Bearer the-cells-key"]));
			expect(keys(other).size).toBeGreaterThan(0);
			expect([...keys(other)].join()).not.toContain("the-cells-key");
			expect(JSON.stringify(pool.getAgent(kids[0].id))).not.toContain("the-cells-key");
		} finally {
			if (before === undefined) delete process.env.EIGHT_TEXT_TOOLS;
			else process.env.EIGHT_TEXT_TOOLS = before;
		}
	}, 30_000);
