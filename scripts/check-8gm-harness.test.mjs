/**
 * The harness check must catch an emptied agent.
 *
 * Twice in this session the elephant agent was found with zero lines in the
 * working tree, and every gate was green: the committed copy was whole, so
 * nothing looked at the file on disk. An empty agent is a silently broken
 * agent - the packager copies it, the conformance check passes it, and the
 * harness runs it.
 */
import { describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { checkFile, checkHarness, frontmatter } from "./check-8gm-harness.mjs";

const GOOD = `---
name: 8gm-elephant
description: Deep-context author.
---

# The Elephant

You are the elephant in the 8GM Infinity Goldfish Model. You hold the whole
context and you draft.

## Core Mandates

1. You cite or you do not claim.
2. You measure before you write.
3. You distinguish proven from claimed.
4. You do not review your own work.
`;

describe("reading frontmatter", () => {
	it("reads the keys", () => {
		expect(frontmatter(GOOD)).toEqual({ name: "8gm-elephant", description: "Deep-context author." });
	});

	it("returns nothing for a file with none", () => {
		expect(frontmatter("no frontmatter here\n")).toEqual({});
	});
});

describe("one harness file", () => {
	it("accepts an agent with content", () => {
		expect(checkFile("8gm-elephant.md", GOOD)).toEqual([]);
	});

	it("catches an EMPTY agent", () => {
		const problems = checkFile("8gm-elephant.md", "");
		expect(problems.join(" ")).toContain("EMPTY");
	});

	it("catches an agent that is only whitespace", () => {
		expect(checkFile("8gm-elephant.md", "   \n\n  ").join(" ")).toContain("EMPTY");
	});

	it("catches an agent with no frontmatter", () => {
		const problems = checkFile("8gm-elephant.md", "# The Elephant\n\nSome text here.\n");
		expect(problems.join(" ")).toContain("name");
	});

	it("catches an agent with no description", () => {
		const problems = checkFile("8gm-elephant.md", GOOD.replace("description: Deep-context author.\n", ""));
		expect(problems.join(" ")).toContain("description");
	});

	it("catches an agent too short to hold mandates", () => {
		const problems = checkFile("8gm-elephant.md", "---\nname: a\ndescription: b\n---\nshort\n");
		expect(problems.join(" ")).toContain("no mandates");
	});
});

describe("the harness", () => {
	it("passes on a directory of good agents", () => {
		const dir = mkdtempSync(join(tmpdir(), "harness-"));
		try {
			mkdirSync(join(dir, "agents"));
			mkdirSync(join(dir, "rules"));
			writeFileSync(join(dir, "agents", "a.md"), GOOD);
			writeFileSync(join(dir, "rules", "r.mdc"), "---\ndescription: a rule\n---\n\nsome rules here\n");
			const result = checkHarness(join(dir, "agents"), join(dir, "rules"));
			expect(result.problems).toEqual([]);
			expect(result.checked).toBe(2);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("does not ask a rule for a name", () => {
		// A rule is not anybody: the cursor plugin format asks it for a
		// description and leaves the name out.
		const problems = checkFile("r.mdc", "---\ndescription: a rule\n---\n\nsome rules here\n");
		expect(problems).toEqual([]);
	});

	it("fails when one agent in a directory is empty", () => {
		const dir = mkdtempSync(join(tmpdir(), "harness-"));
		try {
			mkdirSync(join(dir, "agents"));
			mkdirSync(join(dir, "rules"));
			writeFileSync(join(dir, "agents", "a.md"), GOOD);
			writeFileSync(join(dir, "agents", "b.md"), "");
			writeFileSync(join(dir, "rules", "r.mdc"), "---\ndescription: a rule\n---\n\nsome rules here\n");
			const result = checkHarness(join(dir, "agents"), join(dir, "rules"));
			expect(result.problems.join(" ")).toContain("EMPTY");
			expect(result.problems.join(" ")).toContain("b.md");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("fails when the harness is not there at all", () => {
		const result = checkHarness("/nonexistent/agents", "/nonexistent/rules");
		expect(result.problems.length).toBeGreaterThan(0);
	});
});
