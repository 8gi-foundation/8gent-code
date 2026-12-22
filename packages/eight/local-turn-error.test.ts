/**
 * A failed local text-tool turn must (1) say what actually went wrong and
 * (2) leave a runs.jsonl record.
 *
 * Before this, a model that was merely slow was reported as "is not reachable.
 * Is LM Studio or Ollama running?" because the reachability check matched
 * "timed out", and the catch returned before appendRun so the failed turn left
 * no trace in ~/.8gent/runs.jsonl.
 */

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { buildTextToolCall } from "../ai/text-tool-endpoint";
import {
	classifyLocalTurnError,
	describeLocalTurnFailure,
	failedTurnRunEntry,
	isLocalTurnFailureReply,
} from "./local-turn-error";
import { TurnTimeoutError } from "./turn-timeout";

const ENDPOINT = "http://localhost:11434/v1/chat/completions";

describe("classifyLocalTurnError", () => {
	it("our own turn timeout is a timeout", () => {
		expect(classifyLocalTurnError(new TurnTimeoutError(300_000, "ollama/m"))).toBe("timeout");
	});

	it("Bun's fetch TimeoutError ('The operation timed out.') is a timeout", () => {
		const err = Object.assign(new Error("The operation timed out."), { name: "TimeoutError" });
		expect(classifyLocalTurnError(err)).toBe("timeout");
	});

	it("a bare 'timed out' message is a timeout, not a reachability failure", () => {
		expect(classifyLocalTurnError(new Error("request timed out"))).toBe("timeout");
	});

	it("ECONNREFUSED is unreachable", () => {
		const err = Object.assign(
			new Error("Unable to connect. Is the computer able to access the url?"),
			{
				code: "ECONNREFUSED",
			},
		);
		expect(classifyLocalTurnError(err)).toBe("unreachable");
		expect(classifyLocalTurnError(new Error("connect ECONNREFUSED 127.0.0.1:11434"))).toBe(
			"unreachable",
		);
	});

	it("ENOTFOUND is unreachable", () => {
		expect(classifyLocalTurnError(new Error("getaddrinfo ENOTFOUND no-such-host"))).toBe(
			"unreachable",
		);
	});

	it("'fetch failed' is unreachable", () => {
		expect(classifyLocalTurnError(new TypeError("fetch failed"))).toBe("unreachable");
	});

	it("anything else is other", () => {
		expect(classifyLocalTurnError(new Error("ollama chat completions 500: boom"))).toBe("other");
	});
});

describe("describeLocalTurnFailure", () => {
	it("a timeout names the limit in seconds and the env var that raises it", () => {
		const out = describeLocalTurnFailure(new TurnTimeoutError(300_000, "ollama/m"), {
			endpoint: ENDPOINT,
			timeoutMs: 300_000,
		});
		expect(out.kind).toBe("timeout");
		expect(out.message).toContain("took longer than 300 seconds");
		expect(out.message).toContain("EIGHT_TURN_TIMEOUT_MS");
		expect(out.message).not.toContain("not reachable");
		expect(out.message).not.toContain("Is LM Studio or Ollama running");
		expect(out.reason).toContain("timeout");
	});

	it("a no-progress timeout says how long the silence was and names EIGHT_STREAM_IDLE_MS (#3657)", () => {
		const err = new TurnTimeoutError(300_000, "lmstudio/m, no output for 300000ms", "idle");
		const out = describeLocalTurnFailure(err, { endpoint: ENDPOINT, timeoutMs: 1_200_000 });
		expect(out.kind).toBe("timeout");
		expect(out.message).toContain("sent nothing for 300 seconds");
		expect(out.message).toContain("so the turn was stopped.");
		expect(out.message).toContain("EIGHT_STREAM_IDLE_MS=600000");
		expect(out.message).toContain("EIGHT_STREAM_IDLE_MS=0");
		expect(out.message).not.toContain("took longer than");
		expect(out.message).not.toContain("not reachable");
		expect(out.reason).toContain("no output for 300 seconds");
		// The TUI's failed-turn badge recognises it like the other stop messages.
		expect(isLocalTurnFailureReply(out.message)).toBe(true);
	});

	it("a ceiling timeout keeps naming EIGHT_TURN_TIMEOUT_MS", () => {
		const err = new TurnTimeoutError(1_200_000, "lmstudio/m", "ceiling");
		const out = describeLocalTurnFailure(err, { endpoint: ENDPOINT, timeoutMs: 1_200_000 });
		expect(out.message).toContain("took longer than 1200 seconds");
		expect(out.message).toContain("EIGHT_TURN_TIMEOUT_MS");
		expect(out.message).not.toContain("EIGHT_STREAM_IDLE_MS");
	});

	it("a timeout with no timeoutMs on the error falls back to the configured limit", () => {
		const err = Object.assign(new Error("The operation timed out."), { name: "TimeoutError" });
		const out = describeLocalTurnFailure(err, { endpoint: ENDPOINT, timeoutMs: 600_000 });
		expect(out.message).toContain("took longer than 600 seconds");
	});

	it("an unreachable endpoint keeps the 'is it running?' hint", () => {
		const out = describeLocalTurnFailure(new Error("connect ECONNREFUSED 127.0.0.1:11434"), {
			endpoint: ENDPOINT,
			timeoutMs: 300_000,
		});
		expect(out.kind).toBe("unreachable");
		expect(out.message).toContain(`(${ENDPOINT}) is not reachable`);
		expect(out.message).toContain("Is LM Studio or Ollama running?");
	});

	it("any other failure reports the raw cause", () => {
		const out = describeLocalTurnFailure(new Error("ollama chat completions 500: boom"), {
			endpoint: ENDPOINT,
			timeoutMs: 300_000,
		});
		expect(out.kind).toBe("other");
		expect(out.message).toBe(
			"The local model turn could not complete: ollama chat completions 500: boom",
		);
	});
});

