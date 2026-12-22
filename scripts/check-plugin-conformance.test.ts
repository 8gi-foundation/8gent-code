/**
 * The conformance checker must catch what it claims to catch.
 *
 * The marketplace publishes six gates. A checker that passes everything is
 * worse than no checker, because it looks like evidence. So each gate is
 * broken on purpose, in a plugin that is otherwise valid, and the checker
 * must notice.
 */
import { afterEach, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
	checkConformance,
	declaredComponents,
	frontmatter,
} from "./check-plugin-conformance.ts";

const dirs: string[] = [];

afterEach(() => {
	while (dirs.length > 0) rmSync(dirs.pop(), { recursive: true, force: true });
});

/** A plugin that passes every gate. */
function validPlugin() {
	const dir = mkdtempSync(join(tmpdir(), "conformance-"));
	dirs.push(dir);
	mkdirSync(join(dir, ".cursor-plugin"), { recursive: true });
	mkdirSync(join(dir, "agents"), { recursive: true });
	mkdirSync(join(dir, "skills", "thing"), { recursive: true });
	mkdirSync(join(dir, "commands"), { recursive: true });
	mkdirSync(join(dir, "rules"), { recursive: true });
	writeFileSync(
		join(dir, ".cursor-plugin", "plugin.json"),
		JSON.stringify({
			name: "thing",
			agents: "./agents/",
			skills: "./skills/",
			commands: "./commands/",
			rules: "./rules/",
		}),
	);
	writeFileSync(join(dir, "agents", "a.md"), "---\nname: a\ndescription: does a\n---\n\nbody\n");
	writeFileSync(
		join(dir, "skills", "thing", "SKILL.md"),
		"---\nname: thing\ndescription: does a thing\n---\n\nbody\n",
	);
	writeFileSync(join(dir, "commands", "c.md"), "---\nname: c\ndescription: does c\n---\n\nbody\n");
	writeFileSync(join(dir, "rules", "r.mdc"), "---\ndescription: always\n---\n\nbody\n");
	writeFileSync(
		join(dir, "README.md"),
		"# Thing\n\n## Installation\n\nInstall it.\n\n## Usage\n\nRun /thing.\n",
	);
	return dir;
}

const gate = (dir: string, id: number) => checkConformance(dir).find((g) => g.id === id);

describe("the conformance checker", () => {
	it("passes a plugin that meets every gate but the install", () => {
		const dir = validPlugin();
		// Gate 6 is about where the plugin is installed; a temp dir is not an
		// install, so that one is expected to fail here.
		expect(checkConformance(dir).filter((g) => !g.ok).map((g) => g.id)).toEqual([6]);
	});

	it("catches a manifest with no name", () => {
		const dir = validPlugin();
		writeFileSync(
			join(dir, ".cursor-plugin", "plugin.json"),
			JSON.stringify({ name: "Not Kebab" }),
		);
		expect(gate(dir, 1)?.ok).toBe(false);
	});

	it("catches an absolute path in the manifest", () => {
		const dir = validPlugin();
		writeFileSync(
			join(dir, ".cursor-plugin", "plugin.json"),
			JSON.stringify({ name: "thing", agents: "/etc/agents/" }),
		);
		expect(gate(dir, 2)?.ok).toBe(false);
	});

	it("catches a traversal in the manifest", () => {
		const dir = validPlugin();
		writeFileSync(
			join(dir, ".cursor-plugin", "plugin.json"),
			JSON.stringify({ name: "thing", skills: "../elsewhere/" }),
		);
		expect(gate(dir, 2)?.ok).toBe(false);
	});

	it("catches a declared component that does not exist", () => {
		const dir = validPlugin();
		writeFileSync(
			join(dir, ".cursor-plugin", "plugin.json"),
			JSON.stringify({ name: "thing", agents: "./agents/", skills: "./nowhere/" }),
		);
		expect(gate(dir, 3)?.ok).toBe(false);
	});

	it("catches a component with no frontmatter", () => {
		const dir = validPlugin();
		writeFileSync(join(dir, "agents", "a.md"), "no frontmatter here\n");
		expect(gate(dir, 4)?.ok).toBe(false);
	});

	it("catches a README that documents neither install nor usage", () => {
		const dir = validPlugin();
		writeFileSync(join(dir, "README.md"), "# Thing\n\nIt is a thing.\n");
		expect(gate(dir, 5)?.ok).toBe(false);
	});
});

describe("reading frontmatter", () => {
	it("reads the keys at the top of a file", () => {
		expect(frontmatter("---\nname: a\ndescription: does a\n---\n\nbody\n")).toEqual({
			name: "a",
			description: "does a",
		});
	});

	it("returns nothing for a file with none", () => {
		expect(frontmatter("body only\n")).toEqual({});
	});
});

describe("reading declared components", () => {
	it("takes a string, an array, and nothing", () => {
		expect(declaredComponents({ agents: "./a/", skills: ["./b/", "./c/"] })).toEqual({
			agents: ["./a/"],
			skills: ["./b/", "./c/"],
		});
	});
});
