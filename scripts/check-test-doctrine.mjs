#!/usr/bin/env node
/**
 * check-test-doctrine.mjs - refuses an assertion on the text of a file.
 *
 * The doctrine: test what a consumer observes. `expect(readFileSync("scripts/x.sh", "utf8")).toContain("--flag")`
 * observes the source of the thing, not the thing - it passes when the file is right and the program is broken,
 * and it fails when someone renames a local variable. The observable version runs the program and reads its output.
 *
 * The doctrine is a filter, not a ban. Two shapes are legitimate:
 *   - a claim with no runtime observable ("the installer embeds the same key as the client" can only be read)
 *   - a drift check that sits beside the behavioural test, so the four copies cannot silently diverge
 * So the rule is a ratchet: every current occurrence is recorded in the baseline with a reason, and a NEW one
 * must be re-earned or deleted. Nothing is silently exempt.
 *
 * Detected: an assertion on text that came from readFileSync, either inline or through a variable.
 * Not detected: an assertion on a response body, a spawned process's stdout, or a template string. Those are byte
 * comparisons whose subject is behaviour, and a checker that flagged them would train people to ignore it.
 *
 * Usage: node scripts/check-test-doctrine.mjs [--root DIR] [--baseline FILE] [--write-baseline]
 * Exit: 0 the rule holds (no new assertion) · 1 a new assertion was added · 2 the baseline is unusable
 */
