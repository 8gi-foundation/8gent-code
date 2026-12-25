/**
 * #3762: a daemon session started from inside a pinned agent's turn.
 *
 * Chosen behaviour:
 *  - no explicit runtime: follows the pin's runtime and model, pinned.
 *  - explicit overrides.runtime: the explicit choice wins. It is pinned only if
 *    it names the pin's own runtime (and then takes the pin's model unless one
 *    is given); otherwise it is the officer's deliberate backend and not pinned.
 *  - Table session on a cloud pin: forced local as before, so it is neither
 *    pinned nor given the pin's model.
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TimeTravelStore } from "../eight/timetravel/checkpoint-store";
import { runWithProviderPin } from "../orchestration/provider-pin";
import { AgentPool } from "./agent-pool";
import { SessionJournal, resumeJournaledSessions } from "./session-journal";

let dataDir: string;
const saved: Record<string, string | undefined> = {};

beforeAll(() => {
	dataDir = mkdtempSync(join(tmpdir(), "pool3762-"));
	for (const [k, v] of Object.entries({
		EIGHT_DATA_DIR: dataDir,
		EIGHT_TABLE_CONSENT_CLOUD: undefined,
		EIGHT_OLLAMA_CLOUD: undefined,
		TRAINING_PROXY_URL: undefined,
		OLLAMA_BASE_URL: undefined,
		OLLAMA_HOST: undefined,
		LM_STUDIO_HOST: undefined,
		LMSTUDIO_BASE_URL: undefined,
	})) {
		saved[k] = process.env[k];
		if (v === undefined) delete process.env[k];
		else process.env[k] = v;
	}
});
afterAll(() => {
	for (const [k, v] of Object.entries(saved)) {
		if (v === undefined) delete process.env[k];
		else process.env[k] = v;
	}
	rmSync(dataDir, { recursive: true, force: true });
});

type Overrides = Parameters<AgentPool["createSession"]>[2];

function session(
	pin: { runtime: string; model?: string } | undefined,
	channel: string,
	overrides?: Overrides,
) {
	const pool = new AgentPool({ runtime: "ollama", model: "pool-m" });
	runWithProviderPin(pin, () => pool.createSession("s1", channel, overrides));
	const cfg = (
		pool as unknown as { sessions: Map<string, { agent: { config: Record<string, unknown> } }> }
	).sessions.get("s1")!.agent.config;
	pool.destroySession("s1");
	return { runtime: cfg.runtime, model: cfg.model, pinned: cfg.providerPinned };
}

const PIN = { runtime: "lmstudio", model: "qwen-local" };

describe("daemon pool session under a pin (#3762)", () => {
	test("inherits the pin's runtime and model, pinned", () => {
		expect(session(PIN, "api")).toEqual({ runtime: "lmstudio", model: "qwen-local", pinned: true });
	});

	test("an explicit model is kept, runtime and pin still the parent's", () => {
		expect(session(PIN, "api", { model: "mine" })).toEqual({
			runtime: "lmstudio",
			model: "mine",
			pinned: true,
		});
	});

	test("explicit overrides.runtime wins and is not pinned", () => {
		expect(session(PIN, "api", { runtime: "ollama", model: "off-m" })).toEqual({
			runtime: "ollama",
			model: "off-m",
			pinned: undefined,
		});
	});

	test("an explicit runtime that matches the pin is pinned and takes the pin's model", () => {
		expect(session(PIN, "api", { runtime: "lmstudio" })).toEqual({
			runtime: "lmstudio",
			model: "qwen-local",
			pinned: true,
		});
	});

	test("a Table session on a cloud pin is forced local: not pinned, pool model", () => {
		expect(session({ runtime: "openrouter", model: "x/y" }, "table")).toEqual({
			runtime: "ollama",
			model: "pool-m",
			pinned: undefined,
		});
	});

	test("a Table session on a local pin stays on it, pinned", () => {
		expect(session(PIN, "table")).toEqual({
			runtime: "lmstudio",
			model: "qwen-local",
			pinned: true,
		});
	});

	test("no pin: exactly the pool defaults", () => {
		expect(session(undefined, "api")).toEqual({
			runtime: "ollama",
			model: "pool-m",
			pinned: undefined,
		});
	});
});

describe("a Table session's model is on this machine, whatever its runtime is called (#141)", () => {
	const FAR = "http://gpu.example.invalid:11434";
	const withEnv = (name: string, value: string, run: () => void) => {
		process.env[name] = value;
		try {
			run();
		} finally {
			Reflect.deleteProperty(process.env, name);
		}
	};
	const refused = "Table session not started";

	test("an LM Studio on another machine gives way to the local Ollama", () => {
		withEnv("LM_STUDIO_HOST", FAR, () => {
			expect(session(undefined, "table", { runtime: "lmstudio", model: "m" }).runtime).toBe(
				"ollama",
			);
			expect(session(undefined, "api", { runtime: "lmstudio", model: "m" }).runtime).toBe(
				"lmstudio",
			);
		});
	});

	test("when Ollama is elsewhere too, the session is refused", () => {
		withEnv("OLLAMA_HOST", FAR, () => {
			expect(() => session(undefined, "table")).toThrow(refused);
			expect(() => session({ runtime: "openrouter" }, "table")).toThrow(refused);
			expect(session(undefined, "api").runtime).toBe("ollama");
		});
		expect(() => session(undefined, "table", { baseUrl: FAR })).toThrow(refused);
	});

	test("an Ollama cloud model behind the local address is refused", () => {
		expect(() => session(undefined, "table", { model: "gpt-oss:120b-cloud" })).toThrow(refused);
	});

	test("the person's logged consent still allows it", () => {
		withEnv("EIGHT_TABLE_CONSENT_CLOUD", "1", () => {
			expect(session(undefined, "table", { baseUrl: FAR }).runtime).toBe("ollama");
		});
	});
});

describe("pinned session survives a daemon restart (#3762)", () => {
	function poolCfg(pool: AgentPool, id: string) {
		return (
			pool as unknown as { sessions: Map<string, { agent: { config: Record<string, unknown> } }> }
		).sessions.get(id)!.agent.config;
	}

	test("journal then real resume: runtime, model and providerPinned survive", () => {
		const dir = mkdtempSync(join(tmpdir(), "pool3762-resume-"));
		try {
			const journal = new SessionJournal(join(dir, "journal.json"));
			const before = new AgentPool({ runtime: "ollama", model: "pool-m" }, { journal });
			runWithProviderPin(PIN, () => before.createSession("s1", "api"));
			expect(poolCfg(before, "s1").providerPinned).toBe(true);

			const after = new AgentPool({ runtime: "ollama", model: "pool-m" });
			resumeJournaledSessions(journal, after, new TimeTravelStore({ dataDir: join(dir, "tt") }));
			const cfg = poolCfg(after, "s1");
			expect(cfg.runtime).toBe("lmstudio");
			expect(cfg.model).toBe("qwen-local");
			expect(cfg.providerPinned).toBe(true);
			before.destroySession("s1");
			after.destroySession("s1");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("an unpinned session's journal entry carries its overrides untouched", () => {
		const dir = mkdtempSync(join(tmpdir(), "pool3762-unpinned-"));
		try {
			const file = join(dir, "journal.json");
			const pool = new AgentPool(
				{ runtime: "ollama", model: "pool-m" },
				{ journal: new SessionJournal(file) },
			);
			pool.createSession("s2", "api", { model: "m2", maxTurns: 3 });
			pool.createSession("s3", "api");
			const entries = JSON.parse(readFileSync(file, "utf8")).sessions as Record<string, unknown>[];
			const e2 = entries.find((e) => e.sessionId === "s2")!;
			const e3 = entries.find((e) => e.sessionId === "s3")!;
			expect(JSON.stringify(e2.overrides)).toBe(JSON.stringify({ model: "m2", maxTurns: 3 }));
			expect("overrides" in e3).toBe(false);
			expect(JSON.stringify(e2)).not.toContain("providerPinned");
			pool.destroySession("s2");
			pool.destroySession("s3");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
