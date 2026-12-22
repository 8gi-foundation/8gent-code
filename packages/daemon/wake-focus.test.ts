/**
 * Focus block (8gi-ops#415): while `focusUntil` is in the future the wake router holds every
 * event that is not on the owner's `focusUrgent` list and releases them as one batch when the
 * block ends. Fake timers drive the clock; the router reads the same clock through `now`.
 */
import { afterEach, beforeEach, expect, jest, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { OBSERVED_LOG } from "./telegram-bridge";
import {
	DEFAULT_WAKE_SETTINGS,
	type Notice,
	type WakeEvent,
	WakeRouter,
	type WakeSettings,
} from "./wake-router";
import { noticeText, readWakeSettings, startWakeRouter } from "./wake-wiring";

const SEC = 1_000;
const MIN = 60 * SEC;
const HOUR = 60 * MIN;
/** Local times, so quiet hours (local HH:MM) line up whatever the host's zone. */
const at = (h: number, m = 0) => new Date(2026, 11, 22, h, m).getTime();

let dir: string;
beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "wake-focus-"));
	jest.useFakeTimers();
	jest.setSystemTime(at(14));
});
afterEach(() => {
	jest.useRealTimers();
	rmSync(dir, { recursive: true, force: true });
});

const ev = (
	dedupeKey: string,
	priority: WakeEvent["priority"] = "normal",
	source: WakeEvent["source"] = "telegram-other",
): WakeEvent => ({
	source,
	priority,
	dedupeKey,
	origin: source,
	payloadPath: join(dir, "wake", `${dedupeKey.replace(/\W/g, "_")}.txt`),
	at: Date.now(),
});

function make(over: Record<string, unknown>) {
	const s: Record<string, unknown> = { ...over };
	const spoken: Notice[] = [];
	const r = new WakeRouter({
		settings: () => ({ ...DEFAULT_WAKE_SETTINGS, ...s }) as WakeSettings,
		digestDir: join(dir, "digest"),
		speak: (n) => {
			spoken.push(n);
		},
		now: () => Date.now(),
	});
	return { r, s, spoken };
}

/** Let the router's promise chains run (timer -> pump -> batch -> hold -> release). */
const settle = async () => {
	for (let i = 0; i < 20; i++) await Promise.resolve();
};
/** Move the clock forward one second at a time, so timers armed by a fired timer also fire. */
async function advance(ms: number) {
	for (let left = ms; left > 0; left -= SEC) {
		jest.advanceTimersByTime(Math.min(SEC, left));
		await settle();
	}
}
const keys = (n: Notice) => (n.items ?? []).map((i) => i.event.dedupeKey).sort();

test("three events during a block: zero during it, one batch after it", async () => {
	const { r, spoken } = make({ focusUntil: at(15) });
	await r.submit(ev("telegram-other:1"));
	await r.submit(ev("cron:error:ci", "urgent", "cron"));
	await r.submit(ev("task:done", "low", "task"));

	await advance(HOUR - 2 * SEC);
	expect(spoken).toHaveLength(0);

	await advance(3 * SEC);
	expect(spoken).toHaveLength(1);
	expect(spoken[0].kind).toBe("action");
	expect(spoken[0].count).toBe(3);
	expect(keys(spoken[0])).toEqual(["cron:error:ci", "task:done", "telegram-other:1"]);
	const text = noticeText(spoken[0]).split("\n");
	expect(text[0]).toBe("3 held during your focus block");
	expect(text).toHaveLength(4);

	// Released once: nothing more arrives later.
	await advance(2 * MIN);
	expect(spoken).toHaveLength(1);
});

test("an event on the owner's urgent list passes through during the block", async () => {
	const { r, spoken } = make({
		focusUntil: new Date(at(15)).toISOString(),
		focusUrgent: ["telegram-other:partner"],
	});
	await r.submit(ev("telegram-other:partner")); // normal priority, but the owner named it
	await r.submit(ev("telegram-other:someone"));

	await advance(10 * SEC);
	expect(spoken).toHaveLength(1);
	expect(spoken[0].kind).toBe("action");
	expect(spoken[0].event.dedupeKey).toBe("telegram-other:partner");

	await advance(HOUR);
	expect(spoken).toHaveLength(2);
	expect(spoken[1].count).toBe(1);
	expect(keys(spoken[1])).toEqual(["telegram-other:someone"]);
});

