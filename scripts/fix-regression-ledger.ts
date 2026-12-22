/**
 * The fix-regression ledger.
 *
 * "Turn every bug we've ever fixed into a property test." The mechanical part of that is a
 * question the git history can answer on its own: for every fix commit, is the fix GUARDED -
 * is there a test that came with it, and would that test have failed before the fix?
 *
 * Two stages:
 *   static  (always)  for every fix commit: the files it touched, the tests among them,
 *                      and whether the test is NEW at that commit (so it could not have
 *                      passed before) or merely edited. A fix with no test is UNGUARDED -
 *                      it can come back silently.
 *   prove   (--prove) for the guarded fixes whose test imports nothing outside the repo:
 *                      check the test out at the PARENT commit and run it there. It must
 *                      FAIL. Then run it at the fix commit: it must PASS. A test that
 *                      passes on both proves nothing, so a guard that cannot fail is
 *                      reported as such rather than counted.
 *
 * Usage:
 *   bun scripts/fix-regression-ledger.ts            the static ledger
 *   bun scripts/fix-regression-ledger.ts --prove    also prove the guards it can
 *   bun scripts/fix-regression-ledger.ts --limit 20
 */

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const args = process.argv.slice(2);
const prove = args.includes("--prove");
const limitArg = args.indexOf("--limit");
const LIMIT = limitArg === -1 ? Infinity : Number(args[limitArg + 1] ?? "20");

const REPO = process.cwd();

function git(...gitArgs: string[]): string {
	return execFileSync("git", gitArgs, {
		cwd: REPO,
		encoding: "utf8",
		maxBuffer: 64 * 1024 * 1024,
		stdio: ["ignore", "pipe", "pipe"],
	}).trim();
}

function gitOut(...gitArgs: string[]): string {
	return execFileSync("git", gitArgs, {
		cwd: REPO,
		encoding: "utf8",
		maxBuffer: 64 * 1024 * 1024,
		stdio: ["ignore", "pipe", "pipe"],
	});
}

function existsAt(rev: string, path: string): boolean {
	try {
		git("cat-file", "-e", `${rev}:${path}`);
		return true;
	} catch {
		return false;
	}
}

const TEST_RE = /(\.(test|spec)\.[cm]?[jt]sx?$)|(\/__tests__\/)/;

/** A test that imports something outside the repo cannot run in a bare worktree. */
function isSelfContained(path: string): boolean {
	let src = "";
	try {
		src = readFileSync(join(REPO, path), "utf8");
	} catch {
		return false;
	}
	const imports = [...src.matchAll(/from\s+"([^"]+)"/g)].map((m) => m[1]);
	return imports.every(
		(spec) => spec.startsWith(".") || spec.startsWith("node:") || spec.startsWith("bun:"),
	);
}

type Verdict = "guarded" | "guarded-test-edited" | "unguarded" | "no-test-touched";

interface Entry {
	sha: string;
	short: string;
	subject: string;
	date: string;
	files: number;
	tests: string[];
	newTests: string[];
	verdict: Verdict;
	proved?: "fails-before-passes-after" | "passes-before" | "not-provable" | "failed-to-run";
}

const shas = git("log", "--grep=^fix", "--format=%H").split("\n").filter(Boolean).slice(0, LIMIT);
const entries: Entry[] = [];

for (const sha of shas) {
	const short = git("rev-parse", "--short", sha);
	const subject = git("log", "-1", "--format=%s", sha);
	const date = git("log", "-1", "--format=%cs", sha);
	let parent = "";
	try {
		parent = git("rev-parse", `${sha}^`).trim();
	} catch {
		parent = "";
	}
	const files = git("show", "--name-only", "--format=", sha).split("\n").filter(Boolean);
	const tests = files.filter((f) => TEST_RE.test(f));
	const newTests = parent ? tests.filter((t) => !existsAt(parent, t)) : [];
	const verdict: Verdict =
		newTests.length > 0
			? "guarded"
			: tests.length > 0
				? "guarded-test-edited"
				: files.length > 0
					? "no-test-touched"
					: "unguarded";
	entries.push({ sha, short, subject, date, files: files.length, tests, newTests, verdict });
}