import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { join, relative, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const EXIT_OK = 0;
const EXIT_NEW_VIOLATION = 1;
const EXIT_BAD_BASELINE = 2;
const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = dirname(HERE);

const SKIP = new Set([
	"node_modules",
	".git",
	"dist",
	"build",
	"coverage",
	".bun",
	".cache",
	"public",
	"__pycache__",
	"vendor",
]);
const TEST_FILE = /\.test\.(ts|tsx|mjs|js)$/;
const SOURCE_DIRS = ["scripts", "tests", "packages", "apps"];

/** The value read out of a file, in an assignment: const src = readFileSync(...) */
const ASSIGN = /(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=\n]+)?=\s*(?:await\s+)?readFileSync\s*\(/;
/** The value read out of a file, inline: expect(readFileSync(...))... */
const INLINE = /expect\s*\(\s*(?:await\s+)?readFileSync\s*\(/;
/** How far after an assignment its assertion may sit (a call can be formatted over several lines). */
const WINDOW = 14;
/** Which assertions count: the text-first matchers, and equality against a literal. */
const MATCHERS = ["toContain", "toMatch", "toInclude", "toStartWith", "toEndWith", "toBe", "toEqual"];

function walk(dir, out = []) {
	if (!existsSync(dir)) return out;
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		if (entry.isDirectory()) {
			if (SKIP.has(entry.name)) continue;
			walk(join(dir, entry.name), out);
		} else if (TEST_FILE.test(entry.name)) {
			out.push(join(dir, entry.name));
		}
	}
	return out;
}

function normalize(s) {
	return s.replace(/\s+/g, " ").trim().slice(0, 200);
}

function lineOf(text, index) {
	let n = 1;
	for (let i = 0; i < index && i < text.length; i++) if (text[i] === "\n") n++;
	return n;
}

/**
 * Which characters are code, and which are inside a string or a comment.
 *
 * A fixture body is a string that contains the shape this checker refuses - `write("x.test.ts", "expect(readFileSync(...))")`
 * in the checker's own test is the first example. Flagging it would be a false positive on every test that builds a
 * fixture, and a checker that cries wolf gets baselined into silence. Comments need the same treatment because an
 * apostrophe in prose ("the consumer's view") would otherwise open a string that never closes.
 */
function codeMask(text) {
	const mask = new Uint8Array(text.length).fill(1);
	let i = 0;
	while (i < text.length) {
		const c = text[i];
		if (c === "/" && text[i + 1] === "/") {
			while (i < text.length && text[i] !== "\n") mask[i++] = 0;
			continue;
		}
		if (c === "/" && text[i + 1] === "*") {
			const end = text.indexOf("*/", i + 2);
			const stop = end === -1 ? text.length : end + 2;
			while (i < stop) mask[i++] = 0;
			continue;
		}
		if (c === '"' || c === "'" || c === "`") {
			const quote = c;
			mask[i++] = 0;
			while (i < text.length) {
				if (text[i] === "\\") {
					mask[i++] = 0;
					if (i < text.length) mask[i++] = 0;
					continue;
				}
				if (text[i] === quote) {
					mask[i++] = 0;
					break;
				}
				mask[i++] = 0;
			}
			continue;
		}
		i++;
	}
	return mask;
}

/** Every assertion in this file whose subject is text read out of a file. */
function findAssertions(file, text) {
	const found = [];
	const lines = text.split("\n");
	const mask = codeMask(text);
	const lineStart = [];
	let offset = 0;
	for (const line of lines) {
		lineStart.push(offset);
		offset += line.length + 1;
	}
	const isCode = (absIndex) => absIndex >= 0 && absIndex < mask.length && mask[absIndex] === 1;

	for (let i = 0; i < lines.length; i++) {
		const line = lines[i];

		// inline
		const inl = INLINE.exec(line);
		if (inl) {
			const window = lines.slice(i, i + 3).join(" ");
			if (isCode(lineStart[i] + inl.index) && MATCHERS.some((m) => new RegExp(`\\.${m}\\s*\\(`).test(window))) {
				found.push({ file, line: i + 1, assert: normalize(line) });
			}
			continue;
		}

		// through a variable
		const asg = ASSIGN.exec(line);
		if (!asg) continue;
		if (!isCode(lineStart[i] + asg.index)) continue;
		const name = asg[1];
		const assertion = new RegExp(
			`expect\\s*\\(\\s*${name.replace(/\$/g, "\\$")}\\s*\\)\\s*\\.\\s*(?:not\\s*\\.\\s*)?(${MATCHERS.join("|")})\\s*\\(`,
		);
		for (let j = i; j < Math.min(lines.length, i + WINDOW); j++) {
			const hit = assertion.exec(lines[j]);
			if (hit && isCode(lineStart[j] + hit.index)) {
				found.push({ file, line: j + 1, assert: normalize(lines[j]) });
				break;
			}
		}
	}
	return found;
}

function collect(root) {
	const violations = [];
	for (const dir of SOURCE_DIRS) {
		for (const file of walk(join(root, dir))) {
			const rel = relative(root, file).split("\\").join("/");
			const text = readFileSync(file, "utf8");
			if (!text.includes("readFileSync")) continue;
			violations.push(...findAssertions(rel, text));
		}
	}
	return violations;
}

function loadBaseline(path) {
	if (!existsSync(path)) return { entries: [], missing: true };
	try {
		const parsed = JSON.parse(readFileSync(path, "utf8"));
		if (!Array.isArray(parsed.entries)) throw new Error("no entries array");
		return { entries: parsed.entries, missing: false };
	} catch (err) {
		console.error(`[test-doctrine] the baseline at ${path} cannot be read: ${err.message}`);
		return null;
	}
}

function key(file, assert) {
	return `${file}\u0000${assert}`;
}

function main() {
	const argv = process.argv.slice(2);
	const opt = (name, fallback) => {
		const i = argv.indexOf(name);
		return i === -1 ? fallback : argv[i + 1];
	};
	const root = opt("--root", REPO_ROOT);
	const baselinePath = opt("--baseline", join(REPO_ROOT, "scripts", "test-doctrine-baseline.json"));
	const violations = collect(root);

	if (argv.includes("--write-baseline")) {
		const counts = new Map();
		for (const v of violations) {
			const k = key(v.file, v.assert);
			const e = counts.get(k) ?? { file: v.file, assert: v.assert, count: 0 };
			e.count += 1;
			counts.set(k, e);
		}
		const entries = [...counts.values()].map((e) => ({
			...e,
			reason: "read before the doctrine was enforced: re-earn it against a runtime observable when you touch it, or delete it",
		}));
		entries.sort((a, b) => (a.file === b.file ? a.assert.localeCompare(b.assert) : a.file.localeCompare(b.file)));
		const body = {
			note: "Known assertions on file text (readFileSync). Regenerate with --write-baseline only when you have re-read the entries: this file is the list of claims nobody has re-earned yet.",
			generated: new Date().toISOString().slice(0, 10),
			entries,
		};
		writeFileSync(baselinePath, `${JSON.stringify(body, null, "\t")}\n`);
		console.log(`[test-doctrine] wrote ${entries.length} known assertion(s) to ${relative(root, baselinePath)}`);
		return EXIT_OK;
	}

	const baseline = loadBaseline(baselinePath);
	if (!baseline) return EXIT_BAD_BASELINE;
	if (baseline.missing) {
		// No baseline is not "cannot say": every occurrence is new by definition, and the useful answer is the
		// list plus how to seed the ratchet - not a refusal to look.
		console.error(
			`[test-doctrine] no baseline yet at ${baselinePath}: every assertion below counts as new. Seed the ratchet with --write-baseline once you have re-read them.`,
		);
	}

	// The ratchet is a multiset comparison: an assertion listed once may appear once. A second copy is new.
	const budget = new Map();
	for (const e of baseline.entries) budget.set(key(e.file, e.assert), e.count ?? 1);
	const seen = new Map();
	const fresh = [];
	for (const v of violations) {
		const k = key(v.file, v.assert);
		const used = (seen.get(k) ?? 0) + 1;
		seen.set(k, used);
		if (used > (budget.get(k) ?? 0)) fresh.push(v);
	}
	const stale = [];
	for (const [k, allowed] of budget) {
		if ((seen.get(k) ?? 0) < allowed) stale.push(k.split("\u0000")[0]);
	}

	for (const v of fresh) {
		console.error(`[test-doctrine] NEW violation: ${v.file}:${v.line}  ${v.assert}`);
	}
	if (fresh.length) {
		console.error(
			`[test-doctrine] ${fresh.length} new assertion(s) on a file's text. Assert what a consumer observes - run the program and read its output - or, if there is no runtime observable, add it to scripts/test-doctrine-baseline.json with why.`,
		);
		return EXIT_NEW_VIOLATION;
	}
	if (stale.length) {
		console.log(`[test-doctrine] ${stale.length} known assertion(s) are gone; --write-baseline would drop them`);
	}
	console.log(
		`[test-doctrine] ${violations.length} violation(s), 0 new, ${violations.length} known - the rule holds`,
	);
	return EXIT_OK;
}

if (process.argv[1] && process.argv[1].endsWith("check-test-doctrine.mjs")) {
	process.exit(main());
}