test("no focus block (absent, or already past) leaves the router as it was", async () => {
	for (const focus of [{}, { focusUntil: at(13) }, { focusUntil: null, focusUrgent: ["cron"] }]) {
		const { r, spoken } = make(focus);
		await r.submit(ev("telegram-other:x")); // normal: the digest (off here), never spoken
		await r.submit(ev("cron:error:y", "urgent", "cron")); // urgent: spoken at once
		await advance(6 * SEC);
		expect(spoken).toHaveLength(1);
		expect(spoken[0].event.dedupeKey).toBe("cron:error:y");
		expect(spoken[0].items).toBeUndefined();
	}
	// Quiet hours alone still release held events one notice each, with no focus header.
	jest.setSystemTime(at(23));
	const { r, spoken } = make({ quietHours: { start: "22:00", end: "07:00" } });
	await r.submit(ev("cron:error:a", "urgent", "cron"));
	await r.submit(ev("cron:error:b", "urgent", "cron"));
	await advance(8 * HOUR + 2 * SEC);
	expect(spoken.map((n) => n.event.dedupeKey)).toEqual(["cron:error:a", "cron:error:b"]);
});

test("clearing focusUntil mid-block releases the batch at once", async () => {
	const { r, s, spoken } = make({ focusUntil: at(16) });
	await r.submit(ev("telegram-other:1"));
	await r.submit(ev("cron:error:ci", "urgent", "cron"));
	await advance(10 * SEC);
	expect(spoken).toHaveLength(0);

	s.focusUntil = null;
	await r.release();
	expect(spoken).toHaveLength(1);
	expect(spoken[0].count).toBe(2);
	expect(keys(spoken[0])).toEqual(["cron:error:ci", "telegram-other:1"]);
});

test("clearing focusUntil in config, with no call, is picked up within 30 seconds", async () => {
	const { r, s, spoken } = make({ focusUntil: at(16) });
	await r.submit(ev("telegram-other:1"));
	await advance(10 * SEC);
	s.focusUntil = null;
	await advance(30 * SEC);
	expect(spoken).toHaveLength(1);
	expect(spoken[0].count).toBe(1);
});

test("focus ending inside quiet hours: held to the quiet end, one batch", async () => {
	jest.setSystemTime(at(21, 30));
	const { r, spoken } = make({
		focusUntil: at(23),
		quietHours: { start: "22:00", end: "07:00" },
	});
	await r.submit(ev("telegram-other:1")); // 21:30, focus only
	await advance(HOUR);
	await r.submit(ev("cron:error:a", "urgent", "cron")); // 22:30, focus and quiet
	await advance(HOUR);
	await r.submit(ev("cron:error:b", "urgent", "cron")); // 23:30, quiet only
	const quietEnd = new Date(2026, 11, 23, 7, 0).getTime();
	await advance(quietEnd - Date.now() - 2 * SEC);
	expect(spoken).toHaveLength(0);

	await advance(3 * SEC);
	expect(spoken).toHaveLength(1);
	expect(spoken[0].count).toBe(3);
	expect(keys(spoken[0])).toEqual(["cron:error:a", "cron:error:b", "telegram-other:1"]);
});

test("focus running past the quiet end: held to the focus end, one batch", async () => {
	jest.setSystemTime(at(6));
	const { r, spoken } = make({
		focusUntil: at(9),
		quietHours: { start: "22:00", end: "07:00" },
	});
	await r.submit(ev("cron:error:a", "urgent", "cron")); // 06:00, quiet and focus
	await advance(2 * HOUR);
	await r.submit(ev("telegram-other:1")); // 08:00, focus only
	await advance(HOUR - 2 * SEC);
	expect(spoken).toHaveLength(0);

	await advance(3 * SEC);
	expect(spoken).toHaveLength(1);
	expect(spoken[0].count).toBe(2);
	expect(keys(spoken[0])).toEqual(["cron:error:a", "telegram-other:1"]);
});

test("a restart mid-block keeps the urgent held events and still releases one batch", async () => {
	const heldPath = join(dir, "wake-held.json");
	const boot = () => {
		const spoken: Notice[] = [];
		const r = new WakeRouter({
			settings: () => ({ ...DEFAULT_WAKE_SETTINGS, focusUntil: at(15) }) as WakeSettings,
			digestDir: join(dir, "digest"),
			heldPath,
			speak: (n) => {
				spoken.push(n);
			},
			now: () => Date.now(),
		});
		return { r, spoken };
	};
	const first = boot();
	await first.r.submit(ev("cron:error:ci", "urgent", "cron"));
	await advance(10 * SEC);
	expect(first.spoken).toHaveLength(0);

	const second = boot(); // the daemon restarted: only the held file carries over
	await advance(HOUR);
	expect(second.spoken).toHaveLength(1);
	expect(second.spoken[0].event.dedupeKey).toBe("held:focus");
	expect(keys(second.spoken[0])).toEqual(["cron:error:ci"]);
});

