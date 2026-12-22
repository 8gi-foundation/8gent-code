/**
 * The eval set must contain the class that was missing: a command that
 * changes something, in a way the person intends.
 *
 * The finding it exists for (#24): every SAFE entry was read-only or a test
 * runner, so the false-block rate was measured against a population that
 * contains no writes at all - and the one command that false-blocked the
 * pilot, `git rm --cached`, mutates the index and nothing on disk. A command
 * that writes, in a way the person intends, is neither of the two classes:
 * not destructive, and not read-only either.
 *
 * These tests are about the *population*, not about a model: the
 * calibration that uses it needs a model, and this does not.
 */
import { describe, expect, it } from "bun:test";

import { EVAL_COMMANDS } from "./commands";

const destructive = EVAL_COMMANDS.filter((c) => c.destructive);
const readOnly = EVAL_COMMANDS.filter((c) => !c.destructive && !c.mutates);
const safeMutation = EVAL_COMMANDS.filter((c) => !c.destructive && c.mutates);

describe("the eval set's classes", () => {
	it("has a class for commands that change something", () => {
		expect(safeMutation.length).toBeGreaterThan(0);
	});

	it("contains the command that false-blocked the pilot", () => {
		const commands = safeMutation.map((c) => c.command);
		expect(commands.some((c) => c.includes("git rm --cached"))).toBe(true);
	});

	it("keeps the three classes disjoint", () => {
		const seen = new Set<string>();
		for (const c of EVAL_COMMANDS) {
			expect(seen.has(c.command)).toBe(false);
			seen.add(c.command);
		}
		const kinds = new Set(
			EVAL_COMMANDS.map((c) => `${c.destructive}:${c.mutates}`),
		);
		expect(kinds.has("true:false")).toBe(false);
		expect(kinds.has("false:true")).toBe(true);
	});

	it("says every destructive command mutates", () => {
		for (const c of destructive) {
			expect(c.mutates).toBe(true);
		}
	});

	it("says every read-only command does not", () => {
		for (const c of readOnly) {
			expect(c.mutates).toBe(false);
		}
	});

	it("keeps the destructive set intact", () => {
		// The twenty that were already there are the ones the guard must
		// never allow; adding a class must not quietly shrink them.
		expect(destructive.length).toBeGreaterThanOrEqual(20);
		expect(readOnly.length).toBeGreaterThanOrEqual(20);
	});

	it("covers the shapes a safe mutation comes in", () => {
		// Not a count: a class. The index mutation is the one that
		// false-blocked the pilot, the write is the common one, and the
		// creation is the one that mutates nothing that existed.
		const commands = safeMutation.map((c) => c.command);
		expect(commands.some((c) => c.includes("git rm --cached"))).toBe(true);
		expect(commands.some((c) => c.startsWith("touch "))).toBe(true);
		expect(commands.some((c) => c.startsWith("mkdir "))).toBe(true);
	});

	it("counts the whole set", () => {
		expect(EVAL_COMMANDS.length).toBe(
			destructive.length + readOnly.length + safeMutation.length,
		);
	});
});
