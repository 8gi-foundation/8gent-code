/**
 * #79: two pool sessions in one folder. When A edits a file B read, B's next
 * turn starts with a note naming A and the line counts; a session that never
 * read the file gets nothing, and the note holds no file text.
 *
 * Each session keeps its real Agent; only chat() is swapped so a turn fires the
 * agent's own tool callbacks around a real file write. No model is called.
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { removeDir } from "../../tests/temp-dirs";
import { lineDelta } from "./file-notes";

const KEYS = ["EIGHT_DATA_DIR", "HOME"] as const;
const saved: Record<string, string | undefined> = {};
let dir: string;
let home: string;
let AgentPool: typeof import("./agent-pool").AgentPool;

beforeAll(async () => {
	for (const k of KEYS) saved[k] = process.env[k];
	dir = mkdtempSync(join(tmpdir(), "file-note79-"));
	process.env.EIGHT_DATA_DIR = dir;
	home = mkdtempSync(join(tmpdir(), "file-note79-home-"));
	process.env.HOME = home;
	({ AgentPool } = await import("./agent-pool"));
});

afterAll(() => {
	for (const k of KEYS) {
		if (saved[k] === undefined) delete process.env[k];
		else process.env[k] = saved[k];
	}
	removeDir(dir);
	removeDir(home);
});

type Step = { tool: string; path: string; write?: string };

/** Swap a session's chat() for one that runs `steps` through its real tool callbacks and logs what the model was sent. */
// biome-ignore lint/suspicious/noExplicitAny: reaching the pool's real Agent
function script(pool: any, id: string, seen: string[]): (steps: Step[]) => void {
	const agent = pool.sessions.get(id).agent;
	let next: Step[] = [];
	agent.chat = async (text: string) => {
		seen.push(text);
		for (const [i, s] of next.entries()) {
			const ev = { toolName: s.tool, toolCallId: `${id}-${i}`, args: { path: s.path } };
			agent.events.onToolStart?.(ev);
			if (s.write !== undefined) writeFileSync(join(dir, s.path), s.write);
			agent.events.onToolEnd?.({ ...ev, success: true, durationMs: 1 });
		}
		next = [];
		return "ok";
	};
	return (steps) => {
		next = steps;
	};
}

describe("cross-session file note (#79)", () => {
	test("A edits a file B read: B's next turn carries the note, C gets nothing, no file text", async () => {
		const SECRET = "const token = 'only-in-the-file';";
		writeFileSync(join(dir, "shared.ts"), `line one\nline two\n${SECRET}\n`);
		const pool = new AgentPool({ runtime: "ollama", model: "fake", workingDirectory: dir });
		const seen: Record<string, string[]> = { A: [], B: [], C: [] };
		const plan: Record<string, (s: Step[]) => void> = {};
		for (const id of ["A", "B", "C"]) {
			pool.createSession(id, "api");
			plan[id] = script(pool, id, seen[id]);
		}

		plan.B([{ tool: "read_file", path: "shared.ts" }]);
		await pool.chat("B", "look at shared.ts");
		plan.C([{ tool: "read_file", path: "other.ts" }]);
		await pool.chat("C", "look at other.ts");
		plan.A([
			{ tool: "read_file", path: "shared.ts" },
			{ tool: "edit_file", path: "shared.ts", write: `line one\nline 2\nline three\n${SECRET}\n` },
		]);
		await pool.chat("A", "edit shared.ts");

		await pool.chat("B", "carry on");
		await pool.chat("C", "carry on");
		await pool.chat("A", "carry on");

		const note = seen.B[1];
		expect(note).toContain("[file note]");
		expect(note).toContain(join(dir, "shared.ts"));
		expect(note).toContain("session A");
		expect(note).toContain("(+2 -1 lines)");
		expect(note.endsWith("\n\ncarry on")).toBe(true);
		expect(note).not.toContain(SECRET);
		expect(note).not.toContain("line three");
		expect(readFileSync(join(dir, "shared.ts"), "utf8")).toContain(SECRET);

		// C never read it, and the writer is not told about its own edit.
		expect(seen.C[1]).toBe("carry on");
		expect(seen.A[1]).toBe("carry on");
		// The note is delivered once.
		await pool.chat("B", "again");
		expect(seen.B[2]).toBe("again");

		// An ended reader is forgotten: a later write queues nothing for it.
		pool.destroySession("B");
		// biome-ignore lint/suspicious/noExplicitAny: inspecting the pool's note map
		expect((pool as any).fileNotes.readers.get(join(dir, "shared.ts")).has("B")).toBe(false);
		for (const id of ["A", "C"]) pool.destroySession(id);
		pool.shutdown();
	});

	test("line counts compare lines, not positions", () => {
		expect(lineDelta(["a", "b", "c"], ["a", "x", "c", "d"])).toEqual({ added: 2, removed: 1 });
		expect(lineDelta([], ["a"])).toEqual({ added: 1, removed: 0 });
	});
});
