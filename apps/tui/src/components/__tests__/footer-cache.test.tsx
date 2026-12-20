/**
 * The prompt-cache chip in the footer (#78, 8DO hold on PR 80). These render
 * the real BottomBar into fake 40, 80, 100 and 120 column terminals with a
 * realistic row (mode, perm, think, ctx meter, local chip, rate, session):
 * - a miss reads "cache miss" from 80 columns up and never empties the row:
 *   the think chip and the context meter stay where they were without it;
 * - a hit is "cache 99%" and costs nothing that was there without it;
 * - a call the provider gave no counts for draws nothing.
 */

import { describe, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { render } from "ink";
import type { CacheTurn } from "../../../../../packages/ai/prompt-cache.js";
import { BottomBar } from "../BottomBar.js";

function fakeStdout(cols: number, rows: number) {
	const out = new EventEmitter() as EventEmitter & {
		columns: number;
		rows: number;
		isTTY: boolean;
		frames: string[];
		write: (s: string) => boolean;
	};
	out.columns = cols;
	out.rows = rows;
	out.isTTY = false;
	out.frames = [];
	out.write = (s: string) => {
		out.frames.push(s);
		return true;
	};
	return out;
}

type Props = Parameters<typeof BottomBar>[0];

const row: Props = {
	ready: 2,
	total: 3,
	permissions: "guarded",
	sessionTime: "8m 12s",
	mode: "Planning",
	thinking: "auto",
	ctx: { used: 11800, window: 32800, stale: false },
	localChip: "100% local today",
	tokensPerSecond: 12,
};

async function footer(
	cols: number,
	cache?: CacheTurn,
	ctx: Props["ctx"] = row.ctx,
): Promise<string> {
	const stdout = fakeStdout(cols, 30);
	const app = render(<BottomBar {...row} ctx={ctx} cache={cache} />, {
		stdout: stdout as unknown as NodeJS.WriteStream,
		debug: true,
		patchConsole: false,
		exitOnCtrlC: false,
	});
	await new Promise((r) => setTimeout(r, 30));
	app.unmount();
	const last = stdout.frames.filter((f) => f.includes("mode ")).at(-1) ?? "";
	// biome-ignore lint/suspicious/noControlCharactersInRegex: strip ANSI
	return last.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "").split("\n")[0] ?? "";
}

// The longest realistic miss: its run line is 80 characters.
const miss: CacheTurn = {
	reading: { cached: 412, fresh: 118504 },
	miss: true,
	cause: "history rewritten (compaction)",
};
const hit: CacheTurn = { reading: { cached: 11831, fresh: 14 }, miss: false };
const notReported: CacheTurn = { reading: null, miss: false };

const kept = (r: string) => ({ think: r.includes("think auto"), ctx: r.includes("ctx 36%") });

describe("the cache chip is a short form that never empties the footer (#78)", () => {
	test("a miss reads 'cache miss' at 80, 100 and 120 columns, with no counts or cause", async () => {
		for (const cols of [80, 100, 120]) {
			const r = await footer(cols, miss);
			expect(r, `row at ${cols}`).toContain("cache miss");
			expect(r, `row at ${cols}`).not.toContain("compaction");
			expect(r, `row at ${cols}`).not.toContain("118,504");
			expect(r.length, `row at ${cols}`).toBeLessThanOrEqual(cols);
		}
	});

	test("from 100 columns a miss keeps the think chip and the context meter wherever they showed without it", async () => {
		for (const cols of [100, 120]) {
			const without = kept(await footer(cols));
			const withMiss = kept(await footer(cols, miss));
			if (without.think) expect(withMiss.think, `think at ${cols}`).toBe(true);
			if (without.ctx) expect(withMiss.ctx, `ctx at ${cols}`).toBe(true);
		}
		// The widths where they were lost at feedb5a9.
		expect(kept(await footer(100, miss)).think).toBe(true);
		expect(kept(await footer(120, miss))).toEqual({ think: true, ctx: true });
	});

	test("at 80 columns the miss takes the think chip's place, and the row is never hollow", async () => {
		// mode, perm, think and "cache miss" with [^P] palette need 83 columns: one must
		// give, and the miss is the one that explains a slow turn. Nothing else goes.
		const r = await footer(80, miss);
		expect(r).toContain("mode Planning");
		expect(r).toContain("perm Guarded");
		expect(r).toContain("cache miss");
		expect(r).toContain("[^P] palette");
	});

	test("a warn or danger context meter survives a miss at 80 and 100 columns (8DO H4)", async () => {
		// 79% is warn, 93% is danger: both put the meter at priority 1, and a miss
		// must yield to it rather than tie with it.
		const window = 32800;
		for (const [pct, text] of [
			[79, "ctx 79%"],
			[93, "ctx 93%!"],
		] as const) {
			const ctx = { used: Math.round((window * pct) / 100), window, stale: false };
			for (const cols of [80, 100]) {
				const r = await footer(cols, miss, ctx);
				expect(r, `ctx ${pct}% at ${cols}`).toContain(text);
				expect(r.length, `ctx ${pct}% at ${cols}`).toBeLessThanOrEqual(cols);
			}
		}
	});

	test("at 40 columns the mode and perm stay and the row fits", async () => {
		const r = await footer(40, miss);
		expect(r).toContain("mode Planning");
		expect(r).toContain("perm Guarded");
		expect(r.length).toBeLessThanOrEqual(40);
	});

	test("a hit is 'cache 100%' style, muted, and drops before anything that showed without it", async () => {
		for (const cols of [40, 80, 100, 120]) {
			const r = await footer(cols, hit);
			expect(r, `row at ${cols}`).not.toContain("cached");
			const without = kept(await footer(cols));
			if (without.think) expect(kept(r).think, `think at ${cols}`).toBe(true);
			if (without.ctx) expect(kept(r).ctx, `ctx at ${cols}`).toBe(true);
		}
		const wide = await footer(200, hit);
		expect(wide).toContain("cache 100%");
	});

	test("'not reported' draws nothing: the row is the row with no reading", async () => {
		for (const cols of [40, 80, 100, 120, 200]) {
			const r = await footer(cols, notReported);
			expect(r, `row at ${cols}`).not.toContain("cache");
			expect(r, `row at ${cols}`).toBe(await footer(cols));
		}
	});
});
