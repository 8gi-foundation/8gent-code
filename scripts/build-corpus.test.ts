import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readMarker, sessionHistory, sliceThreads, tokens } from "./build-corpus";

const MARKER = "[tool_result]";

describe("the corpus builder", () => {
	test("the marker is the one the compaction uses, read from the code", () => {
		expect(readMarker()).toBe("[tool_result]");
	});

	test("the estimator is the rig's: four characters per token, plus four a message", () => {
		expect(tokens([{ content: "12345678" }])).toBe(6);
		expect(tokens([{ content: "" }])).toBe(4);
		expect(tokens([{ content: "1234567" }, { content: "123456789" }])).toBe(13);
	});

	test("a session's history is the user's turns, the replies, and the tool results", () => {
		const dir = mkdtempSync(join(tmpdir(), "corpus-"));
		const path = join(dir, "s.jsonl");
		writeFileSync(
			path,
			[
				JSON.stringify({ type: "user_message", message: { role: "user", content: "hello" } }),
				JSON.stringify({ type: "step_start", stepNumber: 0 }),
				JSON.stringify({ type: "tool_result", result: "12C and raining" }),
				JSON.stringify({ type: "step_finish", text: "it is raining" }),
				"not json at all",
				JSON.stringify({ type: "error", error: { message: "x" } }),
			].join("\n"),
			"utf-8",
		);
		const history = sessionHistory(path, MARKER);
		expect(history.map((m) => m.role)).toEqual(["user", "tool", "assistant"]);
		expect(history[1].content.startsWith(MARKER)).toBe(true);
		expect(history[1].content).toContain("12C and raining");
		rmSync(dir, { recursive: true, force: true });
	});

	test("a thread is cut at the threshold, and the rest becomes the next one", () => {
		const history = [
			{ role: "user", content: "x".repeat(40) }, // 10 tokens + 4
			{ role: "assistant", content: "y".repeat(40) },
			{ role: "user", content: "z".repeat(40) },
			{ role: "assistant", content: "w".repeat(40) },
		];
		const threads = sliceThreads(history, 28);
		expect(threads.length).toBe(2);
		expect(threads[0].length).toBe(2);
		expect(threads[1].length).toBe(2);
		expect(tokens(threads[0])).toBe(28);
	});

	test("a session that never reaches the threshold is one thread", () => {
		const history = [
			{ role: "user", content: "a" },
			{ role: "assistant", content: "b" },
		];
		const threads = sliceThreads(history, 24500);
		expect(threads.length).toBe(1);
		expect(threads[0].length).toBe(2);
	});
});
