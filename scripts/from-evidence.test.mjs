/**
 * The evidence lint must be able to FAIL, and must fail for the right reason.
 *
 * The evidence file records two instances of a checker reporting success while
 * checking nothing: a regex matching a format the tool never emits (#3), and an
 * off-by-one index filtering out every code (#5). Both exited 0 and both shipped.
 * So the thing under test here is not "does it catch a bad row", it is "does it
 * ever exit 0 for a reason other than having read every row".
 *
 * Each fixture carries exactly ONE defect and nothing else, so a failing
 * assertion names the rule that broke rather than whichever rule ran first.
 * That is what makes a red test here worth reading.
 */
import { describe, expect, it } from "bun:test";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { REQUIRED_COLUMNS, isConcrete, lintEvidence, splitCells } from "./from-evidence.mjs";

const REPO = dirname(dirname(fileURLToPath(import.meta.url)));
const FIXTURES = join(REPO, "tests", "evidence-fixtures");

const SCRIPT = resolve(REPO, "scripts", "from-evidence.mjs");

/** Run the CLI on a fixture and return its exit code with both streams. */
async function run(fixture) {
	const proc = Bun.spawn([process.execPath, SCRIPT, join(FIXTURES, fixture)], {
		stdout: "pipe",
		stderr: "pipe",
	});
	const [stdout, stderr, exitCode] = await Promise.all([
		new Response(proc.stdout).text(),
		new Response(proc.stderr).text(),
		proc.exited,
	]);
	return { exitCode, stdout, stderr, output: `${stdout}${stderr}` };
}

const read = (fixture) => Bun.file(join(FIXTURES, fixture)).text();

describe("a well-formed evidence table passes", () => {
	it("exits 0 and says CLEAN", async () => {
		const result = await run("valid.md");
		expect(result.exitCode).toBe(0);
		expect(result.stdout).toContain("CLEAN");
		expect(result.stdout).toContain("3 rows");
	});

	it("reports every row as checked, not just the first", async () => {
		const result = await run("valid.md");
		expect(result.stdout).toContain("3 rows");
	});
});

describe("each defect is rejected with its own reason", () => {
	it("rejects an empty cell as an unrecorded observation", async () => {
		const result = await run("empty-cell.md");
		expect(result.exitCode).toBe(2);
		expect(result.output).toContain("empty cell: actually true");
		expect(result.output).toContain("unrecorded observation");
	});

	it("rejects a reported cell of pure prose", async () => {
		const result = await run("vague.md");
		expect(result.exitCode).toBe(2);
		expect(result.output).toContain("vague reported value");
		expect(result.output).toContain("it failed");
	});

	it("rejects a numbering gap", async () => {
		const result = await run("gap.md");
		expect(result.exitCode).toBe(2);
		expect(result.output).toContain("row number gap: expected 3, found 4");
	});

	it("rejects a file with no table at all with exit 3", async () => {
		const result = await run("no-table.md");
		expect(result.exitCode).toBe(3);
		expect(result.output).toContain("CANNOT VERIFY");
		expect(result.output).not.toContain("CLEAN");
	});

	it("rejects a header that declares three columns", async () => {
		const result = await run("short-header.md");
		expect(result.exitCode).toBe(2);
		expect(result.output).toContain(`header does not declare ${REQUIRED_COLUMNS} columns`);
		expect(result.output).toContain("found 3");
	});
});

describe("absence of evidence is never a pass", () => {
	it("rejects a table with a header and zero data rows", async () => {
		const result = await run("empty-table.md");
		expect(result.exitCode).toBe(2);
		expect(result.output).toContain("table has no data rows");
		expect(result.output).not.toContain("CLEAN");
	});

	it("reports zero rows checked when the table is empty", () => {
		const result = lintEvidence("| # | instance | reported | true |\n| --- | --- | --- | --- |\n");
		expect(result.checked).toBe(0);
		expect(result.exitCode).toBe(2);
	});
});

describe("a file that cannot be read exits 3, never 0", () => {
	it("exits 3 for a missing path", async () => {
		const proc = Bun.spawn([process.execPath, SCRIPT, join(FIXTURES, "does-not-exist.md")], {
			stdout: "pipe",
			stderr: "pipe",
		});
		const stderr = await new Response(proc.stderr).text();
		const exitCode = await proc.exited;
		expect(exitCode).toBe(3);
		expect(stderr).toContain("CANNOT VERIFY");
		expect(stderr).not.toContain("CLEAN");
	});

	it("exits 3 when given no file at all", async () => {
		const proc = Bun.spawn([process.execPath, SCRIPT], { stdout: "pipe", stderr: "pipe" });
		const stderr = await new Response(proc.stderr).text();
		const exitCode = await proc.exited;
		expect(exitCode).toBe(3);
		expect(stderr).toContain("CANNOT VERIFY");
	});
});

