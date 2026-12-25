/**
 * 8gent commits when the request or the project asks for it. The prompt used to say "commit often", so on
 * a job that never mentioned a commit three models out of three made one (24 Dec 2026, l3-feature-tdd).
 */
import { expect, test } from "bun:test";
import { DEFAULT_SYSTEM_PROMPT } from "../prompt";

test("the prompt asks for a commit only when somebody asked for one", () => {
	expect(DEFAULT_SYSTEM_PROMPT).toContain("COMMIT WHEN ASKED");
	// A standing instruction counts as asking, and uncommitted work is named (8PO, 24 Dec 2026).
	expect(DEFAULT_SYSTEM_PROMPT).toContain("standing instruction in the person's brief or the project's rules");
	expect(DEFAULT_SYSTEM_PROMPT).toContain("Otherwise leave the changes uncommitted and say so in one line at the end");
	expect(DEFAULT_SYSTEM_PROMPT).not.toMatch(/commit (often|after)/i);
	// No example plan ends in a commit nobody asked for.
	for (const plan of DEFAULT_SYSTEM_PROMPT.match(/PLAN: 1\)[^"]*/g) ?? []) expect(plan).not.toMatch(/commit/i);
});
