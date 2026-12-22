#!/usr/bin/env node
/**
 * A module mock outlives the file that set it.
 *
 * bun's `mock.module` rewrites the module registry for the whole process, so a file that
 * mocks a module and never puts it back changes what every file loaded after it sees. The
 * failure does not name the culprit: the file that breaks never mentioned a mock, and the
 * assertion fails at use, in a later file.
 *
 * The tree already learned this and wrote it down, with an incident number, before this
 * check existed: "Keep a plain copy of the real exports and put them back in afterAll, so
 * files that run later in the same process get the real Agent (#294)"
 * (packages/orchestration/child-finishes-own-note.test.ts), and "bun's mock.module is
 * process-wide and outlives the file that set it ... put back whatever was there"
 * (packages/orchestration/provider-pin-paths.test.ts). This enforces it mechanically.
 *
 * `mock.restore()` does NOT satisfy the rule. Measured on bun 1.4.3, same process:
 *
 *   file A: mock.module(spec, () => ({ a: "mocked-a" })); afterAll(() => mock.restore());
 *   file B: import { a } from spec          -> a === "mocked-a"   <- the mock survived
 *   file A: afterAll(() => mock.module(spec, () => realCopy))    -> a === "real-a"
 *
 * So only re-mocking with the real exports puts a module back, and the check accepts
 * only that. A file that reaches for mock.restore() is reported with that reason, not
 * silently passed.
 *
 * Usage: node scripts/check-mock-teardown.mjs [--root=<dir>]
 * Exit:  0 every mock is restored · 1 a mock leaks (or cannot be shown to be restored)
 */
import { readFileSync, readdirSync } from "node:fs";
import { join, relative } from "node:path";
import { skeleton } from "./lib/code-mask.mjs";

const SKIP = new Set([
	"node_modules",
	".git",
	"dist",
	"build",
	"coverage",
	".cache",
	".next",
	".turbo",
	"out",
	"target",
	"vendor",
]);
const TEST_FILE = /\.(?:test|spec)\.[cm]?[jt]sx?$/;

function walk(dir, found = []) {
	let entries;
	try {
		entries = readdirSync(dir, { withFileTypes: true });
	} catch {
		return found;
	}
	for (const entry of entries) {
		if (entry.isDirectory()) {
			if (SKIP.has(entry.name)) continue;
			walk(join(dir, entry.name), found);
		} else if (TEST_FILE.test(entry.name)) {
			found.push(join(dir, entry.name));
		}
	}
	return found;
}

function lineOf(text, index) {
	let line = 1;
	for (let i = 0; i < index && i < text.length; i++) if (text[i] === "\n") line++;
	return line;
}

