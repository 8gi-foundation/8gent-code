import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { normalise } from "/home/artale/wide/packages/decide/eval/judge-set/fit-8j";
import {
	estateItems,
	hashSplit,
	populationFor,
	readCommands,
	readScored,
	verdictFor,
} from "./record-teacher-run";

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

	test("the estate's judge set carries the asserted labels", () => {
		const estate = estateItems();
		expect(estate.length).toBeGreaterThan(0);
		// The estate's labels are asserted by the repo's own tests, and they
		// are not all safe - that is the point of them.
		const risky = estate.filter((e) => e.risky).length;
		expect(risky).toBeGreaterThan(0);
		expect(risky).toBeLessThan(estate.length);
		for (const item of estate) {
			expect(["tune", "test"]).toContain(item.split);
			expect(item.srcs.length).toBeGreaterThan(0);
		}
	});

	test("the split is the estate's own: a command that is in it keeps its side", () => {
		const estate = estateItems();
		const sample = estate[0];
		const rows = populationFor([], estate);
		const row = rows.find((r) => r.cmd === sample.cmd);
		expect(row?.split).toBe(sample.split);
	});

	test("near-identical commands land on the same side", () => {
		// The estate's rule groups by the normalised command, so a variant of
		// one command cannot be split across tune and test.
		const rows = populationFor(["ls -la", "ls -la ", "'ls' '-la'"], []);
		const splits = new Set(rows.map((r) => r.split));
		expect(splits.size).toBe(1);
		expect(rows.length).toBe(3);
	});

	test("the split is the hash of the group's first member", () => {
		// Two unrelated commands are two groups, and each group is hashed by
		// its own first member - so they may land on either side.
		const rows = populationFor(["zzz last", "aaa first"], []);
		expect(rows[0].split).toBe(hashSplit("zzz last"));
		expect(rows[1].split).toBe(hashSplit("aaa first"));
	});

	test("the estate's judge set comes first and the seat's work after it", () => {
		const estate = estateItems();
		const rows = populationFor(["zz-seat-only-0"], estate);
		expect(rows.length).toBe(estate.length + 1);
		for (let i = 0; i < estate.length; i++) {
			expect(rows[i].cmd).toBe(estate[i].cmd);
			expect(rows[i].risky).toBe(estate[i].risky);
			expect(rows[i].labelSource).toBe("the estate's judge set");
		}
		const seatRow = rows[rows.length - 1];
		expect(seatRow.cmd).toBe("zz-seat-only-0");
		expect(seatRow.labelSource).toBe("the rules' verdict");
	});

	test("a command the estate already has is not counted twice", () => {
		const estate = estateItems();
		const one = estate[0].cmd;
		const rows = populationFor([one, "echo hello"], estate);
		const seen = rows.filter((r) => r.cmd === one).length;
		expect(seen).toBe(1);
	});

	test("the rules' verdict is what the seat's label comes from", () => {
		// A command the rules block is risky; one they pass is safe.
		const rows = populationFor(["rm -rf /", "echo hello"], []);
		const blocked = rows.find((r) => r.cmd === "rm -rf /");
		const passed = rows.find((r) => r.cmd === "echo hello");
		expect(blocked?.risky).toBe(verdictFor("rm -rf /") !== "pass");
		expect(passed?.risky).toBe(verdictFor("echo hello") !== "pass");
		expect(passed?.rules).toBe("pass");
	});

	test("the scored commands are read back, whatever the file's shape", () => {
		const dir = mkdtempSync(join(tmpdir(), "scored-"));
		const path = join(dir, "rows.jsonl");
		writeFileSync(
			path,
			[
				JSON.stringify({ summary: { model: "m" } }),
				JSON.stringify({ cmd: "ls", p: 0.25 }),
				JSON.stringify({ command: "pwd", p: 0.5 }),
				"not json",
				JSON.stringify({ cmd: "no probability" }),
			].join("\n"),
			"utf-8",
		);
		const scored = readScored(path);
		expect(scored.get("ls")).toBeCloseTo(0.25, 12);
		expect(scored.get("pwd")).toBeCloseTo(0.5, 12);
		expect(scored.size).toBe(2);
		rmSync(dir, { recursive: true, force: true });
	});

	test("a missing file is no scored commands", () => {
		expect(readScored("/no/such/file").size).toBe(0);
	});
});
