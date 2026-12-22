/**
 * The meta-harness must package the whole bundle, and the bundle must be
 * worth packaging.
 *
 * Two halves:
 *   - the packager writes what it says it writes, in each layout, and its
 *     --check mode tells the truth about a drifted copy;
 *   - every goldfish agent carries the mandates that make it a goldfish, so
 *     the discipline survives into any harness that can spawn one.
 */
import { afterEach, describe, expect, it } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { familySkills, package8gm } from "./package-8gm.ts";

const dirs: string[] = [];

function freshDir() {
	const dir = mkdtempSync(join(tmpdir(), "package-8gm-"));
	dirs.push(dir);
	return dir;
}

afterEach(() => {
	while (dirs.length > 0) rmSync(dirs.pop(), { recursive: true, force: true });
});

describe("the 8gm family", () => {
	it("is the family skill plus its steps", () => {
		const skills = familySkills();
		expect(skills).toContain("8gm");
		expect(skills).toContain("8gm-review");
		expect(skills).toContain("8gm-infinity");
		expect(skills.length).toBeGreaterThanOrEqual(9);
	});

	it("does not pick up another family", () => {
		expect(familySkills().some((name) => name.startsWith("8dw"))).toBe(false);
	});
});

describe("the portable bundle", () => {
	it("writes the manifest, the agents and the skills", () => {
		const out = freshDir();
		const result = package8gm({ out });
		expect(existsSync(join(out, "plugin.json"))).toBe(true);
		expect(existsSync(join(out, "agents", "8gm-elephant.md"))).toBe(true);
		expect(existsSync(join(out, "skills", "8gm-review.md"))).toBe(true);
		expect(result.written.length).toBeGreaterThanOrEqual(11);
	});

	it("carries the manifest's name and licence", () => {
		const out = freshDir();
		package8gm({ out });
		const manifest = JSON.parse(readFileSync(join(out, "plugin.json"), "utf8"));
		expect(manifest.name).toBe("8gm");
		expect(manifest.license).toBe("Apache-2.0");
	});
});

describe("the claude layout", () => {
	it("names its agents and writes them as commands", () => {
		const out = freshDir();
		package8gm({ out, harness: "claude" });
		const manifest = JSON.parse(readFileSync(join(out, ".claude-plugin", "plugin.json"), "utf8"));
		expect(manifest.agents).toContain("./.claude-plugin/agents/8gm-elephant.md");
		expect(existsSync(join(out, ".claude-plugin", "agents", "8gm-zoom-out.md"))).toBe(true);
		expect(existsSync(join(out, "commands", "8gm-review.md"))).toBe(true);
	});
});

describe("the drift check", () => {
	it("names a file that is missing", () => {
		const out = freshDir();
		const result = package8gm({ out, check: true });
		expect(result.stale.some((s) => s.includes("missing"))).toBe(true);
	});

	it("names a file that has drifted", () => {
		const out = freshDir();
		package8gm({ out });
		writeFileSync(join(out, "agents", "8gm-elephant.md"), "edited\n");
		const result = package8gm({ out, check: true });
		expect(result.stale).toContain("agents/8gm-elephant.md");
	});

	it("is quiet when the copy matches", () => {
		const out = freshDir();
		package8gm({ out });
		const result = package8gm({ out, check: true });
		expect(result.stale).toEqual([]);
	});
});

describe("every goldfish carries the mandates", () => {
	const MANDATES = [
		"Strictly read-only",
		"Stateless",
		"No chitchat",
		"Cite or drop",
		"The controls adjudicate",
		"unbounded stream",
	];

	it("in every goldfish agent, not only in one", () => {
		const out = freshDir();
		package8gm({ out });
		const goldfish = ["8gm-zoom-out", "8gm-comprehension", "8gm-design-critic"];
		for (const name of goldfish) {
			const body = readFileSync(join(out, "agents", `${name}.md`), "utf8");
			for (const mandate of MANDATES) {
				expect(body).toContain(mandate);
			}
		}
	});

	it("and none of them may write", () => {
		const out = freshDir();
		package8gm({ out });
		for (const name of ["8gm-zoom-out", "8gm-comprehension", "8gm-design-critic"]) {
			const body = readFileSync(join(out, "agents", `${name}.md`), "utf8");
			expect(body).toContain("read-only");
		}
	});
});