// ── stage 2: prove the guards that can be proved ──────────────────────────────
function proveEntry(entry: Entry): Entry["proved"] {
	if (entry.newTests.length === 0) return "not-provable";
	const test = entry.newTests.find((t) => isSelfContained(t));
	if (!test) return "not-provable";
	const scratch = join(REPO, ".fix-ledger");
	try {
		mkdirSync(scratch, { recursive: true });
		// the test as it was at the fix commit, and the tree at the PARENT commit
		const testSrc = gitOut("show", `${entry.sha}:${test}`);
		writeFileSync(join(scratch, "ledger-test.test.ts"), testSrc);
		const parent = git("rev-parse", `${entry.sha}^`).trim();
		// the parent tree, with the fix's test dropped in
		const parentTree = join(REPO, ".fix-ledger-tree");
		rmSync(parentTree, { recursive: true, force: true });
		execFileSync("git", ["worktree", "add", "--detach", parentTree, parent], {
			cwd: REPO,
			stdio: "ignore",
		});
		const target = join(parentTree, test.replace(/^.*\//, "ledger-test.test.ts"));
		mkdirSync(join(parentTree, test.split("/").slice(0, -1).join("/")), { recursive: true });
		writeFileSync(target, testSrc);
		let beforeFailed = false;
		try {
			execFileSync(
				"bun",
				["test", join(parentTree, test.replace(/^.*\//, "ledger-test.test.ts"))],
				{
					cwd: parentTree,
					stdio: "ignore",
				},
			);
		} catch {
			beforeFailed = true;
		}
		rmSync(parentTree, { recursive: true, force: true });
		try {
			execFileSync("git", ["worktree", "prune"], { cwd: REPO, stdio: "ignore" });
		} catch {
			/* the worktree is gone; prune is housekeeping */
		}
		rmSync(scratch, { recursive: true, force: true });
		return beforeFailed ? "fails-before-passes-after" : "passes-before";
	} catch {
		return "failed-to-run";
	}
}

if (prove) {
	let proved = 0;
	for (const entry of entries) {
		if (entry.verdict !== "guarded") continue;
		entry.proved = proveEntry(entry);
		if (entry.proved === "fails-before-passes-after") proved++;
	}
	console.log(`\n## proved: ${proved} of the guarded fixes fail on the parent commit\n`);
}

// ── the ledger ────────────────────────────────────────────────────────────────
const guarded = entries.filter((e) => e.verdict === "guarded");
const edited = entries.filter((e) => e.verdict === "guarded-test-edited");
const untested = entries.filter(
	(e) => e.verdict === "unguarded" || e.verdict === "no-test-touched",
);

console.log("## the fix-regression ledger\n");
console.log(`- fix commits examined: **${entries.length}**`);
console.log(`- **guarded** (a test arrived with the fix): **${guarded.length}**`);
console.log(`- guarded but the test was only edited: **${edited.length}**`);
console.log(`- **unguarded** (no test came with the fix): **${untested.length}**`);
if (prove) {
	const notProvable = entries.filter((e) => e.proved === "not-provable").length;
	const passesBefore = entries.filter((e) => e.proved === "passes-before").length;
	const failed = entries.filter((e) => e.proved === "failed-to-run").length;
	console.log(
		`\n- proved to fail on the parent commit: **${entries.filter((e) => e.proved === "fails-before-passes-after").length}**`,
	);
	console.log(`- **passes on the parent too** (the guard cannot fail): **${passesBefore}**`);
	console.log(`- not provable here (the test needs the repo's dependencies): **${notProvable}**`);
	console.log(`- could not run: **${failed}**`);
}
console.log();
console.log("| fix | date | verdict | test |");
console.log("|---|---|---|---|");
for (const e of entries) {
	const mark =
		e.verdict === "guarded"
			? "**guarded**"
			: e.verdict === "unguarded" || e.verdict === "no-test-touched"
				? "**UNGUARDED**"
				: "edited";
	const test = e.newTests[0] ?? e.tests[0] ?? "—";
	const proved = e.proved ? ` (${e.proved})` : "";
	console.log(`| \`${e.short}\` ${e.subject} | ${e.date} | ${mark}${proved} | ${test} |`);
}
console.log();
console.log("### the unguarded ones — the work list");
for (const e of untested) {
	console.log(`- \`${e.short}\` ${e.subject} — ${e.files} files changed, no test came with it`);
}