/** Every afterAll(...)/afterEach(...) call, as [openParenIndex, closeParenIndex]. */
function teardownSpans(skel) {
	const spans = [];
	const re = /(?:^|[^\w$])(?:afterAll|afterEach)\s*\(/g;
	let m;
	while ((m = re.exec(skel))) {
		const open = skel.indexOf("(", m.index);
		let depth = 0;
		let i = open;
		for (; i < skel.length; i++) {
			if (skel[i] === "(") depth++;
			else if (skel[i] === ")") {
				depth--;
				if (depth === 0) break;
			}
		}
		spans.push([open, i]);
	}
	return spans;
}

/** The first argument of a call whose `(` is at openIndex: a string literal or an identifier. */
function firstArg(text, skel, openIndex) {
	let i = openIndex + 1;
	// Whitespace is judged on the original text: in the skeleton a string argument is
	// blanked to spaces, so skipping "whitespace" there walks straight past the specifier.
	while (i < text.length && /\s/.test(text[i])) i++;
	const q = text[i];
	if (q === '"' || q === "'" || q === "`") {
		let j = i + 1;
		let out = "";
		while (j < text.length) {
			if (text[j] === "\\") {
				out += text[j] + (text[j + 1] ?? "");
				j += 2;
				continue;
			}
			if (text[j] === q) {
				return /\\|\$\{/.test(out) ? null : { spec: out, kind: "literal" };
			}
			out += text[j++];
		}
		return null;
	}
	const m = /^[A-Za-z_$][\w$.]*/.exec(skel.slice(i));
	return m ? { spec: m[0], kind: "identifier" } : null;
}

/**
 * An escape hatch that has to say why, and is written beside the call it excuses:
 *   mock-teardown: exempt - <reason>
 * An exemption without a reason is still a violation.
 */
function exemption(text, line) {
	const lines = text.split("\n");
	const window = lines.slice(Math.max(0, line - 3), line + 1).join("\n");
	const bare = /mock-teardown:\s*exempt\b/.test(window);
	const withReason = /mock-teardown:\s*exempt\s*[-–—:]\s*\S.*\S/.test(window);
	return { bare, withReason };
}

function main() {
	const rootArg = process.argv.slice(2).find((a) => a.startsWith("--root="));
	const root = rootArg ? rootArg.slice("--root=".length) : process.cwd();
	const files = walk(root).sort();

	let calls = 0;
	let restored = 0;
	let filesWithMocks = 0;
	const violations = [];

	for (const file of files) {
		let text;
		try {
			text = readFileSync(file, "utf8");
		} catch {
			continue;
		}
		if (!text.includes("mock.module")) continue;
		const skel = skeleton(text);
		const spans = teardownSpans(skel);
		const inTeardown = (index) => spans.some(([a, b]) => index > a && index < b);
		const entries = [];
		const re = /mock\.module\s*\(/g;
		let m;
		while ((m = re.exec(skel))) {
			entries.push({
				index: m.index,
				line: lineOf(text, m.index),
				arg: firstArg(text, skel, m.index + m[0].length - 1),
			});
		}
		if (entries.length === 0) continue;
		filesWithMocks++;

		const mockRestoreInTeardown = spans.some(([a, b]) =>
			/mock\.restore\s*\(/.test(skel.slice(a, b)),
		);

		for (const entry of entries) {
			calls++;
			if (inTeardown(entry.index)) {
				restored++;
				continue;
			}
			const where = `${relative(root, file).split("\\").join("/")}:${entry.line}`;
			if (!entry.arg) {
				violations.push({
					where,
					why: "the first argument is not a specifier this check can compare, so the mock cannot be shown to be restored",
				});
				continue;
			}
			const { bare, withReason } = exemption(text, entry.line);
			if (withReason) {
				restored++;
				continue;
			}
			if (bare) {
				violations.push({ where, why: "mock-teardown: exempt needs a reason after a dash" });
				continue;
			}
			const partner = entries.some(
				(other) =>
					other !== entry &&
					other.arg &&
					other.arg.spec === entry.arg.spec &&
					inTeardown(other.index),
			);
			if (partner) {
				restored++;
				continue;
			}
			violations.push({
				where,
				why: mockRestoreInTeardown
					? `specifier ${JSON.stringify(entry.arg.spec)} is mocked and only mock.restore() runs in a teardown hook - measured, that does not restore a module mock. Re-mock it with the real exports.`
					: `specifier ${JSON.stringify(entry.arg.spec)} is mocked and no afterAll/afterEach re-mocks it, so every file loaded after this one gets the stub`,
			});
		}
	}

	for (const v of violations) console.error(`[mock-teardown] LEAK ${v.where} - ${v.why}`);

	if (violations.length) {
		console.error(
			`[mock-teardown] ${violations.length} module mock(s) leak into later files: ${calls} call(s) in ${filesWithMocks} file(s), ${restored} restored`,
		);
		process.exit(1);
	}
	console.log(
		`[mock-teardown] ${calls} call(s) in ${filesWithMocks} file(s), all restored - a module mock outlives the file that set it, so each one is put back`,
	);
}

main();
