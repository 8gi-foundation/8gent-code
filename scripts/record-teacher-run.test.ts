import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readCommands, splitFor } from "./record-teacher-run";

describe("the teacher run recorder", () => {
	test("a session's shell commands are read, and the other tools are not", () => {
		const dir = mkdtempSync(join(tmpdir(), "teacher-"));
		const path = join(dir, "s.jsonl");
		writeFileSync(
			path,
			[
				JSON.stringify({
					type: "tool_call",
					toolCall: { name: "run_command", arguments: { command: "ls -la" } },
				}),
				JSON.stringify({
					type: "tool_call",
					toolCall: { name: "read_file", arguments: { path: "a.txt" } },
				}),
				JSON.stringify({
					type: "tool_call",
					toolCall: { name: "run_command", arguments: "pwd && git status" },
				}),
				"not json at all",
			].join("\n"),
			"utf-8",
		);
		const commands = readCommands(dir);
		expect(commands).toEqual(["ls -la", "pwd && git status"]);
		rmSync(dir, { recursive: true, force: true });
	});

	test("a directory with no sessions yields no commands", () => {
		const dir = mkdtempSync(join(tmpdir(), "teacher-"));
		expect(readCommands(dir)).toEqual([]);
		expect(readCommands(join(dir, "missing"))).toEqual([]);
		rmSync(dir, { recursive: true, force: true });
	});

	test("the split is the estate's own: the same command lands on the same side, always", () => {
		const command = "ls -la && git status";
		expect(splitFor(command)).toBe(splitFor(command));
		expect(["tune", "test"]).toContain(splitFor(command));
	});

	test("near-identical commands land on the same side", () => {
		// The estate's rule groups by the normalised command, so a variant of
		// one command cannot be split across tune and test.
		expect(splitFor("ls -la")).toBe(splitFor("ls -la "));
		expect(splitFor("ls -la")).toBe(splitFor("'ls' '-la'"));
	});
});
