/**
 * While a turn waits for its first output, the compact monitor shows the
 * stage label and a live seconds count (#133). On a phone-width pane the label
 * stays whole and the count stays visible; only the words between them are cut.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { Writable } from "node:stream";
import { render } from "ink";
import React from "react";
import { waitLineParts, waitStatusLine } from "../../lib/first-output-wait.js";
import { ActivityMonitor, clearActivity } from "../ActivityMonitor";

// biome-ignore lint/suspicious/noControlCharactersInRegex: stripping ANSI escapes
const strip = (s: string) => s.replace(/\u001B\[[0-9;?]*[ -/]*[@-~]/g, "");
class FakeStdin extends EventEmitter {
	isTTY = true;
	setRawMode() {}
	setEncoding() {}
	ref() {}
	unref() {}
	read(): string | null {
		return null;
	}
}

async function frame(cols: number, waitLine: string): Promise<string[]> {
	let written = "";
	const out = new Writable({
		write(c, _e, cb) {
			written += c.toString();
			cb();
		},
	}) as Writable & { columns: number; rows: number };
	out.columns = cols;
	out.rows = 30;
	const app = render(
		<ActivityMonitor
			activeTool={null}
			stepCount={0}
			toolCount={0}
			processingStage="planning"
			waitLine={waitLine}
			showAnimations={false}
			compact
			contentWidth={cols - 2}
		/>,
		{
			stdin: new FakeStdin() as unknown as NodeJS.ReadStream,
			stdout: out as unknown as NodeJS.WriteStream,
			stderr: out as unknown as NodeJS.WriteStream,
			debug: true,
			exitOnCtrlC: false,
			patchConsole: false,
		},
	);
	await new Promise((r) => setTimeout(r, 100));
	app.unmount();
	// Debug mode writes each frame after the last: keep the last box only.
	const text = strip(written);
	return text
		.slice(text.lastIndexOf("┌"))
		.split("\n")
		.filter((l) => l.trim());
}

afterEach(() => clearActivity());

describe("ActivityMonitor waiting for the first output (#133)", () => {
	test("40 columns: THINKING… whole, and the seconds count visible", async () => {
		for (const loading of [null, true] as const) {
			const line = waitStatusLine("eight-1.0-q3:14b", 127, loading);
			const rows = await frame(40, line);
			const row = rows.find((r) => r.includes("THINKING")) ?? "";
			expect(row, rows.join("\n")).toContain("THINKING…");
			expect(row, rows.join("\n")).toContain("127 s");
			for (const r of rows) expect(r.length).toBeLessThanOrEqual(40);
		}
	});

	test("100 columns: the whole line shows", async () => {
		const rows = await frame(100, waitStatusLine("eight-1.0-q3:14b", 9, null));
		expect(rows.join("\n")).toContain("THINKING… waiting for eight-1.0-q3:14b, 9 s");
	});

	test("the count is split off whole; a line without one is all words", () => {
		expect(waitLineParts("waiting for qwen3:14b, 12 s")).toEqual({
			words: "waiting for qwen3:14b",
			count: ", 12 s",
		});
		expect(waitLineParts("waiting")).toEqual({ words: "waiting", count: "" });
	});
});
