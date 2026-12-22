/**
 * from-evidence.mjs - lint a Markdown evidence table so a lesson cannot be
 * recorded loosely and silently.
 *
 * WHY THIS EXISTS
 * ---------------
 * Every row in the evidence file is the same shape: an instrument reported
 * something, and the report was wrong. Row 2 was "5,850 excluded files" when
 * the truth was 9. Row 5 was "No syntax errors" when the truth was an index
 * bug that filtered out every code. A row that records "it failed" with an
 * empty truth cell is indistinguishable from a row that recorded what actually
 * happened, so reading the table later teaches nothing and no diff shows that
 * the row got worse.
 *
 * AN EMPTY CELL IS AN UNRECORDED OBSERVATION
 * ------------------------------------------
 * The hazard is silence, so silence is what gets rejected. A blank cell is not
 * "nothing to say", it is "nobody said". Rows 3 and 5 shipped green precisely
 * because the thing that was wrong was never written down anywhere.
 *
 * EVERY MODE MUST FAIL
 * --------------------
 * Missing file, unreadable file, no table, a table with no rows, and a
 * malformed row all exit non-zero. A checker that cannot read its input
 * reports success, which is the behaviour the evidence file already records
 * twice: a regex matching a format the tool never emits (row 3), and an
 * off-by-one index filtering out every code (row 5). Both were rc=0 and both
 * shipped.
 *
 * EXIT CODES
 * ----------
 *   0  every row is well formed
 *   2  at least one malformed row, every offending line listed
 *   3  the file is missing, unreadable, or contains no table at all
 *
 * 3 is printed as a CANNOT VERIFY banner and never contains the word CLEAN,
 * so a missing file cannot be mistaken for a pass by anything reading the
 * output, including a person skimming it.
 *
 * Run: bun scripts/from-evidence.mjs <file.md>
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

/** The four columns a row must declare, in order. */
export const REQUIRED_COLUMNS = 4;

/** Which way the error pointed. Green ships silently; alarm gets re-checked. */
export const DIRECTIONS = ["green", "alarm", "mixed"];

/**
 * Tokens that make a reported cell concrete rather than prose.
 *
 * A concrete cell carries an artefact you could go and check: a token, a
 * count, a path, a quoted line, an operator. `rc=0`, `157/158`,
 * `2026-10-14T07:43:26+01:00`, `['ubuntu-latest:host']` and `verify-fresh.sh`
 * all match. `it failed`, `wrong output`, `looked fine` and `several` match
 * nothing here, which is the point.
 */
export const ARTEFACT_PATTERNS = [
	/\d/, // any count, size, index, hash or timestamp
	/`[^`]+`/, // a code span with content
	/["'][^"']*(?:\d|[^\s\w])[^"']*["']/, // a quoted string carrying a digit or punctuation
	/["'][^"']*(?:\s+\S+){2,}[^"']*["']/, // or a quoted line of three or more words
	/[\w.-]+\/[\w./-]+/, // a path
	/[\w-]+\.[A-Za-z][\w]{1,4}\b/, // a filename with an extension
	/\b[A-Za-z_][\w.[\]<>-]*=[^\s=]+/, // key=value, e.g. rc=0
	/[[{][^\s[\]{}]+[\]}]/, // a literal group, e.g. ['ubuntu-latest:host']
	/=>|->|::/, // an operator-shaped token
];

/** A table row is any line that opens with a pipe. */
const TABLE_ROW = /^\s*\|/;

/** The header separator, e.g. `| --- | --- | --- | --- |`. */
const SEPARATOR_ROW = /^\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?$/;

/** Trailing token of a cell, if it is a direction. */
function trailingDirection(cell) {
	const tokens = cell.replace(/[`*]/g, "").split(/\s+/).filter(Boolean);
	const last = tokens.length ? tokens[tokens.length - 1].replace(/[.,;:!?]+$/, "") : "";
	const lower = last.toLowerCase();
	return DIRECTIONS.includes(lower) ? lower : null;
}

/** Strip the trailing direction token so it cannot be mistaken for evidence. */
function withoutDirection(cell) {
	return trailingDirection(cell) === null
		? cell
		: cell.replace(/[\s]*[`*]*\w+[`*]*\s*$/, "").trim();
}

/** True when the cell names something that could have been observed. */
export function isConcrete(cell) {
	return ARTEFACT_PATTERNS.some((pattern) => pattern.test(cell));
}

