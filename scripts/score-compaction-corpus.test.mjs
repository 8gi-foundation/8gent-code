import { afterAll, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { estimateTokens, readSessions } from "./score-compaction-corpus.mjs";

function fixture() {
	const dir = mkdtempSync(join(tmpdir(), "sessions-"));
	writeFileSync(
		join(dir, "session_a.jsonl"),
		[
			JSON.stringify({
				type: "session_start",
				meta: { sessionId: "session_a" },
			}),
			JSON.stringify({
				type: "user_message",
				message: { role: "user", content: "read each file under src" },
			}),
			JSON.stringify({
				type: "assistant_message",
				message: { role: "assistant", content: [{ text: "read src/a.ts" }, { text: "read src/b.ts" }] },
			}),
		].join("\n"),
	);
	// A session with no messages at all: it must not become a row.
	writeFileSync(join(dir, "session_b.jsonl"), JSON.stringify({ type: "session_start" }));
	// A malformed line must not stop the reader.
	writeFileSync(
		join(dir, "session_c.jsonl"),
		["{not json", JSON.stringify({ type: "user_message", message: { role: "user", content: "hi" } })].join("\n"),
	);
	return dir;
}

describe("the session corpus", () => {
	const dir = fixture();
	afterAll(() => rmSync(dir, { recursive: true, force: true }));

	it("reads the messages of the sessions that have any", () => {
		const sessions = readSessions(dir);
		expect(sessions.length).toBe(2);
		const ids = sessions.map((s) => s.id).sort();
		expect(ids).toEqual(["session_a", "session_c"]);
	});

	it("joins the parts of a message that is not a string", () => {
		const sessions = readSessions(dir);
		const a = sessions.find((s) => s.id === "session_a");
		expect(a?.messages.length).toBe(2);
		expect(a?.messages[1].content).toBe("read src/a.ts read src/b.ts");
	});

	it("counts the tokens the harness's way", () => {
		// Four characters per token, plus four per message.
		expect(estimateTokens([{ role: "user", content: "12345678" }])).toBe(6);
		expect(estimateTokens([])).toBe(0);
	});

	it("finds nothing when there are no sessions", () => {
		expect(readSessions(join(dir, "no-such-dir"))).toEqual([]);
	});
});
