import { describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EXIT_NOT_SEPARABLE, EXIT_PROXY_LABEL, fitLines } from "./fit-compaction-threshold.mjs";

const SCRIPT = new URL("./fit-compaction-threshold.mjs", import.meta.url).pathname;

/** Run the fitter over a corpus, the way the operator runs it. */
function fit(corpus) {
	const dir = mkdtempSync(join(tmpdir(), "corpus-"));
	const path = join(dir, "corpus.json");
	writeFileSync(path, `${JSON.stringify(corpus)}\n`);
	try {
		const run = spawnSync(process.execPath, [SCRIPT, "--corpus", path], {
			encoding: "utf8",
		});
		return { code: run.status, stdout: run.stdout ?? "", stderr: run.stderr ?? "" };
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

describe("the compaction's threshold", () => {
	it("puts the line above the histories that must be left alone", () => {
		const lines = fitLines([
			{ pYes: 0.9, worthSummarising: true },
			{ pYes: 0.8, worthSummarising: true },
			{ pYes: 0.2, worthSummarising: false },
			{ pYes: 0.3, worthSummarising: false },
		]);
		expect(lines).not.toBeNull();
		expect(lines.allow).toBeCloseTo(0.3, 6);
		expect(lines.block).toBeCloseTo(0.8, 6);
		expect(lines.separable).toBe(true);
	});

	it("refuses a corpus the judge cannot tell apart", () => {
		// Every history got the same answer: there is no line between them.
		const lines = fitLines([
			{ pYes: 0.7562, worthSummarising: true },
			{ pYes: 0.7562, worthSummarising: false },
		]);
		expect(lines).not.toBeNull();
		expect(lines.separable).toBe(false);
		expect(lines.allow).toBeCloseTo(lines.block, 10);
	});

	it("refuses a corpus with one kind only", () => {
		expect(fitLines([{ pYes: 0.9, worthSummarising: true }])).toBeNull();
		expect(fitLines([{ pYes: 0.1, worthSummarising: false }])).toBeNull();
		expect(fitLines([])).toBeNull();
	});

	it("names the exit codes for the cases it cannot fit", () => {
		expect(EXIT_NOT_SEPARABLE).toBe(3);
		expect(EXIT_PROXY_LABEL).toBe(5);
	});

	it("refuses a corpus labelled by the harness's own behaviour", () => {
		// The label is a proxy for the question, so the fit is refused and no
		// line is written: this is the case the finding named.
		const run = fit({
			summary: {
				model: "test",
				label: {
					column: "overThreshold",
					kind: "proxy",
					source: "harness-compaction",
				},
			},
			rows: [
				{ pYes: 0.9, overThreshold: true },
				{ pYes: 0.2, overThreshold: false },
			],
		});
		expect(run.code).toBe(EXIT_PROXY_LABEL);
		expect(run.stderr).toContain("proxy");
		expect(run.stdout).not.toContain("the block line");
	});

	it("refuses a corpus whose label is not declared", () => {
		const run = fit({
			summary: { model: "test" },
			rows: [{ pYes: 0.9, overThreshold: true }],
		});
		expect(run.code).toBe(EXIT_PROXY_LABEL);
		expect(run.stderr).toContain("undeclared");
	});

	it("fits a corpus labelled by a judgement about the work", () => {
		const run = fit({
			summary: {
				model: "test",
				label: {
					column: "worthSummarising",
					kind: "judgement",
					by: "the principal",
				},
			},
			rows: [
				{ pYes: 0.9, worthSummarising: true },
				{ pYes: 0.8, worthSummarising: true },
				{ pYes: 0.2, worthSummarising: false },
				{ pYes: 0.3, worthSummarising: false },
			],
		});
		expect(run.code).toBe(0);
		expect(run.stdout).toContain("the block line 0.800000");
	});

	it("leaves out the histories that were not judged", () => {
		const run = fit({
			summary: {
				model: "test",
				label: { column: "worthSummarising", kind: "judgement", by: "the principal" },
			},
			rows: [
				{ pYes: 0.9, worthSummarising: true },
				{ pYes: 0.2, worthSummarising: false },
				{ pYes: 0.5, worthSummarising: null },
			],
		});
		expect(run.code).toBe(0);
		expect(run.stdout).toContain("the block line 0.900000");
		expect(run.stdout).not.toContain("0.500000");
	});
});