/**
 * Split a pipe row into cells.
 *
 * Escaped pipes stay inside their cell, so `a \| b` is one cell, not two. A
 * leading and trailing pipe are table furniture, not empty cells, which is why
 * they are dropped here and an empty cell elsewhere still means empty.
 */
export function splitCells(line) {
	const cells = [];
	let current = "";
	for (let i = 0; i < line.length; i += 1) {
		const ch = line[i];
		if (ch === "\\" && line[i + 1] === "|") {
			current += "\\|";
			i += 1;
			continue;
		}
		if (ch === "|") {
			cells.push(current);
			current = "";
			continue;
		}
		current += ch;
	}
	cells.push(current);
	if (cells.length > 1 && cells[0].trim() === "") cells.shift();
	if (cells.length > 1 && cells[cells.length - 1].trim() === "") cells.pop();
	return cells.map((cell) => cell.trim());
}

const STYLE_RULES = [
	{ code: "U+2014", test: /—/, name: "em dash (U+2014)", hint: 'use "--"' },
	{ code: "U+2018", test: /‘/, name: "curly quote (U+2018)", hint: "use '" },
	{ code: "U+2019", test: /’/, name: "curly quote (U+2019)", hint: "use '" },
	{ code: "U+201C", test: /“/, name: "curly quote (U+201C)", hint: "use '\"" },
	{ code: "U+201D", test: /”/, name: "curly quote (U+201D)", hint: "use '\"" },
];

/**
 * Style rules that survive a copy-paste and keep a diff readable.
 *
 * Em dashes and curly quotes are invisible differences to a reviewer scanning
 * for content, so they get silently introduced and never removed. A colon
 * followed by a space is the cheapest possible mid-sentence break and the one
 * that survives round-tripping through a terminal worst.
 *
 * Fenced code is skipped, and so is the table separator row: those are
 * structure, not prose.
 */
