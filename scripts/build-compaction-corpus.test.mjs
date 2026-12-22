import { afterAll, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	COMPACT_AT,
	CONTEXT_WINDOW,
	buildHistories,
	labelFor,
	overThreshold,
	readJudgements,
	readSessions,
} from "./build-compaction-corpus.mjs";

function fixture() {
	const dir = mkdtempSync(join(tmpdir(), "sessions-"));
	const line = (type, role, content) => JSON.stringify({ type, message: { role, content } });
	writeFileSync(
		join(dir, "session_a.jsonl"),
		[
			line("user_message", "user", "a".repeat(400)),
			line("assistant_message", "assistant", "b".repeat(400)),
		].join("\n"),
	);
	return dir;
}

describe("the compaction corpus", () => {
	const dir = fixture();
	afterAll(() => rmSync(dir, { recursive: true, force: true }));

	it("reads the messages of the sessions that have any", () => {
		const sessions = readSessions(dir);
		expect(sessions.length).toBe(1);
		expect(sessions[0].messages.length).toBe(2);
		expect(sessions[0].id).toBe("session_a");
	});

	it("finds nothing when there are no sessions", () => {
		expect(readSessions(join(dir, "no-such-dir"))).toEqual([]);
	});

	it("joins sessions into histories of the size a compaction is asked about", () => {
		// 400 characters is 100 tokens, plus four for the message: 104.
		const sessions = readSessions(dir);
		const histories = buildHistories(sessions, 200);
		expect(histories.length).toBe(1);
		expect(histories[0].messages.length).toBe(2);
		expect(histories[0].tokens).toBeGreaterThanOrEqual(200);
	});

	it("marks a history by the harness's own rule", () => {
		const over = { tokens: CONTEXT_WINDOW * COMPACT_AT };
		expect(overThreshold(over)).toBe(true);
		expect(overThreshold({ tokens: CONTEXT_WINDOW * COMPACT_AT - 1 })).toBe(false);
		// The rule is the harness's: 75% of the window.
		expect(COMPACT_AT).toBe(0.75);
		expect(CONTEXT_WINDOW).toBe(32768);
	});

	it("reads the judgements about the work", () => {
		const dir = mkdtempSync(join(tmpdir(), "judgements-"));
		const path = join(dir, "judgements.json");
		writeFileSync(
			path,
			JSON.stringify({
				by: "the principal",
				date: "2026-11-23",
				labels: { h0: true, h1: false },
			}),
		);
		const judgements = readJudgements(path);
		expect(judgements.by).toBe("the principal");
		expect(judgements.date).toBe("2026-11-23");
		expect(judgements.labels.h0).toBe(true);
		expect(judgements.labels.h1).toBe(false);
		rmSync(dir, { recursive: true, force: true });
	});

	it("refuses a judgements file that has no labels", () => {
		const dir = mkdtempSync(join(tmpdir(), "judgements-"));
		const path = join(dir, "judgements.json");
		writeFileSync(path, JSON.stringify({ by: "the principal" }));
		expect(() => readJudgements(path)).toThrow("labels");
		rmSync(dir, { recursive: true, force: true });
	});

	it("says which label the corpus carries", () => {
		// Without judgements the label is the harness's own rule, and it says so.
		expect(labelFor(null).kind).toBe("proxy");
		expect(labelFor(null).column).toBe("overThreshold");
		// With judgements the label is the judgement, and it names who made it.
		const judgement = labelFor({
			by: "the principal",
			date: null,
			file: "judgements.json",
			labels: {},
		});
		expect(judgement.kind).toBe("judgement");
		expect(judgement.column).toBe("worthSummarising");
		expect(judgement.by).toBe("the principal");
	});
});
