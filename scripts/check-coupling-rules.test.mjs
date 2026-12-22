/**
 * The coupling control must fail on a violation it has not been told about.
 *
 * `scripts/check-coupling-rules.mjs` exists because the rule was red and
 * unwired: the two violations that exist today are recorded by name, and the
 * control fails when the set GROWS. If the partition ever put everything in
 * the tolerated bucket, the control would pass forever and the rule would
 * hold nothing - so the partition is pinned here, and the mutation is
 * asserted: a violation that is not in the record must come out as fresh.
 */
import { describe, expect, it } from "bun:test";

import { partition, violationKey } from "./check-coupling-rules.mjs";

const FORBIDDEN =
	"forbidden: permissions must not import eight (the policy engine must not depend on the agent it polices); permissions/resume-safety.ts -> eight/secret-scanner.ts";
const CYCLE =
	"new cycle: flow, music, specifications, telegram, terminal-tab now in a cycle with ai, ast-index, audit, computer";

describe("the key of a violation", () => {
	it("names a forbidden import by the pair of packages, not by the file that does it", () => {
		expect(violationKey(FORBIDDEN)).toBe("forbidden:permissions->eight");
		// Move the import to another file: the violation is the same one.
		const moved = FORBIDDEN.replace("permissions/resume-safety.ts", "permissions/other.ts");
		expect(violationKey(moved)).toBe(violationKey(FORBIDDEN));
	});

	it("names a cycle by the packages that are new to it", () => {
		expect(violationKey(CYCLE)).toBe("cycle:flow,music,specifications,telegram,terminal-tab");
	});

	it("does not care about the order of the names", () => {
		const reordered = "new cycle: telegram, specifications, flow, music, terminal-tab now in a cycle with ai";
		expect(violationKey(reordered)).toBe(violationKey(CYCLE));
	});

	it("falls back to the whole line for a violation it does not recognise", () => {
		expect(violationKey("something else entirely")).toBe("something else entirely");
	});
});

describe("the partition", () => {
	const known = [{ key: violationKey(FORBIDDEN), violation: FORBIDDEN, since: "2026-11-01", why: "because" }];

	it("tolerates a violation the record knows about", () => {
		const result = partition([FORBIDDEN], known);
		expect(result.tolerated).toHaveLength(1);
		expect(result.fresh).toHaveLength(0);
	});

	it("calls a violation the record does not know about FRESH", () => {
		// This is the mutation the whole control rests on. If this ever
		// returns an empty `fresh`, the control passes forever.
		const result = partition([FORBIDDEN, CYCLE], known);
		expect(result.fresh).toHaveLength(1);
		expect(result.fresh[0].key).toBe(violationKey(CYCLE));
		expect(result.tolerated).toHaveLength(1);
	});

	it("reports a record whose violation no longer happens", () => {
		const result = partition([], known);
		expect(result.stale).toHaveLength(1);
		expect(result.stale[0].key).toBe(violationKey(FORBIDDEN));
	});

	it("keeps the reason and the date with a tolerated violation", () => {
		const result = partition([FORBIDDEN], known);
		expect(result.tolerated[0].entry.why).toBe("because");
		expect(result.tolerated[0].entry.since).toBe("2026-11-01");
	});
});
