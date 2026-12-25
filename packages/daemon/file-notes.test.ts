/**
 * #79: two pool sessions in one folder. When A edits a file B read, B's next
 * turn starts with a note naming A and the line counts; a session that never
 * read the file gets nothing, and the note holds no file text.
 *
 * Each session keeps its real Agent; only chat() is swapped so a turn fires the
 * agent's own tool callbacks around a real file write. No model is called.
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { removeDir } from "../../tests/temp-dirs";
import { getUsageMonitor } from "../providers/usage-monitor";
import { FileNotes, NOTE_MAX_PATHS, SNAPSHOT_MAX_BYTES, lineDelta } from "./file-notes";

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
		const usage = getUsageMonitor();
		const record = usage.recordWithAttribution.bind(usage);
		const prompt: Record<string, number[]> = { A: [], B: [], C: [] };
		usage.recordWithAttribution = (r) => {
			prompt[r.sessionId ?? ""]?.push(r.promptTokens);
			return record(r);
		};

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
		// The note's tokens are counted, so the cell's daily cap sees them (F2).
		expect(prompt.B[1]).toBe(Math.ceil(note.length / 4));
		usage.recordWithAttribution = record;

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

	test("a session that ended is ignored by its late tool events, even under a reused id (F3)", async () => {
		writeFileSync(join(dir, "f3.ts"), "one\n");
		const pool = new AgentPool({ runtime: "ollama", model: "fake", workingDirectory: dir });
		const seen: Record<string, string[]> = { A: [], B: [], B2: [] };
		pool.createSession("A", "api");
		pool.createSession("B", "api");
		const planA = script(pool, "A", seen.A);
		const planB = script(pool, "B", seen.B);
		planB([{ tool: "read_file", path: "f3.ts" }]);
		await pool.chat("B", "read");
		// biome-ignore lint/suspicious/noExplicitAny: the old agent's own callbacks
		const oldEvents = (pool as any).sessions.get("B").agent.events;
		const late = {
			toolName: "read_file",
			toolCallId: "late",
			args: { path: "late.ts" },
			success: true,
			durationMs: 1,
		};
		pool.destroySession("B");
		oldEvents.onToolEnd(late);
		pool.createSession("B", "api");
		const planB2 = script(pool, "B", seen.B2);
		oldEvents.onToolEnd(late);
		// biome-ignore lint/suspicious/noExplicitAny: inspecting the pool's note map
		const notes = (pool as any).fileNotes;
		expect(notes.readers.has(join(dir, "late.ts"))).toBe(false);
		expect(notes.readers.has(join(dir, "f3.ts"))).toBe(false); // old B was its only reader

		// A watched write whose tool never ends leaves no file lines behind the turn.
		planB2([{ tool: "read_file", path: "f3.ts" }]);
		await pool.chat("B", "read again");
		// biome-ignore lint/suspicious/noExplicitAny: reaching the pool's real Agent
		const agentA = (pool as any).sessions.get("A").agent;
		agentA.chat = async () => {
			agentA.events.onToolStart({
				toolName: "edit_file",
				toolCallId: "cut",
				args: { path: "f3.ts" },
			});
			return "aborted mid-tool";
		};
		await pool.chat("A", "edit");
		expect(notes.before.size).toBe(0);
		planA([]);
		for (const id of ["A", "B"]) pool.destroySession(id);
		pool.shutdown();
	});

	test("a FIFO at a watched path does not stall the snapshot (F1)", () => {
		const work = mkdtempSync(join(tmpdir(), "file-note79-fifo-"));
		try {
			expect(Bun.spawnSync(["mkfifo", join(work, "x.txt")]).exitCode).toBe(0);
			const probe = join(work, "probe.ts");
			const mod = JSON.stringify(join(import.meta.dir, "file-notes.ts"));
			const w = JSON.stringify(work);
			writeFileSync(
				probe,
				`import { FileNotes } from ${mod};
const n = new FileNotes();
n.toolEnd("B", ${w}, "read_file", { path: "x.txt" }, "r", true);
n.toolStart("A", ${w}, "write_file", { path: "x.txt" }, "w");
n.toolEnd("A", ${w}, "write_file", { path: "x.txt" }, "w", true);
console.log(n.take("B"));
`,
			);
			// A blocked open() stops the whole event loop, so the probe runs in its own process.
			const r = Bun.spawnSync([process.execPath, probe], { timeout: 5000 });
			expect(r.exitCode).toBe(0);
			expect(r.stdout.toString()).toContain("x.txt: changed by session A (line counts not taken)");
		} finally {
			removeDir(work);
		}
	});

	test("an over-cap file or a symlink is noted without counts, and never read (F1)", () => {
		const work = mkdtempSync(join(tmpdir(), "file-note79-cap-"));
		try {
			writeFileSync(join(work, "big.txt"), "x\n".repeat(SNAPSHOT_MAX_BYTES / 2 + 8));
			writeFileSync(join(work, "real.txt"), "a\n");
			symlinkSync(join(work, "real.txt"), join(work, "link.txt"));
			const n = new FileNotes();
			for (const p of ["big.txt", "link.txt"]) {
				n.toolEnd("B", work, "read_file", { path: p }, "r", true);
				n.toolStart("A", work, "write_file", { path: p }, "w");
				n.toolEnd("A", work, "write_file", { path: p }, "w", true);
			}
			const note = n.take("B") ?? "";
			expect(note).toContain("big.txt: changed by session A (line counts not taken)");
			expect(note).toContain("link.txt: changed by session A (line counts not taken)");
		} finally {
			removeDir(work);
		}
	});

	test("a note lists at most NOTE_MAX_PATHS files and counts the rest (F2)", () => {
		const work = mkdtempSync(join(tmpdir(), "file-note79-many-"));
		try {
			const n = new FileNotes();
			const total = NOTE_MAX_PATHS + 5;
			for (let i = 0; i < total; i++) {
				const p = `f${i}.txt`;
				writeFileSync(join(work, p), "a\n");
				n.toolEnd("B", work, "read_file", { path: p }, "r", true);
				n.toolStart("A", work, "edit_file", { path: p }, `w${i}`);
				writeFileSync(join(work, p), "b\n");
				n.toolEnd("A", work, "edit_file", { path: p }, `w${i}`, true);
			}
			const lines = (n.take("B") ?? "").split("\n").slice(1);
			expect(lines.length).toBe(NOTE_MAX_PATHS + 1);
			expect(lines.at(-1)).toBe("- and 5 more files");
		} finally {
			removeDir(work);
		}
	});

	test("line counts compare lines, not positions", () => {
		expect(lineDelta(["a", "b", "c"], ["a", "x", "c", "d"])).toEqual({ added: 2, removed: 1 });
		expect(lineDelta([], ["a"])).toEqual({ added: 1, removed: 0 });
	});
});
