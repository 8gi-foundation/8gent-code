/**
 * The one-row footer (mockup A, HUD system #3238). It holds what the person
 * sets (the ^Y mode, the permission mode) and the session, then the key
 * caps. These tests render the real BottomBar into fake 80x45 and 160x48
 * terminals and check height, content and the rules: nothing wraps, ^Y
 * stays visible, one home per fact, quiet states are not shown.
 */

import { describe, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { render } from "ink";
import { LIVE_VIEW_OPEN_NOTICE } from "../../lib/daemon-sessions.js";
import { copiedNotice, notCopiedNotice } from "../../lib/text-selection.js";
import { BottomBar } from "../BottomBar.js";
import {
	FOOTER_HINTS,
	FOOTER_SEPARATOR,
	type FooterSegment,
	buildFooterSegments,
	fitFooterHints,
	fitFooterNotice,
	fitFooterRow,
	fitFooterSegments,
	fmSegmentWidth,
	hintWidth,
	segmentsWidth,
} from "../StatusFooter.js";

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

const base: Props = {
	ready: 2,
	total: 3,
	user: "james",
	permissions: "ask",
	sessionTime: "8m 12s",
	mode: "Planning",
};

async function frame(cols: number, rows: number, props: Partial<Props> = {}): Promise<string[]> {
	const stdout = fakeStdout(cols, rows);
	const app = render(<BottomBar {...base} {...props} />, {
		stdout: stdout as unknown as NodeJS.WriteStream,
		debug: true,
		patchConsole: false,
		exitOnCtrlC: false,
	});
	await new Promise((r) => setTimeout(r, 30));
	app.unmount();
	// Below about 33 columns the row has neither the "mode" label nor the palette
	// cap, so fall back to the last frame that drew anything.
	const last =
		stdout.frames.filter((f) => f.includes("mode ") || f.includes("[^P]")).at(-1) ??
		stdout.frames.filter((f) => f.trim().length > 0).at(-1) ??
		"";
	return (
		last
			// biome-ignore lint/suspicious/noControlCharactersInRegex: strip ANSI
			.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "")
			.replace(/\n+$/, "")
			.split("\n")
	);
}

describe("BottomBar renders one footer row, hints included (#3130, #3238)", () => {
	test("160x48: one row, the status then the key caps, nothing wraps", async () => {
		const lines = await frame(160, 48, { ready: 3, total: 3, user: undefined });
		expect(lines.length).toBe(1);
		const row = lines[0] ?? "";
		// Nothing plays: no station segment, the row starts with the mode.
		expect(row.startsWith("mode Planning [^Y]")).toBe(true);
		for (const part of ["session 8m 12s", "[^P] palette", "[^X] plan", "[^C] quit"]) {
			expect(row).toContain(part);
		}
		expect(row.indexOf("[^P] palette")).toBeGreaterThan(row.indexOf("session 8m 12s"));
		expect(row.length).toBeLessThanOrEqual(159);
		expect(row).not.toContain("╭");
	});

	test("one home per fact: no model, tokens, branch or FM idle in the footer (#3238)", async () => {
		const row = (await frame(160, 48, { ready: 3, total: 3 }))[0] ?? "";
		for (const gone of ["model", "tokens", "branch", "8GENT FM", "idle", "agent pulse"]) {
			expect(row).not.toContain(gone);
		}
	});

	test("Ctrl+C is taught as quit, because it saves and quits (#3238)", () => {
		expect(FOOTER_HINTS).toContain("^C quit");
		expect(FOOTER_HINTS.some((h) => h.includes("clear"))).toBe(false);
	});

	test("80x45: one row with mode and the palette key cap", async () => {
		const lines = await frame(80, 45);
		expect(lines.length).toBe(1);
		const row = lines[0] ?? "";
		expect(row).toContain("mode Planning [^Y]");
		expect(row).toContain("[^P] palette");
		expect(row.length).toBeLessThanOrEqual(79);
	});

	test("short terminal: still one row", async () => {
		const lines = await frame(80, 30);
		expect(lines.length).toBe(1);
		expect(lines[0]).toContain("mode Planning [^Y]");
	});

	test("every width from 60 to 200 draws one row that fits, key caps whole or absent", async () => {
		for (const cols of [60, 72, 80, 100, 120, 140, 160, 200]) {
			const lines = await frame(cols, 48, { ready: 3, total: 3 });
			expect({ cols, rows: lines.length }).toEqual({ cols, rows: 1 });
			const row = lines[0] ?? "";
			expect(row.length).toBeLessThanOrEqual(cols - 1);
			const caps = [...row.matchAll(/\[([^\]]+)\] ([a-zA-Z]+)/g)].map((m) => `${m[1]} ${m[2]}`);
			for (const hint of caps) expect(FOOTER_HINTS as readonly string[]).toContain(hint);
		}
	});

	test("the mode segment follows ^Y", async () => {
		const row = (await frame(160, 48, { mode: "Debugging" }))[0] ?? "";
		expect(row).toContain("mode Debugging [^Y]");
	});

	test("ADHD mode is a segment only while on (it lived in the context rail, #3238)", async () => {
		expect((await frame(160, 48, { adhd: true }))[0]).toContain("adhd on");
		expect((await frame(160, 48, { adhd: false }))[0]).not.toContain("adhd");
	});

	test("durable is quiet while on, and a segment only when off (#318)", async () => {
		// On is the default every session runs in: drawing it on every screen is noise.
		expect((await frame(160, 48, { durable: true }))[0]).not.toContain("durable");
		// Off is the state a person must not miss: a killed turn is not written down.
		expect((await frame(160, 48, { durable: false }))[0]).toContain("durable off");
	});

	test("unknown values are not shown", async () => {
		const row = (await frame(160, 48, { total: 0, ready: 0, sessionTime: "—" }))[0] ?? "";
		expect(row).not.toContain("providers");
		expect(row).not.toContain("session");
		expect(row).not.toContain("—");
	});
});

