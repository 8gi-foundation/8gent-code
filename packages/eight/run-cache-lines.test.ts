/**
 * `8gent run`'s prompt-cache lines (#78, 8DO hold on PR 80): one line per
 * call that reported counts, "not reported" once per run, and a total at the
 * end only when some call reported (its sums would otherwise read 0).
 */

import { describe, expect, test } from "bun:test";
import { PromptCacheTracker } from "../ai/prompt-cache";
import { runCacheLines } from "./run";

const body = (n: number) =>
	JSON.stringify({
		messages: [
			{ role: "system", content: "s" },
			...Array.from({ length: n }, (_, i) => ({ role: "user", content: `m${i}` })),
		],
	});

describe("8gent run cache lines (#78)", () => {
	test("one line per reported call, then the total", () => {
		const out: string[] = [];
		const lines = runCacheLines((l) => out.push(l));
		const t = new PromptCacheTracker();
		lines.step(0, t.record(body(1), { cached: 0, fresh: 11504 }));
		lines.step(1, t.record(body(2), { cached: 11500, fresh: 45 }));
		lines.total(t.totals);
		expect(out).toEqual([
			"[Step 0] cache 0 cached, 11,504 fresh (0% hit)",
			"[Step 1] cache 11,500 cached, 45 fresh (100% hit)",
			"cache total: 2 calls, 11,500 cached, 11,549 fresh, 50% hit, 0 misses, 0 not reported",
		]);
	});

	test("'not reported' prints once per run, and a run with no counts prints no total", () => {
		const out: string[] = [];
		const lines = runCacheLines((l) => out.push(l));
		const t = new PromptCacheTracker();
		for (let i = 0; i < 4; i++) lines.step(i, t.record(body(i + 1), null));
		lines.total(t.totals);
		expect(out).toEqual(["cache not reported by this provider"]);
	});

	test("a step with no reading at all (another path) prints nothing", () => {
		const out: string[] = [];
		const lines = runCacheLines((l) => out.push(l));
		lines.step(0, undefined);
		lines.total(undefined);
		expect(out).toEqual([]);
	});
});
