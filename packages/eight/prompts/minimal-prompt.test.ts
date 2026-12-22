/**
 * The B1 prompt's properties. Every one is a constraint the plan promised, and the last is the one
 * that matters: the test must be able to tell the two arms apart.
 *
 * A word cap that both prompts pass would prove nothing. The control below asserts the shipped prompt
 * FAILS the same cap - so if someone later loosens the cap, or the minimal prompt grows back, one of
 * the two tests goes red.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { DOCTRINE_MARKERS, minimalPrompt, readsAsDoctrine, wordCount } from "./minimal-prompt";

const PROMPT = minimalPrompt({ cwd: "/tmp/work", model: "MiniMax-M3.1-Flash" });

describe("the minimal prompt", () => {
	test("stays under the cap the plan promised", () => {
		const words = wordCount(PROMPT);
		expect(words).toBeLessThanOrEqual(250);
	});

	test("is not so short that the runtime is under-specified", () => {
		expect(wordCount(PROMPT)).toBeGreaterThanOrEqual(80);
	});

	test("names the working directory, so workspace-relative tasks are unambiguous", () => {
		expect(PROMPT).toContain("/tmp/work");
	});

	test("says where the answer goes, because every task ends by writing a file", () => {
		expect(PROMPT.toLowerCase()).toContain("answer");
	});

	// The audit's finding, in one assertion: this arm must not carry the doctrine.
	test("carries no planning verb", () => {
		expect(readsAsDoctrine(PROMPT)).toBe(false);
	});

	test("carries no persona or role-play", () => {
		const lower = PROMPT.toLowerCase();
		for (const bad of ["you are a senior", "you are an expert", "act as", "persona"]) {
			expect(lower).not.toContain(bad);
		}
	});

	test("tells the model the meter is visible - arm B1 keeps that lever on purpose", () => {
		const lower = PROMPT.toLowerCase();
		expect(lower.includes("budget") || lower.includes("spend")).toBe(true);
	});

	test("the model name is optional and its absence does not change the shape", () => {
		const bare = minimalPrompt({ cwd: "/tmp/work" });
		expect(wordCount(bare)).toBeLessThanOrEqual(wordCount(PROMPT));
		expect(readsAsDoctrine(bare)).toBe(false);
	});
});

describe("CONTROL: the test can tell the two arms apart", () => {
	/** The assembled prompt as it stands today, read the same way the audit read it. */
	function shippedPromptWords(): number {
		const dir = import.meta.dir;
		let words = 0;
		for (const f of readdirSync(dir).filter((x) => x.endsWith(".ts") && !x.includes(".test."))) {
			const src = readFileSync(join(dir, f), "utf8");
			for (const m of src.matchAll(/`([^`]*)`/g)) {
				words += wordCount(m[1]);
			}
		}
		return words;
	}

	test("the shipped prompt is far over the cap - so the cap is a real discriminator", () => {
		const shipped = shippedPromptWords();
		expect(shipped).toBeGreaterThan(1000);
		// and the ratio is the thing the experiment is about
		expect(shipped / wordCount(PROMPT)).toBeGreaterThan(8);
	});

	test("the shipped prompt trips the doctrine check - so readsAsDoctrine discriminates", () => {
		const dir = import.meta.dir;
		const system = readFileSync(join(dir, "system-prompt.ts"), "utf8");
		expect(readsAsDoctrine(system)).toBe(true);
	});

	test("the marker list actually catches the three planning frameworks by name", () => {
		const system = readFileSync(join(import.meta.dir, "system-prompt.ts"), "utf8").toLowerCase();
		const caught = DOCTRINE_MARKERS.filter((m) => system.includes(m));
		expect(caught.length).toBeGreaterThanOrEqual(2);
	});
});