describe("the System One judge is a footer segment, not a chat line (#3090)", () => {
	test("no segment while System One is off", async () => {
		const row = (await frame(160, 48))[0] ?? "";
		expect(row).not.toContain("judge");
	});

	test("loading and failed read as one word after 'judge'", () => {
		for (const judge of ["loading", "failed"] as const) {
			const seg = buildFooterSegments({ mode: "Planning", judge }).find((s) => s.key === "judge");
			expect(seg?.label).toBe("judge");
			expect(seg?.value).toBe(judge);
		}
	});

	test("failed is the look-here colour, like the Infinite permission mode", () => {
		const failed = buildFooterSegments({ mode: "Planning", judge: "failed" }).find(
			(s) => s.key === "judge",
		);
		const infinite = buildFooterSegments({ mode: "Planning", permissions: "infinite" }).find(
			(s) => s.key === "perm",
		);
		const loading = buildFooterSegments({ mode: "Planning", judge: "loading" }).find(
			(s) => s.key === "judge",
		);
		expect(failed?.color).toBe(infinite?.color);
		expect(loading?.color).not.toBe(infinite?.color);
	});

	test("80x45: loading and failed survive the squeeze; ready gives way", async () => {
		for (const judge of ["loading", "failed"] as const) {
			const row = (await frame(80, 45, { judge }))[0] ?? "";
			expect(row).toContain(`judge ${judge}`);
			expect(row).toContain("mode Planning [^Y]");
			expect(row.length).toBeLessThanOrEqual(79);
		}
		const ready = (await frame(80, 45, { judge: "ready" }))[0] ?? "";
		expect(ready).not.toContain("judge");
	});

	test("'judge ready' is the quiet state and is not shown (#3130)", async () => {
		const row = (await frame(160, 48, { judge: "ready", user: undefined }))[0] ?? "";
		expect(row).not.toContain("judge");
		expect(
			buildFooterSegments({ mode: "Planning", judge: "ready" }).some((s) => s.key === "judge"),
		).toBe(false);
	});
});

describe("footer segments", () => {
	test("the permission mode prints as a word, never as ?", () => {
		const seg = buildFooterSegments({ mode: "Planning", permissions: "infinite" }).find(
			(s) => s.key === "perm",
		);
		expect(seg?.value).toBe("Infinite");
	});

	test("the Infinite permission mode is kept as long as the mode", () => {
		const segs = buildFooterSegments({
			mode: "Planning",
			permissions: "infinite",
			sessionTime: "8m 12s",
			user: "james",
		});
		const kept = fitFooterSegments(segs, 40).map((s) => s.key);
		expect(kept).toContain("mode");
		expect(kept).toContain("perm");
	});

	test("fit keeps display order and drops the highest priority first", () => {
		const segs = buildFooterSegments({
			mode: "Planning",
			sessionTime: "1s",
			user: "u",
			adhd: true,
		});
		const all = fitFooterSegments(segs, 999).map((s) => s.key);
		expect(all).toEqual(["mode", "adhd", "user", "session"]);
		const some = fitFooterSegments(segs, 45).map((s) => s.key);
		expect(some).toEqual(["mode", "adhd", "session"]);
		expect(segmentsWidth(fitFooterSegments(segs, 45))).toBeLessThanOrEqual(45);
	});

	test("a leading station adds one separator before the first segment", () => {
		const segs = buildFooterSegments({ mode: "Planning" });
		expect(segmentsWidth(segs, true) - segmentsWidth(segs)).toBe(FOOTER_SEPARATOR.length);
	});

	test("mode is never dropped, even when nothing fits", () => {
		const kept = fitFooterSegments(
			buildFooterSegments({ mode: "Implementing", sessionTime: "1s" }),
			5,
		);
		expect(kept.map((s) => s.key)).toEqual(["mode"]);
	});

	test("the station segment narrows below 120 columns", () => {
		expect(fmSegmentWidth(160)).toBeGreaterThan(fmSegmentWidth(80));
	});
});

describe("quiet states leave the footer (#3130)", () => {
	test("Ask, the default, is not a segment; every other mode is", () => {
		const has = (permissions: string) =>
			buildFooterSegments({ mode: "Planning", permissions }).some(
				(s) => s.key === "perm" || s.key === "approval",
			);
		expect(has("ask")).toBe(false);
		for (const m of ["plan", "guarded", "infinite"]) expect(has(m)).toBe(true);
	});

	test("the OS login is not a segment; a signed-in name is", async () => {
		expect((await frame(160, 48, { user: undefined }))[0]).not.toContain("user");
		expect((await frame(160, 48, { user: "james", ready: 3, total: 3 }))[0]).toContain(
			"user james",
		);
	});

	test("providers show only when one is down", async () => {
		expect((await frame(160, 48, { ready: 3, total: 3 }))[0]).not.toContain("providers");
		expect((await frame(160, 48, { ready: 2, total: 3 }))[0]).toContain("providers 2/3");
	});

	test("the audit row: approval ask, judge ready and providers 3/3 are gone", async () => {
		const row =
			(await frame(160, 48, { ready: 3, total: 3, judge: "ready", user: undefined }))[0] ?? "";
		for (const quiet of ["approval", "judge", "providers"]) expect(row).not.toContain(quiet);
		expect(row).toContain("mode Planning [^Y]");
	});
});

describe("footer key caps (#3238)", () => {
	test("[^P] palette leads: at 80 columns it is the hint that stays", () => {
		expect(FOOTER_HINTS[0]).toBe("^P palette");
		expect(fitFooterHints(hintWidth("^P palette"))).toEqual(["^P palette"]);
	});

	test("most used first, whole or not at all", () => {
		const first = hintWidth(FOOTER_HINTS[0] ?? "");
		expect(fitFooterHints(0)).toEqual([]);
		expect(fitFooterHints(first - 1)).toEqual([]);
		expect(fitFooterHints(first)).toEqual([FOOTER_HINTS[0]]);
		expect(fitFooterHints(first + 2 + hintWidth(FOOTER_HINTS[1] ?? ""))).toEqual([
			FOOTER_HINTS[0],
			FOOTER_HINTS[1],
		]);
		expect(fitFooterHints(999)).toEqual([...FOOTER_HINTS]);
	});

	test("a cap is the key in brackets, then the verb", () => {
		expect(hintWidth("^X plan")).toBe("[^X] plan".length);
	});
});

