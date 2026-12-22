/**
 * A turn record must say WHAT ANSWERED.
 *
 * Measured before this existed (probe-turn-record.sh): a real record carried sessionId, input,
 * systemPromptHash, toolCalls, modelOutput, tokens, status - and no model or provider. So the
 * journal could report a turn and could not reproduce it: the same prompt against two models of the
 * same family gives different output, and nothing on disk said which one ran.
 *
 * The rule under test: an unknown model is OMITTED, never guessed and never a placeholder. A
 * missing field says "not known"; "unknown" in a string field says "known, and it is unknown",
 * which is a different claim.
 */
import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TurnJournal, type TurnRecord } from "./turn-journal";

const base = (o: Partial<TurnRecord> = {}): TurnRecord => ({
	sessionId: "s1",
	turnIndex: 0,
	startedAt: "2026-12-04T10:00:00.000Z",
	finishedAt: "2026-12-04T10:00:01.000Z",
	input: { role: "user", content: "hello" },
	systemPromptHash: "abc",
	systemPromptLength: 3,
	toolCalls: [],
	modelOutput: { content: "hi", tokens: { in: 1, out: 1, total: 2 } },
	latencyMs: 1000,
	status: "ok",
	...o,
});

describe("a record carries its model", () => {
	test("model and provider survive a write and a read", async () => {
		const dir = mkdtempSync(join(tmpdir(), "tj-"));
		try {
			const j = new TurnJournal("s1", dir);
			await j.write(base({ model: "MiniMax-M3.1-Flash", provider: "minimax" }));
			const back = await j.read("s1", 0);
			expect(back?.model).toBe("MiniMax-M3.1-Flash");
			expect(back?.provider).toBe("minimax");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("an older record without the fields still parses - they are optional", async () => {
		const dir = mkdtempSync(join(tmpdir(), "tj-"));
		try {
			const j = new TurnJournal("s2", dir);
			await j.write(base({ sessionId: "s2" }));
			const back = await j.read("s2", 0);
			expect(back).not.toBeNull();
			expect(back?.model).toBeUndefined();
			expect(back?.input.content).toBe("hello");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("the fields are omitted when unknown, not written as a placeholder", async () => {
		const dir = mkdtempSync(join(tmpdir(), "tj-"));
		try {
			const j = new TurnJournal("s3", dir);
			await j.write(base({ sessionId: "s3" }));
			const raw = JSON.parse(readFileSync(join(dir, "s3", "0.json"), "utf8"));
			expect("model" in raw).toBe(false);
			expect("provider" in raw).toBe(false);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("the write stays atomic: exactly one file, and no .tmp left behind", async () => {
		const dir = mkdtempSync(join(tmpdir(), "tj-"));
		try {
			const j = new TurnJournal("s4", dir);
			await j.write(base({ sessionId: "s4", model: "m" }));
			// The claim is about what is on disk after the rename, so list the directory - reading
			// it as a file said nothing and failed, which is what a bad assertion looks like.
			const files = readdirSync(join(dir, "s4"));
			expect(files).toEqual(["0.json"]);
			expect(files.some((f) => f.endsWith(".tmp"))).toBe(false);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("a model string is recorded verbatim, including a version suffix", async () => {
		const dir = mkdtempSync(join(tmpdir(), "tj-"));
		try {
			const j = new TurnJournal("s5", dir);
			const name = "MiniMax-M3.1-Flash";
			await j.write(base({ sessionId: "s5", model: name }));
			// The whole point: the version is the difference between two runs being comparable.
			expect((await j.read("s5", 0))?.model).toBe(name);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
