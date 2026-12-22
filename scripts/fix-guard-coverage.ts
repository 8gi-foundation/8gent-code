/**
 * Which of our past fixes are now GUARDED by a test that exercises the same subject?
 *
 * The fix-regression ledger asks "did a test arrive WITH this fix?". That is the narrow
 * question. The useful question is "is there a test, anywhere, that would fail if this fix
 * came back?" - and the answer changes over time: a property test written today can guard
 * a fix from months ago.
 *
 * So: for every fix commit, take the subject files it changed, and look for a test that
 * MENTIONS them and was added on or after the fix. That test is the guard. A fix with no
 * such test is still unguarded, and it can come back silently.
 *
 * The mention test is deliberately coarse - a test that names the file is evidence, not
 * proof. It is a work list, not a verdict: the last step is running the test against the
 * pre-fix tree, which the ledger's prove stage does for the cases it can.
 *
 * Usage: bun scripts/fix-guard-coverage.ts [--limit N]
 */

import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const args = process.argv.slice(2);
const limitArg = args.indexOf("--limit");
const LIMIT = limitArg === -1 ? Infinity : Number(args[limitArg + 1] ?? "60");

const REPO = process.cwd();

function git(...gitArgs: string[]): string {
	return execFileSync("git", gitArgs, {
		cwd: REPO,
		encoding: "utf8",
		maxBuffer: 64 * 1024 * 1024,
		stdio: ["ignore", "pipe", "pipe"],
	}).trim();
}

const TEST_RE = /(\.(test|spec)\.[cm]?[jt]sx?$)|(\/__tests__\/)/;
const SUBJECT_RE = /(\.(ts|tsx|js|mjs|cjs))$/;

interface Fix {
	sha: string;
	short: string;
	subject: string;
	date: string;
	subjects: string[];
	guards: string[];
	guardedBy: string[];
}

const shas = git("log", "--grep=^fix", "--format=%H").split("\n").filter(Boolean).slice(0, LIMIT);

/** Every test file in the tree, with the date it was added. */
const tests: Array<{ path: string; added: string }> = [];
for (const path of git("ls-files").split("\n")) {
	if (!path || !TEST_RE.test(path)) continue;
	let added = "";
	try {
		added = git("log", "--diff-filter=A", "-1", "--format=%cs", "--", path);
	} catch {
		added = "";
	}
	tests.push({ path, added });
}

const fixes: Fix[] = [];
for (const sha of shas) {
	const short = git("rev-parse", "--short", sha);
	const subject = git("log", "-1", "--format=%s", sha);
	const date = git("log", "-1", "--format=%cs", sha);
	const files = git("show", "--name-only", "--format=", sha).split("\n").filter(Boolean);
	const subjects = files.filter((f) => SUBJECT_RE.test(f) && !TEST_RE.test(f));
	if (subjects.length === 0) continue;

	const guards: string[] = [];
	const guardedBy: string[] = [];
	for (const test of tests) {
		let src = "";
		try {
			src = readFileSync(join(REPO, test.path), "utf8");
		} catch {
			continue;
		}
		const mentions = subjects.some(
			(s) => src.includes(s) || src.includes(s.split("/").pop() as string),
		);
		if (!mentions) continue;
		guards.push(test.path);
		// a test added on or after the fix is the guard; an older test may also cover it,
		// but it cannot have been written FOR it.
		if (test.added && test.added >= date) guardedBy.push(`${test.path} (${test.added})`);
	}
	fixes.push({ sha, short, subject, date, subjects, guards, guardedBy });
}

const guarded = fixes.filter((f) => f.guardedBy.length > 0);
const unguarded = fixes.filter((f) => f.guardedBy.length === 0);

console.log("## the fix-guard coverage\n");
console.log(`- fix commits with subject files: **${fixes.length}**`);
console.log(`- **guarded** by a test added on or after the fix: **${guarded.length}**`);
console.log(`- **still unguarded**: **${unguarded.length}**`);
console.log();
console.log("| fix | date | guarded by |");
console.log("|---|---|---|");
for (const f of fixes) {
	const mark = f.guardedBy.length > 0 ? "**guarded**" : "**UNGUARDED**";
	const by = f.guardedBy[0] ?? "—";
	console.log(`| \`${f.short}\` ${f.subject} | ${f.date} | ${mark} ${by} |`);
}
console.log();
console.log("### still unguarded — the work list");
for (const f of unguarded) {
	console.log(
		`- \`${f.short}\` ${f.subject} — ${f.subjects.length} subject files, no test names them`,
	);
}