describe("run_command without its OS sandbox is a footer segment (#4013)", () => {
	test("no segment when the sandbox applies", () => {
		expect(
			buildFooterSegments({ mode: "Planning" }).find((s) => s.key === "sandbox"),
		).toBeUndefined();
	});

	test("'sandbox off' with the reason, in the look-here colour", () => {
		const seg = buildFooterSegments({ mode: "Planning", sandboxOff: "EIGHT_SEATBELT=0" }).find(
			(s) => s.key === "sandbox",
		);
		const infinite = buildFooterSegments({ mode: "Planning", permissions: "infinite" }).find(
			(s) => s.key === "perm",
		);
		expect(seg?.label).toBe("sandbox");
		expect(seg?.value).toBe("off");
		expect(seg?.note).toBe("EIGHT_SEATBELT=0");
		expect(seg?.color).toBe(infinite?.color);
	});
});

describe("the sandbox segment never costs a hint (#4013, Windows parity)", () => {
	const all = buildFooterSegments({
		mode: "Planning",
		permissions: "ask",
		user: "someone",
		providersLive: 1,
		providersTotal: 2,
		sandboxOff: "unsupported OS",
	});
	const withoutSandbox = all.filter((s) => s.key !== "sandbox");
	const plain = (w: number) => {
		const segments = fitFooterSegments(withoutSandbox, w);
		const room = Math.max(0, w - segmentsWidth(segments) - 3);
		return fitFooterHints(
			room,
			segments.some((s) => s.key === "perm"),
		);
	};

	test("at every width, the row keeps every hint it would show with no sandbox segment", () => {
		for (let w = 40; w <= 220; w++) {
			const row = fitFooterRow(all, w);
			for (const hint of plain(w)) expect(row.hints).toContain(hint);
		}
	});

	test("[^C] quit shows wherever it shows without the segment", () => {
		for (let w = 40; w <= 220; w++) {
			if (plain(w).includes("^C quit")) expect(fitFooterRow(all, w).hints).toContain("^C quit");
		}
	});

	test("wide: the full reason; tighter: 'sandbox off' alone; tightest: 'sbx off', never dropped", () => {
		const shapes = new Set<string>();
		for (let w = 40; w <= 400; w++) {
			const seg = fitFooterRow(all, w).segments.find((s) => s.key === "sandbox");
			shapes.add(seg ? (seg.note ? "full" : seg.label === "sbx" ? "sbx" : "short") : "none");
		}
		expect([...shapes].sort()).toEqual(["full", "sbx", "short"]);
		const wide = fitFooterRow(all, 400).segments.find((s) => s.key === "sandbox");
		expect(wide?.note).toBe("unsupported OS");
		expect(wide?.value).toBe("off");
	});

	test("with the sandbox applied the row is exactly the plain fit", () => {
		for (const w of [80, 120, 160]) {
			const row = fitFooterRow(withoutSandbox, w);
			expect(row.segments).toEqual(fitFooterSegments(withoutSandbox, w));
			expect(row.hints).toEqual(plain(w));
		}
	});
});

describe("the palette cap is reserved at every width, the sandbox state below 60 (#4951)", () => {
	// The idle row on a phone: session time and providers used to fill the row
	// and leave the cap nothing, so it read "mode Planning [^Y] | sandbox off nested".
	const phone = (extra: Partial<Parameters<typeof buildFooterSegments>[0]> = {}) =>
		buildFooterSegments({
			mode: "Planning",
			permissions: "ask",
			sessionTime: "2s",
			providersLive: 2,
			providersTotal: 3,
			sandboxOff: "nested",
			...extra,
		});

	test("[^P] palette is in the row at every width from 38, with or without a sandbox segment", () => {
		const withSb = phone();
		const noSb = phone({ sandboxOff: undefined });
		for (let w = 38; w <= 220; w++) {
			expect(fitFooterRow(withSb, w).hints[0]).toBe("^P palette");
			expect(fitFooterRow(noSb, w).hints[0]).toBe("^P palette");
		}
	});

	test("below 60 columns the sandbox state is never dropped, only shortened", () => {
		const all = phone();
		for (let w = 38; w < 60; w++) {
			const seg = fitFooterRow(all, w).segments.find((s) => s.key === "sandbox");
			expect(seg, `sandbox at ${w}`).toBeDefined();
			expect(seg?.value).toBe("off");
		}
		expect(fitFooterRow(all, 50).segments.find((s) => s.key === "sandbox")?.note).toBeUndefined();
		expect(fitFooterRow(all, 39).segments.find((s) => s.key === "sandbox")?.label).toBe("sbx");
	});

	test("with a permission mode set, both survive a 51 column row", () => {
		const row = fitFooterRow(phone({ permissions: "plan" }), 51);
		expect(row.hints[0]).toBe("^P palette");
		expect(row.segments.some((s) => s.key === "sandbox")).toBe(true);
	});

	test("the real idle frame at 52 and 40 columns keeps the cap and the sandbox word", async () => {
		for (const cols of [52, 40]) {
			const row = (await frame(cols, 30, { sandboxOff: "nested", sessionTime: "2s" }))[0] ?? "";
			expect(row, `row at ${cols}`).toContain("[^P] palette");
			expect(row, `row at ${cols}`).toMatch(/(sandbox|sbx) off/);
			expect(row.length).toBeLessThanOrEqual(cols);
		}
	});
});

