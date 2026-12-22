/** Ctrl+U copies the last message with OSC 52, in the real App (#181). */
import { expect, test } from "bun:test";
import * as path from "node:path";
import { osc52 } from "../lib/mouse-wiring.js";
import { runAppHarness } from "./app-driver.js";
import { serveFakeModel } from "./fake-model.js";

const run = async (reply: string, first: string, cols = 160) => {
	const model = serveFakeModel(reply);
	try {
		return await runAppHarness(path.join(import.meta.dir, "copy-key.harness.tsx"), {
			...model.env,
			FAKE_REPLY: reply,
			FAKE_FIRST: first,
			COPY_COLS: String(cols),
			// Local copy commands stay out of the test; OSC 52 is the path under test.
			SSH_CONNECTION: "test",
			TMUX: "",
			STY: "",
		});
	} finally {
		model.stop();
	}
};

test("Ctrl+U sends the last message as base64 OSC 52 and says how many lines", async () => {
	const reply = "Copy me: ünïcode and all";
	const events = await run(reply, reply);
	expect(events.find((e) => e.phase === "error")).toBeUndefined();
	expect(events.find((e) => e.phase === "empty")?.ok).toBeTrue();
	const copied = events.find((e) => e.phase === "copied");
	expect(copied?.line).toBe("Copied 1 line (terminal may block)");
	const raw = String(copied?.raw);
	expect(raw).toContain(osc52(reply));
	expect(osc52(reply)).toBe(`\x1b]52;c;${Buffer.from(reply, "utf8").toString("base64")}\x07`);
}, 90000);

test("a message over the terminal's size limit is not sent, and the footer says so", async () => {
	const reply = "x".repeat(80_000);
	const events = await run(reply, "xxxxxxxxxx");
	expect(events.find((e) => e.phase === "error")).toBeUndefined();
	const copied = events.find((e) => e.phase === "copied");
	expect(copied?.line).toBe("Not copied: 1 line, too long");
	expect(String(copied?.raw)).not.toContain("\x1b]52;");
}, 90000);

// At 40 columns the footer line is drawn whole: the warning that the terminal may block
// the paste, and the reason a copy was refused, are never cut off (#184).
test("40 columns: the copied line keeps its warning, whole", async () => {
	const reply = "first line\nsecond line\nthird line";
	const events = await run(reply, "first line", 40);
	expect(events.find((e) => e.phase === "error")).toBeUndefined();
	const copied = events.find((e) => e.phase === "copied");
	expect(copied?.line).toBe("Copied 3 lines (terminal may block)");
	const row = String(copied?.row);
	expect(row).toContain("Copied 3 lines (terminal may block)");
	expect(row).not.toContain("\u2026");
	expect(row.length).toBeLessThanOrEqual(40);
}, 90000);

test("40 columns: the not-copied line keeps its reason, whole", async () => {
	// 1199 long lines and a short last one: the screen shows the end of a long reply, so the
	// harness waits for the last line.
	const reply = [
		...Array.from({ length: 1199 }, (_, i) => `${String(i).padStart(4, "0")} ${"y".repeat(75)}`),
		"end of reply",
	].join("\n");
	const events = await run(reply, "end of reply", 40);
	expect(events.find((e) => e.phase === "error")).toBeUndefined();
	const copied = events.find((e) => e.phase === "copied");
	expect(copied?.line).toBe("Not copied: 1200 lines, too long");
	const row = String(copied?.row);
	expect(row).toContain("Not copied: 1200 lines, too long");
	expect(row).not.toContain("\u2026");
	expect(row.length).toBeLessThanOrEqual(40);
	expect(String(copied?.raw)).not.toContain("\x1b]52;");
}, 90000);
