import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";

const SCRIPT = new URL("./require-review-verdict.ts", import.meta.url).pathname;

function gate(payload) {
	const res = spawnSync("bun", [SCRIPT], {
		input: JSON.stringify(payload),
		encoding: "utf8",
	});
	return { stdout: (res.stdout || "").trim(), stderr: (res.stderr || "").trim() };
}

describe("the review gate", () => {
	test("passes only on a review that carries VERDICT OK", () => {
		const ok = gate({ success: true, review: "[WARNING] a.ts:1 - a note\nVERDICT OK" });
		expect(ok.stdout).toBe("VERDICT OK");
	});

	test("FAILS on a review that derived VERDICT FAIL - the silent-pass hole", () => {
		const fail = gate({ success: true, review: "[ERROR] a.ts:1 - broken\nVERDICT FAIL" });
		expect(fail.stdout).not.toContain("VERDICT OK");
		expect(fail.stderr).toContain("VERDICT FAIL");
	});

	test("FAILS on a review with no verdict at all", () => {
		const none = gate({ success: true, review: "[WARNING] a.ts:1 - a note" });
		expect(none.stdout).not.toContain("VERDICT OK");
		expect(none.stderr).toContain("no verdict");
	});

	test("FAILS when there was no review", () => {
		const empty = gate({ success: false, error: "no provider answered" });
		expect(empty.stdout).not.toContain("VERDICT OK");
		expect(empty.stderr).toContain("no verdict");
	});

	test("FAILS on a JSON shape that is not a review at all", () => {
		const junk = gate({ success: true });
		expect(junk.stdout).not.toContain("VERDICT OK");
	});
});