describe("the context meter segment (#4956)", () => {
	const ctx = { used: 31200, window: 128000, stale: false };
	const segs = (extra: Partial<Parameters<typeof buildFooterSegments>[0]> = {}) =>
		buildFooterSegments({ mode: "Planning", permissions: "ask", columns: 100, ctx, ...extra });

	test("percent, then used of window, in the muted colour while calm", () => {
		const seg = segs().find((s) => s.key === "ctx");
		expect(seg?.label).toBe("ctx");
		expect(seg?.value).toBe("24% 31.2k/128k");
		expect(seg?.bold).toBeFalsy();
	});

	test("warm at 70 percent, red and bold at 90, and they differ from calm", () => {
		const at = (used: number) => segs({ ctx: { ...ctx, used } }).find((s) => s.key === "ctx");
		const calm = at(31200)?.color;
		const warn = at(100000)?.color;
		const danger = at(120000);
		expect(warn).not.toBe(calm);
		expect(danger?.color).not.toBe(warn);
		expect(danger?.bold).toBe(true);
		expect(danger?.value).toContain("!");
	});

	test("right after a compaction it reads ? and never the old number", () => {
		const seg = segs({ ctx: { ...ctx, stale: true } }).find((s) => s.key === "ctx");
		expect(seg?.value).toBe("?/128k");
		expect(seg?.value).not.toContain("24");
	});

	test("no measurement yet: no segment", () => {
		expect(segs({ ctx: { ...ctx, used: null } }).some((s) => s.key === "ctx")).toBe(false);
		expect(segs({ ctx: undefined }).some((s) => s.key === "ctx")).toBe(false);
	});

	test("with the sandbox off and a palette cap, the meter shortens before anything vital goes (52 columns)", () => {
		const all = segs({ columns: 52, sandboxOff: "nested", sessionTime: "2s" });
		const row = fitFooterRow(all, 51);
		expect(row.hints[0]).toBe("^P palette");
		expect(row.segments.some((s) => s.key === "sandbox")).toBe(true);
		expect(row.segments.find((s) => s.key === "ctx")?.value).toBe("24%");
	});

	test("an unknown window: '(set in Settings)' never costs a key hint, at any width", () => {
		const unknown = { used: 6600, window: null, stale: false };
		for (const sandboxOff of [undefined, "nested"]) {
			for (let w = 38; w <= 220; w++) {
				const withWords = fitFooterRow(segs({ columns: w, sandboxOff, ctx: unknown }), w - 1);
				const stripped = segs({ columns: w, sandboxOff, ctx: unknown }).map((x) =>
					x.key === "ctx" ? { ...x, value: x.value.replace(" (set in Settings)", "") } : x,
				);
				const bare = fitFooterRow(stripped, w - 1);
				expect(withWords.hints.length).toBeGreaterThanOrEqual(bare.hints.length);
			}
		}
	});

	test("at 40 columns without a sandbox segment the meter and the cap both fit", () => {
		const row = fitFooterRow(segs({ columns: 40 }), 39);
		expect(row.hints[0]).toBe("^P palette");
		expect(row.segments.some((s) => s.key === "ctx")).toBe(true);
	});

	test("at every width from 38 the cap stays, and below 60 the sandbox stays", () => {
		for (const sandboxOff of [undefined, "nested"]) {
			for (let w = 38; w <= 220; w++) {
				const all = segs({
					columns: w + 1,
					sandboxOff,
					sessionTime: "2s",
					providersLive: 1,
					providersTotal: 2,
				});
				const row = fitFooterRow(all, w);
				expect(row.hints[0], `cap at ${w}`).toBe("^P palette");
				if (sandboxOff && w < 60) expect(row.segments.some((s) => s.key === "sandbox")).toBe(true);
			}
		}
	});

	test("rendered at 100x32: the footer row reads the meter after the mode", async () => {
		const row = (await frame(100, 32, { ctx }))[0] ?? "";
		expect(row).toContain("ctx 24% 31.2k/128k");
		expect(row).toContain("[^P] palette");
	});

	test("rendered at 52 and 40 columns with the sandbox off: cap and sandbox word stay", async () => {
		for (const cols of [52, 40]) {
			const row = (await frame(cols, 30, { ctx, sandboxOff: "nested" }))[0] ?? "";
			expect(row, `row at ${cols}`).toContain("[^P] palette");
			expect(row, `row at ${cols}`).toMatch(/(sandbox|sbx) off/);
			expect(row.length).toBeLessThanOrEqual(cols);
		}
		const row52 = (await frame(52, 30, { ctx, sandboxOff: "nested" }))[0] ?? "";
		expect(row52).toContain("ctx 24%");
	});
});

describe("the sandbox state is never dropped, at any width (#4953, 8SO ruling)", () => {
	const build = (meter: boolean, columns: number) =>
		buildFooterSegments({
			mode: "Planning",
			permissions: "ask",
			sessionTime: "2s",
			providersLive: 2,
			providersTotal: 3,
			sandboxOff: "nested",
			columns,
			...(meter ? { ctx: { used: 31200, window: 128000, stale: false } } : {}),
		});

	test("widths 38 to 220, meter on and off: the sandbox word and [^P] palette stay", () => {
		for (const meter of [false, true]) {
			for (let w = 38; w <= 220; w++) {
				const row = fitFooterRow(build(meter, w + 1), w);
				const sb = row.segments.find((s) => s.key === "sandbox");
				expect(sb, `sandbox at ${w}, meter ${meter}`).toBeDefined();
				expect(sb?.value).toBe("off");
				expect(row.hints[0], `cap at ${w}, meter ${meter}`).toBe("^P palette");
			}
		}
	});

	test("160 columns with the meter: the sandbox word and every hint the row had without the sandbox stay", () => {
		const row = fitFooterRow(build(true, 160), 159);
		expect(row.segments.some((s) => s.key === "sandbox")).toBe(true);
		expect(row.hints).toContain("^P palette");
		expect(row.hints).toContain("^C quit");
	});

	test("the meter outlives the low-priority segments: present at every width where it fits after shedding", () => {
		for (const used of [31200, 100000, 120000]) {
			const full = (w: number) =>
				buildFooterSegments({
					mode: "Planning",
					permissions: "ask",
					sessionTime: "8m 12s",
					providersLive: 1,
					providersTotal: 2,
					user: "someone",
					tokensPerSecond: 30,
					sandboxOff: "nested",
					columns: w + 1,
					ctx: { used, window: 128000, stale: false },
				});
			for (let w = 80; w <= 220; w++) {
				const all = full(w);
				const need = ["mode", "sandbox", "ctx"].map(
					(k) => all.find((x) => x.key === k) as FooterSegment,
				);
				// Mode, the sandbox in its full form, the meter, and the cap: the least a wide row holds.
				const minimal = segmentsWidth(need) + 3 + 15;
				const row = fitFooterRow(all, w);
				if (w >= minimal) {
					expect(
						row.segments.some((x) => x.key === "ctx"),
						`meter at ${w}, used ${used}`,
					).toBe(true);
				}
				expect(row.segments.some((x) => x.key === "sandbox")).toBe(true);
				expect(row.hints[0]).toBe("^P palette");
			}
		}
	});

	test("90 percent at 120 to 160 columns: rate, providers, user and session never outlast the meter", () => {
		for (let w = 120; w <= 160; w++) {
			const all = buildFooterSegments({
				mode: "Planning",
				permissions: "ask",
				sessionTime: "8m 12s",
				providersLive: 1,
				providersTotal: 2,
				user: "someone",
				tokensPerSecond: 30,
				sandboxOff: "nested",
				columns: w + 1,
				ctx: { used: 120000, window: 128000, stale: false },
			});
			const row = fitFooterRow(all, w);
			const keys = row.segments.map((x) => x.key);
			if (!keys.includes("ctx")) {
				for (const low of ["rate", "providers", "user", "session"]) {
					expect(keys, `${low} kept without the meter at ${w}`).not.toContain(low);
				}
			}
			expect(keys, `meter at ${w}`).toContain("ctx");
		}
	});

	test("the sandbox shrinks to 'sbx off' when it must, never to nothing", () => {
		const shapes = new Set<string>();
		for (let w = 38; w <= 400; w++) {
			const seg = fitFooterRow(build(true, w + 1), w).segments.find((s) => s.key === "sandbox");
			shapes.add(seg ? (seg.note ? "full" : seg.label === "sbx" ? "sbx" : "short") : "none");
		}
		expect([...shapes].sort()).toEqual(["full", "sbx", "short"]);
	});
});