describe("the direction token is required on every row", () => {
	it("names the three legal directions when one is missing", async () => {
		const text = await read("valid.md");
		const result = lintEvidence(text.replaceAll(" green", "").replaceAll(" alarm", ""));
		expect(result.exitCode).toBe(2);
		const missing = result.problems.filter((p) => p.reason === "missing direction token");
		expect(missing).toHaveLength(3);
		expect(missing[0].detail).toContain("green|alarm|mixed");
	});

	it("accepts green, alarm and mixed", async () => {
		for (const direction of ["green", "alarm", "mixed"]) {
			const text = (await read("valid.md")).replaceAll(" green", ` ${direction}`);
			const result = lintEvidence(text);
			expect(result.exitCode).toBe(0);
		}
	});

	it("rejects a row with no direction token", async () => {
		const text = (await read("valid.md")).replace(" (8/8) green", " (8/8)");
		const result = lintEvidence(text);
		expect(result.exitCode).toBe(2);
		expect(result.problems.map((p) => p.reason)).toContain("missing direction token");
	});
});

describe("row numbering must start at 1 and increase by one", () => {
	it("rejects a table whose first row is not 1", async () => {
		const text = (await read("valid.md")).replace("| 1 |", "| 2 |");
		const result = lintEvidence(text);
		expect(result.exitCode).toBe(2);
		expect(result.problems.map((p) => p.reason)).toContain("row number gap: expected 1, found 2");
	});

	it("rejects a duplicate row number", async () => {
		const text = (await read("valid.md")).replace("| 3 |", "| 2 |");
		const result = lintEvidence(text);
		expect(result.exitCode).toBe(2);
		// Duplicate is checked before the sequence gap, because "row 2 appeared
		// twice" names the defect more precisely than "row 3 is missing".
		expect(result.problems.map((p) => p.reason)).toContain("duplicate row number 2");
	});

	it("rejects a row number that is not an integer", async () => {
		const text = (await read("valid.md")).replace("| 2 |", "| two |");
		const result = lintEvidence(text);
		expect(result.exitCode).toBe(2);
		expect(result.problems.map((p) => p.reason)).toContain("row number is not an integer");
	});
});

describe("style rules survive copy-paste", () => {
	it("rejects an em dash", async () => {
		const text = `${await read("valid.md")}\n\nThe gate shipped — silently.\n`;
		const result = lintEvidence(text);
		expect(result.exitCode).toBe(2);
		expect(result.problems.map((p) => p.reason)).toContain("style: em dash (U+2014)");
	});

	it("rejects curly quotes", async () => {
		const text = `${await read("valid.md")}\n\nThe gate said ‘No syntax errors’.\n`;
		const result = lintEvidence(text);
		expect(result.exitCode).toBe(2);
		const reasons = result.problems.map((p) => p.reason);
		expect(reasons).toContain("style: curly quote (U+2018)");
		expect(reasons).toContain("style: curly quote (U+2019)");
	});

	it("rejects a mid-sentence colon", () => {
		const result = lintEvidence("# Title: a heading with a colon\n");
		expect(result.exitCode).toBe(3);
		expect(result.problems.map((p) => p.reason)).toContain('style: mid-sentence colon ": "');
	});

	it("does not flag the table separator row", async () => {
		const result = lintEvidence(await read("valid.md"));
		expect(result.exitCode).toBe(0);
		expect(result.problems).toHaveLength(0);
	});
});

describe("concreteness is what separates a record from a rumour", () => {
	it("accepts the artefacts a real instrument prints", () => {
		for (const cell of [
			"rc=0",
			"157/158",
			"2026-10-14T07:43:26+01:00",
			"['ubuntu-latest:host']",
			"verify-fresh.sh",
			'quoted output "No syntax errors in excluded paths"',
			"`packages/pty-bridge`",
			"GET /admin/actions/runners",
		]) {
			expect(isConcrete(cell)).toBe(true);
		}
	});

	it("rejects prose that names nothing checkable", () => {
		for (const cell of ["it failed", "wrong output", "looked fine", "several"]) {
			expect(isConcrete(cell)).toBe(false);
		}
	});
});

describe("cell splitting does not manufacture structure", () => {
	it("drops the leading and trailing pipe, not real content", () => {
		expect(splitCells("| 1 | `a` | rc=0 | b |")).toEqual(["1", "`a`", "rc=0", "b"]);
	});

	it("keeps an escaped pipe inside its cell", () => {
		expect(splitCells("| 1 | `a \\| b` | rc=0 | c |")).toEqual(["1", "`a \\| b`", "rc=0", "c"]);
	});

	it("still sees a genuinely empty cell as empty", () => {
		expect(splitCells("| 1 | `a` | rc=0 |  |")).toEqual(["1", "`a`", "rc=0", ""]);
	});
});

describe("the lint lists every offending line, not the first", () => {
	it("collects problems from several rows and several lines at once", async () => {
		const text = (await read("valid.md"))
			.replace(" (8/8) green", " it failed")
			.replace("| 2 |", "| 5 |");
		const result = lintEvidence(`${text}\nA trailing line: with a colon and a “quote”.\n`);
		expect(result.exitCode).toBe(2);
		expect(result.problems.length).toBeGreaterThanOrEqual(3);
		const lines = result.problems.map((p) => p.line);
		expect(new Set(lines).size).toBeGreaterThan(1);
	});
});