function styleProblems(lines, problems) {
	let fence = null;
	lines.forEach((line, index) => {
		const fenceMatch = line.match(/^\s*(```|~~~)/);
		if (fenceMatch) {
			if (fence === null) fence = fenceMatch[1];
			else if (line.trim().startsWith(fence)) fence = null;
			return;
		}
		if (fence !== null) return;
		if (SEPARATOR_ROW.test(line) && TABLE_ROW.test(line)) return;
		for (const rule of STYLE_RULES) {
			if (rule.test.test(line)) {
				problems.push({
					line: index + 1,
					reason: `style: ${rule.name}`,
					detail: `${rule.hint} in ${truncate(line)}`,
				});
			}
		}
		if (line.includes(": ")) {
			problems.push({
				line: index + 1,
				reason: 'style: mid-sentence colon ": "',
				detail: truncate(line),
			});
		}
	});
}

/** Shorten a line for a one-line diagnostic. */
function truncate(line) {
	const flat = line.trim();
	return flat.length > 72 ? `${flat.slice(0, 69)}...` : flat;
}

/** Find the header/separator pair that starts the evidence table. */
function findTable(lines) {
	for (let i = 0; i + 1 < lines.length; i += 1) {
		if (!TABLE_ROW.test(lines[i])) continue;
		if (!SEPARATOR_ROW.test(lines[i + 1])) continue;
		const rows = [];
		for (let j = i + 2; j < lines.length && TABLE_ROW.test(lines[j]); j += 1) {
			rows.push({ line: j + 1, cells: splitCells(lines[j]) });
		}
		return { header: { line: i + 1, cells: splitCells(lines[i]) }, rows };
	}
	return null;
}

/**
 * Lint an evidence document.
 *
 * Returns every offending line rather than stopping at the first, because the
 * point of a lint is that one run tells you everything that is wrong.
 *
 * @param {string} text the whole document
 * @returns {{exitCode: number, problems: Array<{line: number, reason: string, detail: string}>, checked: number}}
 */
export function lintEvidence(text) {
	const lines = text.split(/\r?\n/);
	const problems = [];
	styleProblems(lines, problems);

	const table = findTable(lines);
	if (table === null) {
		return { exitCode: 3, problems, checked: 0, fatal: "no table found" };
	}

	const headerCells = table.header.cells;
	if (headerCells.length !== REQUIRED_COLUMNS || headerCells.some((c) => c === "")) {
		problems.push({
			line: table.header.line,
			reason: `header does not declare ${REQUIRED_COLUMNS} columns`,
			detail: `found ${headerCells.length} (${headerCells.join(" | ")})`,
		});
	}

	if (table.rows.length === 0) {
		// A header with no rows is a lint that passed nothing. That is not a
		// pass, it is an absence of evidence wearing the costume of one.
		problems.push({
			line: table.header.line,
			reason: "table has no data rows",
			detail: "a header alone records no instance; nothing was verified",
		});
		return { exitCode: 2, problems, checked: 0, fatal: null };
	}

	const seen = new Set();
	let expected = 1;

	for (const row of table.rows) {
		const at = row.line;
		const cells = row.cells;

		if (cells.length !== REQUIRED_COLUMNS) {
			problems.push({
				line: at,
				reason: `row has ${cells.length} cells, expected ${REQUIRED_COLUMNS}`,
				detail: cells.join(" | "),
			});
		}

		const labels = ["#", "instance", "reported", "actually true"];
		cells.slice(0, REQUIRED_COLUMNS).forEach((cell, index) => {
			if (cell === "") {
				problems.push({
					line: at,
					reason: `empty cell: ${labels[index]}`,
					detail: "an empty cell is an unrecorded observation, not nothing to say",
				});
			}
		});

		const numberCell = cells[0] ?? "";
		const number = Number.parseInt(numberCell.replace(/^#/, ""), 10);
		if (numberCell === "" || !/^#?\d+$/.test(numberCell) || Number.isNaN(number)) {
			problems.push({
				line: at,
				reason: "row number is not an integer",
				detail: `found "${numberCell}"`,
			});
		} else if (seen.has(number)) {
			problems.push({
				line: at,
				reason: `duplicate row number ${number}`,
				detail: `already used at or before line ${at}`,
			});
		} else if (number !== expected) {
			problems.push({
				line: at,
				reason: `row number gap: expected ${expected}, found ${number}`,
				detail: "a deleted row would silently invalidate every citation to it",
			});
		} else {
			expected += 1;
		}
		if (!Number.isNaN(number)) seen.add(number);

		const reported = cells[2] ?? "";
		if (reported !== "") {
			const direction = trailingDirection(reported);
			if (direction === null) {
				problems.push({
					line: at,
					reason: "missing direction token",
					detail: `the reported cell must end with one of ${DIRECTIONS.join("|")}`,
				});
			}
			const evidence = withoutDirection(reported);
			if (evidence !== "" && !isConcrete(evidence)) {
				problems.push({
					line: at,
					reason: "vague reported value",
					detail: `"${truncate(evidence)}" names no token, count, path or quoted output`,
				});
			}
		}
	}

	return {
		exitCode: problems.length > 0 ? 2 : 0,
		problems,
		checked: table.rows.length,
		fatal: null,
	};
}

function reportProblems(problems) {
	for (const problem of problems) {
		console.error(`line ${problem.line}: ${problem.reason} - ${problem.detail}`);
	}
}

async function main(argv) {
	const file = argv[0];

	if (file === undefined) {
		console.error("usage: bun scripts/from-evidence.mjs <file.md>");
		console.error("EVIDENCE LINT - CANNOT VERIFY: no file given, so nothing was checked");
		process.exitCode = 3;
		return;
	}

	let text;
	try {
		text = readFileSync(resolve(file), "utf8");
	} catch (error) {
		console.error(`EVIDENCE LINT - CANNOT VERIFY: ${file} could not be read (${error.code})`);
		console.error("This is not a pass. No row was checked, so no row is verified.");
		process.exitCode = 3;
		return;
	}

	const result = lintEvidence(text);

	if (result.exitCode === 3) {
		console.error(`EVIDENCE LINT - CANNOT VERIFY: ${file} (${result.fatal})`);
		console.error("This is not a pass. No row was checked, so no row is verified.");
		process.exitCode = 3;
		return;
	}

	if (result.exitCode === 0) {
		console.log(`EVIDENCE LINT - CLEAN: ${result.checked} rows in ${file}`);
		process.exitCode = 0;
		return;
	}

	console.error(`EVIDENCE LINT - MALFORMED: ${result.problems.length} problem(s) in ${file}`);
	reportProblems(result.problems);
	console.error(`EVIDENCE LINT - MALFORMED: ${result.checked} row(s) checked, none trusted`);
	process.exitCode = 2;
}

// Only run when executed, so lintEvidence above can be unit-tested.
if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
	await main(process.argv.slice(2));
}