describe("a gated turn shows one word at the right end of the bar (#4510)", () => {
	test("unverified and tests-claimed-not-run render last, in the warning colour", async () => {
		const warn = buildFooterSegments({ mode: "Planning", sandboxOff: "x" }).find(
			(x) => x.key === "sandbox",
		);
		for (const [v, word] of [
			["unverified", "unverified"],
			["tests_claimed_not_run", "tests-claimed-not-run"],
		] as const) {
			const segs = buildFooterSegments({ mode: "Planning", sessionTime: "8m", verification: v });
			expect(segs.at(-1)?.value).toBe(word);
			expect(segs.at(-1)?.color).toBe(warn?.color);
			const row = (await frame(160, 48, { verification: v }))[0] ?? "";
			expect(row).toContain(word);
			expect(row.indexOf(word)).toBeGreaterThan(row.indexOf("session 8m 12s"));
		}
	});

	test("verified and absent draw nothing", async () => {
		for (const v of [undefined, "verified"] as const) {
			expect(
				buildFooterSegments({ mode: "Planning", verification: v }).some(
					(x) => x.key === "verification",
				),
			).toBe(false);
			expect((await frame(160, 48, { verification: v }))[0] ?? "").not.toContain("verified");
		}
	});
});

describe("the word is held per tab (#4510)", () => {
	const byTab: Record<string, Props["verification"]> = { A: "unverified", B: undefined };
	test("a flagged turn on tab A is not drawn under tab B, and is back on A", async () => {
		expect((await frame(160, 48, { verification: byTab.B }))[0] ?? "").not.toContain("unverified");
		expect((await frame(160, 48, { verification: byTab.A }))[0] ?? "").toContain("unverified");
	});
	test("switching back to A shows A's word and B shows nothing", async () => {
		const row = async (tab: string) =>
			(await frame(160, 48, { verification: byTab[tab] }))[0] ?? "";
		expect(await row("A")).toContain("unverified");
		expect(await row("B")).not.toContain("unverified");
	});
});

describe("attached to the daemon is a footer chip while it holds (#4829)", () => {
	test("no segment when the TUI runs on its own", () => {
		expect(
			buildFooterSegments({ mode: "Planning" }).find((s) => s.key === "daemon"),
		).toBeUndefined();
		expect(
			buildFooterSegments({ mode: "Planning", daemonAttached: false }).find(
				(s) => s.key === "daemon",
			),
		).toBeUndefined();
	});

	test("'daemon attached' when linked, and it outlasts the quiet segments", () => {
		const segs = buildFooterSegments({ mode: "Planning", daemonAttached: true });
		const seg = segs.find((s) => s.key === "daemon");
		expect(seg?.label).toBe("daemon");
		expect(seg?.value).toBe("attached");
		expect(seg?.priority).toBeLessThan(
			buildFooterSegments({ mode: "Planning", sessionTime: "1m" }).find((s) => s.key === "session")!
				.priority,
		);
	});
});

describe("the unverified flag never pushes [^P] palette out at 48 columns and below (#4962)", () => {
	const build = (v: "unverified" | "tests_claimed_not_run", sandbox: boolean, columns: number) =>
		buildFooterSegments({
			mode: "Planning",
			permissions: "plan",
			sessionTime: "2s",
			providersLive: 2,
			providersTotal: 3,
			verification: v,
			columns,
			...(sandbox ? { sandboxOff: "nested" } : {}),
		});

	test("widths 38 to 220, flag on, sandbox on and off: the palette cap and a fitting row", () => {
		for (const v of ["unverified", "tests_claimed_not_run"] as const) {
			for (const sandbox of [false, true]) {
				for (let w = 38; w <= 220; w++) {
					const row = fitFooterRow(build(v, sandbox, w), w);
					expect(row.hints[0], `cap at ${w} ${v} sandbox ${sandbox}`).toBe("^P palette");
					expect(row.segments.some((s) => s.key === "verification")).toBe(true);
					if (sandbox) expect(row.segments.some((s) => s.key === "sandbox")).toBe(true);
					expect(segmentsWidth(row.segments) + hintWidth("^P palette") + 3).toBeLessThanOrEqual(w);
				}
			}
		}
	});

	test("at 80 columns and above the flag still reads in full", () => {
		for (let w = 80; w <= 220; w++) {
			const a = fitFooterRow(build("unverified", false, w), w);
			expect(a.segments.find((s) => s.key === "verification")?.value).toBe("unverified");
			const b = fitFooterRow(build("tests_claimed_not_run", true, w), w);
			expect(b.segments.find((s) => s.key === "verification")?.value).toBe("tests-claimed-not-run");
		}
	});

	test("the flag shortens before the mode label goes, and the glyph is the last form", () => {
		const flagAt = (w: number, v: "unverified" | "tests_claimed_not_run" = "unverified") =>
			fitFooterRow(build(v, true, w), w).segments.find((s) => s.key === "verification")?.value;
		expect(flagAt(48, "tests_claimed_not_run")).not.toBe("tests-claimed-not-run");
		const forms = new Set<string | undefined>();
		for (let w = 38; w < 80; w++) forms.add(flagAt(w));
		for (const f of forms) expect(["unverified", "unver.", "!"]).toContain(String(f));
	});

	test("at 39 columns the plan perm keeps its word beside the flag, and the cap holds", () => {
		// The perm outranks the flag's word (8SO on #264): the footer is the only
		// place the mode shows, so at 39 the flag is "!" and the perm reads "Plan",
		// its word without the key cap, which fits before the glyph is needed.
		const row = fitFooterRow(build("tests_claimed_not_run", false, 40), 39);
		expect(row.segments.find((s) => s.key === "perm")?.value).toBe("Plan");
		expect(row.segments.find((s) => s.key === "perm")?.hint).toBeUndefined();
		expect(row.segments.find((s) => s.key === "verification")?.value).toBe("!");
		expect(row.hints[0]).toBe("^P palette");
	});

	for (const cols of [48, 44, 40]) {
		test(`the real frame at ${cols} columns holds the cap, the flag and the width`, async () => {
			for (const verification of ["unverified", "tests_claimed_not_run"] as const) {
				for (const sandboxOff of [undefined, "nested"]) {
					const row = (await frame(cols, 30, { verification, sandboxOff }))[0] ?? "";
					expect(row, `row at ${cols}`).toContain("[^P] palette");
					expect(row.length).toBeLessThanOrEqual(cols);
					expect(row, `flag at ${cols}`).toMatch(/unver|no tests|!/);
					if (sandboxOff) expect(row).toMatch(/(sandbox|sbx) off/);
				}
			}
		});
	}
});

