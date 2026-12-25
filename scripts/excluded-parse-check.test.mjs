/**
 * The gate must be able to FAIL.
 *
 * #11/486: the shipped gate reported "No syntax errors" on a repository that
 * contains 27 of them, because its regex matched nothing. The root cause was
 * fixed here and, more importantly, the OUTPUT FORMAT of the parser is now
 * pinned by tests.
 *
 * The failure being guarded against is specific and has already happened twice:
 * a parser that reads the wrong source, or the right source in the wrong shape,
 * and reports success. That is not caught by reading the diff. It is caught by
 * running against known input and demanding the right answer.
 */
import { describe, expect, it } from "bun:test";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";

import {
	SYNTAX_CODES,
	bunCanSee,
	bunCandidates,
	parseDiagnostics,
	repoRootFrom,
	resolveBun,
} from "./excluded-parse-check.mjs";

const BUN_FORMAT = [
	'<error file="packages/skills/business-builder/src/types/index.ts" line="101" column="75" code="TS1005">',
	"Expected '>' but found '='.",
	"<source>",
	"101 |   setBlueOceanStrategy(strategy: Parameters<typeof this.blueOceanStrategy = [])[0]) {",
	"</source>",
	"</error>",
	'<error file="packages/tools/markdown-parser.ts" line="339" column="15" code="TS1002">',
	"Unterminated string literal.",
	"<source>",
	"339 |     return '",
	"</source>",
	"</error>",
].join("\n");

const TSC_FORMAT = [
	"packages/skills/business-builder/src/types/index.ts(101,75): error TS1005: '>' expected.",
	"packages/tools/markdown-parser.ts(339,15): error TS1002: Unterminated string literal.",
].join("\n");

describe("parseDiagnostics reads both checker formats", () => {
	it("reads bun check output", () => {
		const got = parseDiagnostics(BUN_FORMAT);
		expect(got).toHaveLength(2);
		// Captures are m[1], m[2], m[3] - path, line, code. Getting this wrong
		// yields an empty list and a green gate, which is the defect.
		expect(got[0]).toEqual({
			file: "packages/skills/business-builder/src/types/index.ts",
			line: 101,
			code: "TS1005",
		});
		expect(got[1]).toEqual({
			file: "packages/tools/markdown-parser.ts",
			line: 339,
			code: "TS1002",
		});
	});

	it("reads tsc output", () => {
		const got = parseDiagnostics(TSC_FORMAT);
		expect(got).toHaveLength(2);
		expect(got[0].code).toBe("TS1005");
		expect(got[1].file).toBe("packages/tools/markdown-parser.ts");
	});

	it("returns nothing for empty input - and that alone must never be a pass", () => {
		expect(parseDiagnostics("")).toEqual([]);
		expect(parseDiagnostics("some unrelated log line")).toEqual([]);
	});

	it("never yields an undefined code, whatever the input", () => {
		for (const text of [
			BUN_FORMAT,
			TSC_FORMAT,
			"",
			"garbage",
			'<error file="a.ts" line="1" code="TS1005">',
		]) {
			for (const d of parseDiagnostics(text)) {
				expect(typeof d.code).toBe("string");
				expect(typeof d.line).toBe("number");
				expect(d.code).toMatch(/^TS\d+$/);
			}
		}
	});
});

describe("the syntax filter is narrow on purpose", () => {
	it("keeps the three real parse errors", () => {
		const codes = parseDiagnostics(BUN_FORMAT).map((d) => d.code);
		for (const d of parseDiagnostics(BUN_FORMAT)) {
			expect(SYNTAX_CODES.has(d.code)).toBe(true);
		}
		expect(codes).toContain("TS1005");
		expect(codes).toContain("TS1002");
	});

	it("excludes type errors, which are tolerated in excluded paths", () => {
		// TS2307 cannot find module, TS2320 interface conflict: real errors, but
		// not parse errors, and not this gate's business.
		const typeish = '<error file="a.ts" line="1" column="1" code="TS2307">x</error>';
		const got = parseDiagnostics(typeish);
		expect(got).toHaveLength(1);
		expect(SYNTAX_CODES.has(got[0].code)).toBe(false);
	});
});

