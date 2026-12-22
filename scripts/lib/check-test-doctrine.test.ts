/**
 * scripts/check-test-doctrine.mjs: the ratchet over assertions on a file's text.
 *
 * The gate is driven against a fixture tree, so what is measured is the checker's judgement, not this repo's
 * baseline. Each refusal is paired with the pass it must not confuse: a baselined assertion stays quiet, a new
 * one is named, and an assertion on a response body is not mistaken for one on a file.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const CHECKER = join(import.meta.dir, "..", "check-test-doctrine.mjs");

let root: string;
let baseline: string;

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "doctrine-"));
	baseline = join(root, "baseline.json");
	mkdirSync(join(root, "scripts"), { recursive: true });
	mkdirSync(join(root, "tests"), { recursive: true });
});

afterEach(() => rmSync(root, { recursive: true, force: true }));

function write(file: string, body: string) {
	const path = join(root, file);
	mkdirSync(join(path, ".."), { recursive: true });
	writeFileSync(path, body);
}

function checker(...args: string[]) {
	const r = spawnSync(process.execPath, [CHECKER, "--root", root, "--baseline", baseline, ...args], {
		encoding: "utf8",
	});
	return { code: r.status, out: `${r.stdout}${r.stderr}` };
}

const VIA_VARIABLE = `const src = readFileSync("scripts/install.sh", "utf8");\nexpect(src).toContain("--no-compile");\n`;

describe("check-test-doctrine", () => {
	test("a new assertion on a file's text is refused, and named with its line", () => {
		write("scripts/install.test.ts", VIA_VARIABLE);
		const r = checker();
		expect(r.code).toBe(1);
		expect(r.out).toContain("NEW violation: scripts/install.test.ts:2");
		expect(r.out).toContain("Assert what a consumer observes");
	});

	test("an inline assertion on readFileSync is caught too", () => {
		write("tests/inline.test.ts", `expect(readFileSync("a", "utf8")).toContain("b");\n`);
		const r = checker();
		expect(r.code).toBe(1);
		expect(r.out).toContain("NEW violation");
	});

	test("once baselined the same tree passes - the gate can pass as well as fail", () => {
		write("scripts/install.test.ts", VIA_VARIABLE);
		const wrote = checker("--write-baseline");
		expect(wrote.code).toBe(0);
		const r = checker();
		expect(r.code).toBe(0);
		expect(r.out).toContain("0 new");
		expect(r.out).toContain("the rule holds");
	});

	test("a second, different assertion in a baselined file is still new", () => {
		write("scripts/install.test.ts", VIA_VARIABLE);
		checker("--write-baseline");
		write(
			"scripts/install.test.ts",
			`${VIA_VARIABLE}const more = readFileSync("scripts/install.sh", "utf8");\nexpect(more).toContain("--different");\n`,
		);
		const r = checker();
		expect(r.code).toBe(1);
		expect(r.out).toContain("NEW violation");
		expect(r.out).toContain("--different");
	});

	test("a duplicate copy of a baselined assertion is new: the ratchet counts occurrences", () => {
		write("scripts/install.test.ts", VIA_VARIABLE);
		checker("--write-baseline");
		write("scripts/install.test.ts", VIA_VARIABLE + VIA_VARIABLE);
		const r = checker();
		expect(r.code).toBe(1);
		expect(r.out).toContain("1 new assertion");
	});

	test("an assertion on a response body is not an assertion on a file", () => {
		write(
			"tests/http.test.ts",
			`const body = await res.text();\nexpect(body).toContain("ok");\nconst out = spawnSync("bash", ["x"]).stdout;\nexpect(out).toContain("hello");\n`,
		);
		const r = checker("--write-baseline");
		expect(r.code).toBe(0);
		expect(r.out).toContain("wrote 0 known assertion(s)");
	});

	test("reading a file without asserting on its text is not a violation", () => {
		write(
			"tests/json.test.ts",
			`const raw = readFileSync("package.json", "utf8");\nconst pkg = JSON.parse(raw);\nexpect(pkg.name).toBe("@8gi-foundation/8gent-code");\n`,
		);
		const r = checker("--write-baseline");
		expect(r.code).toBe(0);
		expect(r.out).toContain("wrote 0 known assertion(s)");
	});

	test("no baseline yet: every occurrence is new, and the way to seed the ratchet is named", () => {
		write("scripts/install.test.ts", VIA_VARIABLE);
		const r = checker();
		expect(r.code).toBe(1);
		expect(r.out).toContain("NEW violation");
		expect(r.out).toContain("--write-baseline");
	});

	test("no baseline and nothing to report is still a pass", () => {
		write("tests/http.test.ts", `const body = await res.text();\nexpect(body).toContain("ok");\n`);
		const r = checker();
		expect(r.code).toBe(0);
		expect(r.out).toContain("0 new");
	});

	test("a baseline that cannot be parsed is a broken instrument, not a violation list", () => {
		write("scripts/install.test.ts", VIA_VARIABLE);
		writeFileSync(baseline, "{ this is not json");
		const r = checker();
		expect(r.code).toBe(2);
		expect(r.out).toContain("cannot be read");
	});

	test("the baseline records what it recorded, so the file is reviewable", () => {
		write("scripts/install.test.ts", VIA_VARIABLE);
		checker("--write-baseline");
		const parsed = JSON.parse(readFileSync(baseline, "utf8"));
		expect(parsed.entries).toHaveLength(1);
		expect(parsed.entries[0].file).toBe("scripts/install.test.ts");
		expect(parsed.entries[0].count).toBe(1);
		expect(parsed.entries[0].reason).toContain("re-earn");
	});
});