describe("isLocalTurnFailureReply", () => {
	it("recognises every failure message describeLocalTurnFailure writes", () => {
		const ctx = { endpoint: ENDPOINT, timeoutMs: 300_000 };
		const errors = [
			new TurnTimeoutError(300_000, "ollama/m"),
			Object.assign(new Error("fetch failed"), { code: "ECONNREFUSED" }),
			new Error('ollama chat completions 500: {"error":{"message":"EOF"}}'),
		];
		const kinds = new Set<string>();
		for (const err of errors) {
			const failure = describeLocalTurnFailure(err, ctx);
			kinds.add(failure.kind);
			expect(isLocalTurnFailureReply(failure.message)).toBe(true);
		}
		expect([...kinds].sort()).toEqual(["other", "timeout", "unreachable"]);
	});

	it("does not flag an ordinary reply", () => {
		expect(isLocalTurnFailureReply("All 7 tests now pass. The bug was in paginate.ts.")).toBe(
			false,
		);
		expect(isLocalTurnFailureReply("The local model is fast today.")).toBe(false);
	});
});

describe("failedTurnRunEntry", () => {
	it("builds an error record with the reason", () => {
		const entry = failedTurnRunEntry({
			model: "qwen3:14b",
			startedAt: 1_000,
			now: 301_000,
			tokens: 12,
			cost: null,
			tools: 2,
			created: ["a.ts"],
			modified: [],
			session: "s1",
			cwd: "/tmp/x",
			prompt: "x".repeat(500),
			reason: "timeout: took longer than 300 seconds",
		});
		expect(entry.status).toBe("error");
		expect(entry.error).toBe("timeout: took longer than 300 seconds");
		expect(entry.dur).toBe(300);
		expect(entry.model).toBe("qwen3:14b");
		expect(entry.tools).toBe(2);
		expect(entry.prompt.length).toBe(120);
		expect(Number.isNaN(Date.parse(entry.ts))).toBe(false);
	});
});

describe("real path: slow local server -> timeout message", () => {
	let server: ReturnType<typeof Bun.serve> | null = null;
	beforeAll(() => {
		server = Bun.serve({
			port: 0,
			hostname: "127.0.0.1",
			idleTimeout: 0,
			async fetch() {
				await Bun.sleep(2_000);
				return Response.json({ choices: [{ message: { content: "late" } }] });
			},
		});
	});
	afterAll(() => server?.stop(true));

	it("a model that is slow (not down) is reported as a timeout", async () => {
		const endpoint = `http://127.0.0.1:${server?.port}/v1/chat/completions`;
		const call = buildTextToolCall({ provider: "ollama", model: "m", endpoint, timeoutMs: 150 });
		const err = await call([{ role: "user", content: "hi" }]).catch((e: unknown) => e);
		const out = describeLocalTurnFailure(err, { endpoint, timeoutMs: 150 });
		expect(out.kind).toBe("timeout");
		expect(out.message).toContain("EIGHT_TURN_TIMEOUT_MS");
	});

	it("a closed port is reported as unreachable", async () => {
		const endpoint = "http://127.0.0.1:1/v1/chat/completions";
		const call = buildTextToolCall({ provider: "ollama", model: "m", endpoint, timeoutMs: 5_000 });
		const err = await call([{ role: "user", content: "hi" }]).catch((e: unknown) => e);
		const out = describeLocalTurnFailure(err, { endpoint, timeoutMs: 5_000 });
		expect(out.kind).toBe("unreachable");
	});
});

describe("first-output timeout (#133)", () => {
	it("tells the person what to do in one line", () => {
		const err = new TurnTimeoutError(90_000, "ollama/m", "first-output");
		const f = describeLocalTurnFailure(err, { endpoint: "http://localhost:11434", timeoutMs: 1 });
		expect(f.kind).toBe("timeout");
		expect(f.message).toContain("Press Esc and send again, or pick a smaller model with /model.");
		expect(f.message).toContain("so the turn was stopped.");
		expect(f.message).toStartWith("The local model took too long to answer");
		expect(isLocalTurnFailureReply(f.message)).toBe(true);
	});

	it("puts no setting name, endpoint address or milliseconds on screen (#138)", () => {
		const err = new TurnTimeoutError(90_000, "ollama/m", "first-output");
		const f = describeLocalTurnFailure(err, { endpoint: "http://localhost:11434", timeoutMs: 1 });
		for (const text of [f.message, f.reason, err.message]) {
			expect(text).not.toContain("EIGHT_");
			expect(text).not.toMatch(/https?:\/\/|localhost|11434/);
			expect(text).not.toMatch(/\d\s*ms\b|milliseconds|90000|90_000/);
		}
		expect(f.message).toContain("90 seconds");
	});
});