describe("repoRootFrom does not depend on cwd", () => {
	it("resolves the repo root from the script location alone", () => {
		const root = repoRootFrom(new URL("../scripts/excluded-parse-check.mjs", import.meta.url));
		// 🔴 Do NOT assert on the worktree directory NAME.
		//
		// `expect(root).toContain("sopwt")` passed only because this happened to be
		// checked out as /home/user/sopwt. It reported the machine, not the
		// property, and it was the one assertion in this file that could not
		// survive a clone anywhere else. The property is: absolute, not
		// drive-doubled, and containing the tsconfig the gate actually reads.
		expect(isAbsolute(root)).toBe(true);
		expect(existsSync(join(root, "tsconfig.json"))).toBe(true);
		// The C:/c/ doubling is the failure this guards against.
		expect(root).not.toContain("C:\\c");
		expect(root).not.toContain("/c/c");
	});

	it("resolves the same root whatever cwd the caller is in", () => {
		const a = repoRootFrom(new URL("../scripts/excluded-parse-check.mjs", import.meta.url));
		const cwd = process.cwd();
		try {
			process.chdir(tmpdir());
			const b = repoRootFrom(new URL("../scripts/excluded-parse-check.mjs", import.meta.url));
			expect(b).toBe(a);
		} finally {
			process.chdir(cwd);
		}
	});
});

/**
 * Which bun runs the gate is not a detail. It has changed what the gate
 * reported, twice, on this machine:
 *
 *   - `bun check` did not exist before 1.4.3, and the gate spawned a bare
 *     "bun" from PATH, so on a box with two installs it ran under whichever
 *     one PATH pointed at.
 *   - under WSL, `homedir()` is the *Windows* home, so the candidate list
 *     reached a Windows bun.exe that has `check` and cannot open
 *     `/home/ana/project/...`. Every file came back TS6053 "not found" and
 *     the gate failed on six files that were fine.
 *
 * The second one is the dangerous shape: the gate reported "the checker did
 * not run, or its output format changed", which is indistinguishable from a
 * real failure, and the fix is a canary - the chosen bun must be able to open
 * a file the gate is actually going to ask about.
 */
describe("resolving the bun that runs the checker", () => {
	it("offers BUN_BIN first, then the running interpreter, then PATH", () => {
		const env = { BUN_BIN: "/opt/bun/bin/bun", PATH: "/a:/b" };
		const list = bunCandidates(env, "/usr/bin/node");
		expect(list[0]).toBe("/opt/bun/bin/bun");
		expect(list[1]).toBe("/usr/bin/node");
		expect(list).toContain("/a/bun");
		expect(list).toContain("/b/bun");
	});

	it("never offers the same path twice", () => {
		const env = { BUN_BIN: "/opt/bun/bin/bun", PATH: "/opt/bun/bin:/x" };
		const list = bunCandidates(env, "/opt/bun/bin/bun");
		expect(new Set(list).size).toBe(list.length);
	});

	it("rejects a bun that cannot open the file it would be asked about", () => {
		// A binary that exists but is not a bun cannot see anything.
		expect(bunCanSee("/bin/false", "whatever.ts")).toBe(false);
		// These spawn a bun to find out what it can see, and bun's default
		// per-test timeout is 5 seconds. Under load - the gates running, a
		// factory running, a merge retry running - the spawn alone can take
		// longer, and the test then fails on the clock rather than on the
		// property.
	}, 30000);

	it("rejects a checker that answers but cannot see the tree", () => {
		// No candidate here can check anything, so resolution must end with none
		// rather than handing back something that will fail later.
		const r = resolveBun(
			{ PATH: "/nonexistent-bin-dir" },
			"/nonexistent-bin-dir/node",
			"/tmp/x.ts",
		);
		expect(r.bin).toBe(null);
		expect(r.tried.length).toBeGreaterThan(0);
	}, 30000);
});