describe("the stop key while a turn runs (#4982)", () => {
	const stop = (d: Parameters<typeof buildFooterSegments>[0]) =>
		buildFooterSegments(d).find((s) => s.key === "stop");

	test("shown while a turn runs, absent when idle", () => {
		expect(stop({ mode: "Planning", turnRunning: true, columns: 160 })?.value).toBe("Esc stop");
		expect(stop({ mode: "Planning", turnRunning: false, columns: 160 })).toBeUndefined();
		expect(stop({ mode: "Planning", columns: 160 })).toBeUndefined();
	});

	test("on a phone-width row only once the turn is past 8 tool calls", () => {
		expect(
			stop({ mode: "Planning", turnRunning: true, columns: 48, turnCalls: 8 }),
		).toBeUndefined();
		expect(stop({ mode: "Planning", turnRunning: true, columns: 48, turnCalls: 9 })?.value).toBe(
			"Esc stop",
		);
	});
});

describe("the thinking chip never costs a key hint (#5040)", () => {
	const base = { mode: "Planning", sessionTime: "1:00", user: "jam" };
	const states: Array<Record<string, unknown>> = [
		{},
		{ permissions: "infinite" },
		{ permissions: "guarded", ctx: { used: 1200, window: 32000, stale: false } },
		{ sandboxOff: "no sandbox here" },
		{ turnRunning: true, turnCalls: 12, localChip: "92% local today" },
		{ verification: "unverified", permissions: "plan" },
	];
	type Data = Parameters<typeof buildFooterSegments>[0];

	test("at every width 38 to 220, with and without the chip, no hint is lost", () => {
		let withChipShown = 0;
		for (let w = 38; w <= 220; w++) {
			for (const dj of [false, true]) {
				for (const extra of states) {
					const data = { ...base, columns: w, ...extra } as Data;
					const plain = fitFooterRow(buildFooterSegments(data), w, false, dj);
					const chip = fitFooterRow(
						buildFooterSegments({ ...data, thinking: "auto" }),
						w,
						false,
						dj,
					);
					// Every hint the row has without the chip is still there with it.
					const lost = plain.hints.filter((h) => !chip.hints.includes(h));
					expect({ w, dj, extra, lost }).toEqual({ w, dj, extra, lost: [] });
					if (chip.segments.some((s) => s.key === "think")) withChipShown++;
				}
			}
		}
		expect(withChipShown).toBeGreaterThan(0);
	});

	test("a wide row carries the chip with the level", () => {
		const data = { ...base, columns: 220, thinking: "max" } as Data;
		const row = fitFooterRow(buildFooterSegments(data), 220);
		expect(row.segments.find((s) => s.key === "think")?.value).toBe("max");
	});
});

describe("the sandbox reason reads in full at 100 columns (design pass)", () => {
	test("a long reason keeps its words at 100, the mode label stays, no hint is lost", () => {
		for (const reason of ["nested", "unsupported OS", "EIGHT_SEATBELT=0"]) {
			const all = buildFooterSegments({
				mode: "Planning",
				permissions: "ask",
				sessionTime: "8m 12s",
				providersLive: 2,
				providersTotal: 3,
				user: "james",
				columns: 100,
				sandboxOff: reason,
			});
			const row = fitFooterRow(all, 100);
			const sb = row.segments.find((s) => s.key === "sandbox");
			expect(sb?.note, reason).toBe(reason);
			expect(row.segments.find((s) => s.key === "mode")?.label).toBe("mode");
			expect(row.hints[0]).toBe("^P palette");
			expect(row.hints.length).toBeGreaterThanOrEqual(2);
		}
	});

	test("at 59 columns and below the row is as before: reason shed, never the state", () => {
		for (let w = 38; w < 60; w++) {
			const row = fitFooterRow(
				buildFooterSegments({
					mode: "Planning",
					permissions: "ask",
					columns: w,
					sandboxOff: "unsupported OS",
				}),
				w,
			);
			expect(row.segments.some((s) => s.key === "sandbox")).toBe(true);
			expect(row.segments.find((s) => s.key === "sandbox")?.note).toBeUndefined();
		}
	});
});

