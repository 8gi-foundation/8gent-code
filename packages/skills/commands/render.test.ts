/**
 * The renderer is the only place that knows a harness's own shape, so it is the
 * only place a mistake can hide. These tests pin both directions: the canonical
 * form stays neutral, and a rendered form carries the harness's names back.
 */

import { describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { COMMAND_FAMILIES, renderCommands } from "../../../scripts/render-commands.js";
import { parseSkill, renderArguments, renderClaudeCommand, renderPlainPrompt } from "./render.js";

const CANONICAL = `---
name: 8mad
description: Run the 8mad planning workflow
trigger: /8mad
tools: [read_file, write_file, list_files, search_symbols, run_command, spawn_agent]
argument-hint: <slug> [problem statement]
---

# /8mad

- **SLUG**: \`ARGUMENT 1\` - lowercase kebab-case.
- **PROBLEM**: the rest of \`ARGUMENTS\`.

\`\`\`bash
need() { [ -s "docs/8mad/$SLUG/$1" ] || exit 1; }
\`\`\`
`;

describe("the canonical form stays neutral", () => {
	it("parses name, description, tools and the hint", () => {
		const skill = parseSkill(CANONICAL);
		expect(skill.name).toBe("8mad");
		expect(skill.description).toBe("Run the 8mad planning workflow");
		expect(skill.tools).toEqual([
			"read_file",
			"write_file",
			"list_files",
			"search_symbols",
			"run_command",
			"spawn_agent",
		]);
		expect(skill.argumentHint).toBe("<slug> [problem statement]");
	});

	it("refuses a file that is not a skill", () => {
		expect(() => parseSkill("# just a heading\n")).toThrow(/no frontmatter/);
		expect(() => parseSkill("---\ndescription: x\n")).toThrow(/never closes/);
		expect(() => parseSkill("---\ndescription: x\n---\nbody\n")).toThrow(/no name/);
	});
});

describe("rendering for Claude Code", () => {
	it("puts Claude's tool names back", () => {
		const out = renderClaudeCommand(parseSkill(CANONICAL));
		expect(out).toContain("allowed-tools: Read, Write, Glob, Grep, Bash, Task");
		expect(out).not.toContain("read_file");
	});

	it("puts Claude's argument syntax back", () => {
		const out = renderClaudeCommand(parseSkill(CANONICAL));
		expect(out).toContain("- **SLUG**: `$1` - lowercase kebab-case.");
		expect(out).toContain("the rest of `$ARGUMENTS`");
		expect(out).not.toContain("ARGUMENT 1");
	});

	it("keeps the shell positional parameters alone", () => {
		const out = renderClaudeCommand(parseSkill(CANONICAL));
		// `$1` inside the bash fence is the shell's own parameter, not Claude's
		// slot. Substituting it would corrupt the command.
		expect(out).toContain('need() { [ -s "docs/8mad/$SLUG/$1" ] || exit 1; }');
	});

	it("keeps the argument hint", () => {
		const out = renderClaudeCommand(parseSkill(CANONICAL));
		expect(out).toContain("argument-hint: <slug> [problem statement]");
	});

	it("leaves out a tool Claude has no name for, rather than guessing", () => {
		const skill = parseSkill(CANONICAL);
		skill.tools = ["read_file", "not_a_claude_tool"];
		const out = renderClaudeCommand(skill);
		expect(out).toContain("allowed-tools: Read");
		expect(out).not.toContain("not_a_claude_tool");
	});
});

describe("the argument map", () => {
	it("does not turn ARGUMENT 1 into ARGUMENT 10", () => {
		const out = renderArguments("ARGUMENT 1 and ARGUMENT 10", [
			["ARGUMENT 10", "$10"],
			["ARGUMENT 1", "$1"],
		]);
		expect(out).toBe("$1 and $10");
	});
});

describe("a plain prompt", () => {
	it("drops the frontmatter and keeps the body", () => {
		const out = renderPlainPrompt(parseSkill(CANONICAL));
		expect(out).not.toContain("name: 8mad");
		expect(out).toContain("# /8mad");
		expect(out).toContain("ARGUMENT 1");
	});
});

describe("the families", () => {
	it("are the five the repo ships", () => {
		expect(COMMAND_FAMILIES).toEqual(["8dw", "8gm", "8mad", "8si", "8stack"]);
	});
});

describe("the drift check", () => {
	it("names a copy that no longer matches the canonical source", () => {
		const dir = mkdtempSync(join(tmpdir(), "render-check-"));
		try {
			const from = join(dir, "skills");
			mkdirSync(join(from, "8mad"), { recursive: true });
			writeFileSync(join(from, "8mad", "SKILL.md"), CANONICAL);
			const out = join(dir, "out");
			mkdirSync(out, { recursive: true });

			// Nothing written yet: the copy is missing.
			let result = renderCommands({ from, out, harness: "claude", check: true });
			expect(result.stale).toEqual(["8mad (missing)"]);

			// Written and current: clean.
			writeFileSync(join(out, "8mad.md"), renderClaudeCommand(parseSkill(CANONICAL)));
			result = renderCommands({ from, out, harness: "claude", check: true });
			expect(result.stale).toEqual([]);

			// Edited behind the canonical source's back: stale.
			writeFileSync(join(out, "8mad.md"), "hand-edited and no longer the same command");
			result = renderCommands({ from, out, harness: "claude", check: true });
			expect(result.stale).toEqual(["8mad (differs)"]);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("does not count a CRLF copy as stale", () => {
		const dir = mkdtempSync(join(tmpdir(), "render-crlf-"));
		try {
			const from = join(dir, "skills");
			mkdirSync(join(from, "8mad"), { recursive: true });
			writeFileSync(join(from, "8mad", "SKILL.md"), CANONICAL);
			const out = join(dir, "out");
			mkdirSync(out, { recursive: true });
			writeFileSync(
				join(out, "8mad.md"),
				renderClaudeCommand(parseSkill(CANONICAL)).replace(/\n/g, "\r\n"),
			);
			const result = renderCommands({ from, out, harness: "claude", check: true });
			expect(result.stale).toEqual([]);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
