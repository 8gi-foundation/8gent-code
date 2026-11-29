/**
 * One compact row per tool call: tool, target, folder, ok or error, time.
 *
 * The raw output dump is the noise James complains about: a tool call's result can be
 * thousands of lines, and the one thing worth seeing - did it work, on what, where, how
 * long - is buried in it. So the TUI shows a row, not the dump.
 *
 * The design gate is a TEST, not an opinion: the row must fit in 40 columns with a long
 * path and a long error, and the preview must stay on one line. If a row cannot fit in
 * 40 columns it is not a compact row.
 *
 * Usage: bun test apps/tui/src/components/__tests__/tool-row.test.ts
 */

import { describe, expect, test } from "bun:test";
import { type ToolRow, formatToolRow } from "../tool-row";

const WIDTH = 40;

describe("the compact tool row", () => {
	test("a successful call reads as one short line", () => {
		const row: ToolRow = {
			tool: "read",
			target: "src/app.tsx",
			dir: "/repo/apps/tui",
			ok: true,
			ms: 12,
		};
		const line = formatToolRow(row);
		expect(line.length).toBeLessThanOrEqual(WIDTH);
		expect(line).toContain("read");
		expect(line).toContain("ok");
	});

	test("the row fits 40 columns with a long path and a long error", () => {
		const row: ToolRow = {
			tool: "run_command",
			target: "bun test packages/everything/that/has/a/really/long/path/to/a/file.ts",
			dir: "/home/somebody/really/long/working/directory/for/a/benchmark/run",
			ok: false,
			ms: 1234,
			error: "the command exited 1 because something quite long and unhelpful happened",
		};
		const line = formatToolRow(row);
		expect(line.length).toBeLessThanOrEqual(WIDTH);
		expect(line).toContain("err");
	});

	test("it says how long the call took, in the unit a person reads", () => {
		expect(formatToolRow({ tool: "read", target: "a.ts", dir: "/r", ok: true, ms: 12 })).toContain(
			"12ms",
		);
		expect(
			formatToolRow({ tool: "read", target: "a.ts", dir: "/r", ok: true, ms: 1500 }),
		).toContain("1.5s");
	});

	test("a long target is shortened, and the end of it is kept", () => {
		const row: ToolRow = {
			tool: "read",
			target: "packages/deeply/nested/path/to/a/file/that/is/quite/long.ts",
			dir: "/r",
			ok: true,
			ms: 3,
		};
		const line = formatToolRow(row);
		expect(line.length).toBeLessThanOrEqual(WIDTH);
		// The leaf survives - that is what identifies the file. The head of the path
		// does not, and CANNOT: 40 columns leave about 17 after the tool, the status
		// and the time, and "that/is/quite/long.ts" alone is 20 characters.
		expect(line).toContain("long.ts");
		expect(line).not.toContain("packages/deeply");
	});

	test("a long directory is shortened from the left, so the leaf stays", () => {
		const row: ToolRow = {
			tool: "read",
			target: "a.ts",
			dir: "/home/somebody/really/long/working/directory/for/a/benchmark/run",
			ok: true,
			ms: 3,
		};
		const line = formatToolRow(row);
		expect(line.length).toBeLessThanOrEqual(WIDTH);
		expect(line).toContain("benchmark/run");
	});

	test("a failed call says so", () => {
		const line = formatToolRow({
			tool: "read",
			target: "a.ts",
			dir: "/r",
			ok: false,
			ms: 5,
			error: "no such file",
		});
		expect(line).toContain("err");
		expect(line).not.toContain(" ok ");
	});

	test("the row never grows with the size of the error", () => {
		const short = formatToolRow({
			tool: "x",
			target: "t",
			dir: "/d",
			ok: false,
			ms: 1,
			error: "e",
		});
		const long = formatToolRow({
			tool: "x",
			target: "t",
			dir: "/d",
			ok: false,
			ms: 1,
			error: "e".repeat(500),
		});
		expect(long.length).toBe(short.length);
		expect(long.length).toBeLessThanOrEqual(WIDTH);
	});
});