describe("the perm segment never leaves the row unless the mode is Ask (8SO on #264)", () => {
	// The active tab carries no tag and the header no chip, so the footer is the
	// only place the focused tab's mode shows. Below 60 columns it shortens to
	// the mode's glyph; it never disappears.
	const GLYPH = { plan: "P", guarded: "G", infinite: "∞" } as const;
	const NAME = { plan: "Plan", guarded: "Guarded", infinite: "Infinite" } as const;
	const PERMS = ["plan", "guarded", "infinite"] as const;
	const WORK_MODES = ["Planning", "Researching", "Implementing", "Testing", "Debugging"] as const;
	/** Every permission mode name and glyph, ASCII form included. */
	const PERM_WORDS = ["Plan", "Ask", "Guarded", "Infinite", "P", "A", "G", "∞", "I"];
	/** Flag and sandbox are set apart, not only together: each alone takes its own path through the fit. */
	const STATES = [
		{ flag: false, sandbox: false },
		{ flag: true, sandbox: false },
		{ flag: false, sandbox: true },
		{ flag: true, sandbox: true },
	];
	const build = (
		perm: keyof typeof GLYPH,
		columns: number,
		state: (typeof STATES)[number],
		mode: (typeof WORK_MODES)[number] = "Planning",
	) =>
		buildFooterSegments({
			mode,
			permissions: perm,
			sessionTime: "2s",
			providersLive: 2,
			providersTotal: 3,
			columns,
			...(state.flag ? { verification: "unverified" as const } : {}),
			...(state.sandbox ? { sandboxOff: "nested" } : {}),
		});

	test("widths 20 to 220, all five work modes, flag on or off, sandbox on or off: the perm segment holds, whole", () => {
		for (const perm of PERMS) {
			for (const mode of WORK_MODES) {
				for (const state of STATES) {
					for (let w = 20; w <= 220; w++) {
						const at = `perm ${perm} mode ${mode} at ${w} flag ${state.flag} sandbox off ${state.sandbox}`;
						const row = fitFooterRow(build(perm, w, state, mode), w);
						const index = row.segments.findIndex((s) => s.key === "perm");
						const seg = row.segments[index];
						expect(seg, at).toBeDefined();
						// The perm segment ends inside the row, so Ink never cuts it: it is
						// the full name or the glyph, nothing in between.
						expect(segmentsWidth(row.segments.slice(0, index + 1)), at).toBeLessThanOrEqual(w);
						expect<string[]>([NAME[perm], GLYPH[perm]], at).toContain(seg?.value as string);
						if (w >= 60) expect(seg?.value, at).toBe(NAME[perm]);
						// The whole row fits, so nothing is cut anywhere. The one stated floor:
						// the flag and the sandbox state together need 23 columns.
						if (!(state.flag && state.sandbox && w < 23))
							expect(segmentsWidth(row.segments), at).toBeLessThanOrEqual(w);
						// The flag and the sandbox state never leave.
						expect(
							row.segments.some((s) => s.key === "verification"),
							at,
						).toBe(state.flag);
						expect(
							row.segments.some((s) => s.key === "sandbox"),
							at,
						).toBe(state.sandbox);
						// The work mode never leaves either, and a shortened word never reads
						// as a permission mode (8SO on #264): "Plan" beside "∞" would name
						// the wrong thing.
						const word = row.segments.find((s) => s.key === "mode")?.value;
						expect(word, at).toBeDefined();
						expect(PERM_WORDS, `mode "${word}" ${at}`).not.toContain(word as string);
						if (w < 38) continue;
						expect(row.hints[0], at).toBe("^P palette");
						expect(
							segmentsWidth(row.segments) + hintWidth("^P palette") + 3,
							at,
						).toBeLessThanOrEqual(w);
					}
				}
			}
		}
	});

	// The fitted segments are not the proof: Ink cuts a row that overflows, so
	// "perm Infi…" passed a segment check and still named nothing (8SO on #264).
	// So the grid below draws the real BottomBar: every permission mode, held
	// and not, every work mode, the sandbox on or off, the flag on or off, at
	// every width from 20 to 59.
	const ALL_PERMS = ["plan", "guarded", "infinite", "ask"] as const;
	const ALL_NAME = { ...NAME, ask: "Ask" } as const;
	const ALL_GLYPH = { ...GLYPH, ask: "A" } as const;
	/** The row with the flag and the sandbox state both: it needs this many columns to draw whole. */
	const FLAG_SANDBOX_FLOOR = 23;

	/** The perm modes a drawn row names: each segment that is a mode's name or glyph, whole. */
	const permsRead = (row: string): string[] => {
		const found: string[] = [];
		for (const piece of row.split(FOOTER_SEPARATOR.trim())) {
			// A segment ends at the gap before the hints.
			const text = (piece.trim().split(/\s{2,}/)[0] ?? "").replace(/^perm /, "");
			for (const perm of ALL_PERMS) {
				// A glyph stands alone; a name may carry its held note and key cap.
				if (text === ALL_GLYPH[perm] || text.split(" ")[0] === ALL_NAME[perm]) found.push(perm);
			}
		}
		return found;
	};

	for (const perm of ALL_PERMS) {
		for (const permHeld of [false, true]) {
			const shown = perm !== "ask" || permHeld;
			const title = shown
				? `names ${ALL_NAME[perm]}${permHeld ? " (held)" : ""}, whole`
				: "names no mode for Ask, and never draws as Infinite does";
			test(`the drawn row ${title}: 20 to 59 columns, five work modes, sandbox on or off, flag on or off`, async () => {
				const jobs: Array<{
					mode: (typeof WORK_MODES)[number];
					sandbox: boolean;
					flag: boolean;
					cols: number;
				}> = [];
				for (const mode of WORK_MODES)
					for (const sandbox of [false, true])
						for (const flag of [false, true])
							for (let cols = 20; cols < 60; cols++) jobs.push({ mode, sandbox, flag, cols });
				const draw = (p: (typeof ALL_PERMS)[number], held: boolean, j: (typeof jobs)[number]) =>
					frame(j.cols, 30, {
						permissions: p,
						permHeld: held,
						mode: j.mode,
						sessionTime: "2s",
						...(j.sandbox ? { sandboxOff: "nested" } : {}),
						...(j.flag ? { verification: "unverified" as const } : {}),
					});
				const wrong: string[] = [];
				for (let i = 0; i < jobs.length; i += 100) {
					await Promise.all(
						jobs.slice(i, i + 100).map(async (j) => {
							const lines = await draw(perm, permHeld, j);
							const row = lines[0] ?? "";
							const at = `${j.mode}, sandbox ${j.sandbox ? "off" : "on"}, flag ${j.flag ? "on" : "off"}, ${j.cols} columns: "${row}"`;
							if (lines.length !== 1) wrong.push(`more than one row: ${at}`);
							if (row.length > j.cols) wrong.push(`wider than the pane: ${at}`);
							// The mode's own name or glyph is a whole segment, and no other
							// mode's is. A glyph with an ellipsis stuck to it ("P…") is not whole.
							const read = permsRead(row);
							if (read.join() !== (shown ? perm : "")) wrong.push(`reads "${read.join()}": ${at}`);
							// Nothing is cut, with one stated exception: the flag and the sandbox
							// state together need 23 columns, so below that the tail of "sbx off"
							// is what Ink cuts. The glyph and the flag stay whole even there.
							const tight = j.sandbox && j.flag && j.cols < FLAG_SANDBOX_FLOOR;
							if (!tight && row.includes("\u2026")) wrong.push(`cut: ${at}`);
							if (tight && !/! │ sbx/.test(row)) wrong.push(`flag or sandbox gone: ${at}`);
							if (j.sandbox && !tight && !/(sbx|sandbox) off/.test(row))
								wrong.push(`sandbox state not whole: ${at}`);
							if (j.flag && !/unverified|unver\.|!/.test(row)) wrong.push(`flag gone: ${at}`);
							// Ask is the row with no perm segment, so no other mode may draw the same.
							if (perm === "infinite" && !permHeld) {
								const ask = (await draw("ask", false, j))[0] ?? "";
								if (ask === row) wrong.push(`same as the Ask row: ${at}`);
							}
						}),
					);
				}
				expect(wrong.slice(0, 12), `${wrong.length} of ${jobs.length} rows wrong`).toEqual([]);
			}, 240_000);
		}
	}

	test("Ask alone still shows no perm segment, even when crowded", () => {
		const row = fitFooterRow(
			buildFooterSegments({
				mode: "Planning",
				permissions: "ask",
				verification: "unverified",
				sandboxOff: "nested",
				columns: 40,
			}),
			40,
		);
		expect(row.segments.some((s) => s.key === "perm")).toBe(false);
	});

	test("the real frame at 40 columns reads the mode word, Infinite, not the glyph", async () => {
		// Below 60 columns the perm segment drops its key cap and keeps its word
		// before it falls back to the glyph: at 40 columns "Infinite" fits.
		const row = (await frame(40, 30, { permissions: "infinite" }))[0] ?? "";
		expect(row, "row at 40").toContain("Infinite");
		expect(row).not.toContain("\u221e");
		expect(row).not.toContain("\u21e7Tab");
		expect(row).toContain("[^P] palette");
		expect(row.length).toBeLessThanOrEqual(40);
	});

	test("at 40 columns every permission mode reads its word, whole", () => {
		for (const perm of PERMS) {
			const row = fitFooterRow(build(perm, 40, { flag: false, sandbox: false }), 40);
			const seg = row.segments.find((s) => s.key === "perm");
			expect(seg?.value, perm).toBe(NAME[perm]);
			expect(seg?.hint, perm).toBeUndefined();
			expect(row.hints[0], perm).toBe("^P palette");
		}
	});

	for (const cols of [40, 59]) {
		test(`the real frame at ${cols} columns with the flag and sandbox off still names Infinite`, async () => {
			const row =
				(
					await frame(cols, 30, {
						permissions: "infinite",
						verification: "unverified",
						sandboxOff: "nested",
					})
				)[0] ?? "";
			expect(row, `row at ${cols}`).toMatch(/∞|Infinite/);
			expect(row).toMatch(/(sandbox|sbx) off/);
			expect(row).toContain("[^P] palette");
			expect(row.length).toBeLessThanOrEqual(cols);
		});
	}

	/** The notices the app really shows, from the functions and constant it uses: never typed copies. */
	const NOTICES = [copiedNotice(22), notCopiedNotice(80_000), LIVE_VIEW_OPEN_NOTICE];
	/** True when the drawn row has the mode's word as a whole segment, not only inside "Planning". */
	const namesWord = (row: string, perm: (typeof PERMS)[number]) =>
		new RegExp(`(?:^|\\s)${NAME[perm]}(?:\\s|$)`).test(row);

	test("at 40 columns the perm word stays beside the copy line (8DO on #264)", async () => {
		// The header chip (#266) is not in, so with the copy line in the hint
		// slot the footer is still the only place that names the mode.
		const notice = copiedNotice(22);
		for (const perm of PERMS) {
			const row = (await frame(40, 30, { permissions: perm, notice }))[0] ?? "";
			expect(row, perm).toContain(notice);
			expect(permsRead(row), `${perm}: "${row}"`).toEqual([perm]);
			expect(namesWord(row, perm), `${perm}: "${row}"`).toBe(true);
			expect(row.length, perm).toBeLessThanOrEqual(40);
		}
	});

	test("at 40 columns beside the live view line, Plan reads as its word, not P (8DO on #264)", async () => {
		const row =
			(await frame(40, 30, { permissions: "plan", notice: LIVE_VIEW_OPEN_NOTICE }))[0] ?? "";
		expect(row).toContain(LIVE_VIEW_OPEN_NOTICE);
		expect(permsRead(row), `"${row}"`).toEqual(["plan"]);
		expect(namesWord(row, "plan"), `"${row}"`).toBe(true);
	});

	test("beside any notice, 24 to 160 columns: the perm stays, the row fits, and the word shows wherever it fits", () => {
		const wrong: string[] = [];
		for (const perm of PERMS)
			for (const state of STATES)
				for (const notice of NOTICES)
					for (let w = 24; w <= 160; w++) {
						const fit = fitFooterNotice(build(perm, w, state), w, notice);
						const at = `${perm}, flag ${state.flag}, sandbox ${state.sandbox}, ${w} columns, "${fit.text}"`;
						const seg = fit.segments.find((s) => s.key === "perm");
						if (!seg) wrong.push(`no perm: ${at}`);
						if (segmentsWidth(fit.segments) + fit.text.length + 1 > w)
							wrong.push(`too wide: ${at}`);
						// The word alone, with the hint gap (3), fits beside the notice as drawn:
						// the glyph is the last resort, never the answer when the word fits.
						if (NAME[perm].length + 3 + fit.text.length <= w && seg?.value !== NAME[perm])
							wrong.push(`glyph where the word fits: ${at}, perm "${seg?.value}"`);
					}
		expect(wrong.slice(0, 12), `${wrong.length} wrong`).toEqual([]);
	});
});