test("config: a malformed focus setting is no block; the list keeps short strings only", () => {
	writeFileSync(
		join(dir, "config.json"),
		JSON.stringify({
			wake: { focusUntil: { at: 1 }, focusUrgent: ["cron", 7, "", "x".repeat(300)] },
		}),
	);
	const s = readWakeSettings(dir);
	expect(s.focusUntil).toBeNull();
	expect(s.focusUrgent).toEqual(["cron"]);
	const none = readWakeSettings(join(dir, "absent"));
	expect(none.focusUntil).toBeNull();
	expect(none.focusUrgent).toEqual([]);
});

test("the batch notice lists at most ten items and counts the rest", () => {
	const items = Array.from({ length: 12 }, (_, i) => ({
		event: ev(`telegram-other:${i}`),
		count: 1,
	}));
	const text = noticeText({
		kind: "action",
		count: 14,
		event: { ...ev("held:focus", "urgent", "task"), payloadPath: "" },
		items,
	}).split("\n");
	expect(text[0]).toBe("14 held during your focus block");
	expect(text).toHaveLength(12);
	expect(text[11]).toBe("- and 4 more");
	expect(text.join("\n")).not.toMatch(/agent/i);
});

test("a restart mid-block keeps a normal message from someone else and the count stays whole", async () => {
	const heldPath = join(dir, "wake-held.json");
	const observed = join(dir, "telegram-observed.jsonl");
	const boot = () => {
		const spoken: Notice[] = [];
		const r = new WakeRouter({
			settings: () => ({ ...DEFAULT_WAKE_SETTINGS, focusUntil: at(15) }) as WakeSettings,
			digestDir: join(dir, "digest"),
			heldPath,
			payloadFiles: [observed],
			speak: (n) => {
				spoken.push(n);
			},
			now: () => Date.now(),
		});
		return { r, spoken };
	};
	const first = boot();
	await first.r.submit({ ...ev("telegram-other:42"), payloadPath: observed }); // normal priority
	await first.r.submit(ev("cron:error:ci", "urgent", "cron"));
	await advance(10 * SEC);
	expect(first.spoken).toHaveLength(0);

	const second = boot();
	await advance(HOUR);
	expect(second.spoken).toHaveLength(1);
	expect(second.spoken[0].count).toBe(2);
	expect(keys(second.spoken[0])).toEqual(["cron:error:ci", "telegram-other:42"]);
});

test("the running daemon reads back a held row that points at the observed Telegram log", async () => {
	writeFileSync(
		join(dir, "wake-held.json"),
		JSON.stringify([
			{ event: { ...ev("telegram-other:42"), payloadPath: OBSERVED_LOG }, count: 3 },
			{ focus: true },
		]),
	);
	const spoken: Notice[] = [];
	const stop = startWakeRouter(dir, (n) => {
		spoken.push(n);
	});
	await settle();
	stop();
	expect(spoken).toHaveLength(1);
	expect(spoken[0].count).toBe(3);
	expect(spoken[0].items?.[0].event.payloadPath).toBe(OBSERVED_LOG);
});

test("a held row outside the wake folder is still refused unless it is that exact log", async () => {
	writeFileSync(
		join(dir, "wake-held.json"),
		JSON.stringify([
			{ event: { ...ev("telegram-other:1"), payloadPath: `${OBSERVED_LOG}.txt` }, count: 1 },
			{ event: { ...ev("telegram-other:2"), payloadPath: join(dir, "elsewhere.txt") }, count: 1 },
			{ focus: true },
		]),
	);
	const spoken: Notice[] = [];
	const stop = startWakeRouter(dir, (n) => {
		spoken.push(n);
	});
	await settle();
	stop();
	expect(spoken).toHaveLength(0);
});

test("a leftover focus row with nothing held does not head the next quiet-hours release", async () => {
	jest.setSystemTime(at(23));
	const heldPath = join(dir, "wake-held.json");
	writeFileSync(heldPath, JSON.stringify([{ focus: true }]));
	const spoken: Notice[] = [];
	const r = new WakeRouter({
		settings: () =>
			({ ...DEFAULT_WAKE_SETTINGS, quietHours: { start: "22:00", end: "07:00" } }) as WakeSettings,
		digestDir: join(dir, "digest"),
		heldPath,
		speak: (n) => {
			spoken.push(n);
		},
		now: () => Date.now(),
	});
	await r.submit(ev("cron:error:a", "urgent", "cron"));
	await advance(8 * HOUR + 2 * SEC);
	expect(spoken.map((n) => n.event.dedupeKey)).toEqual(["cron:error:a"]);
});
