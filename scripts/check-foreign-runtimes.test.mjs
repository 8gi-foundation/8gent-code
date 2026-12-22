#!/usr/bin/env bun
/**
 * Acceptance tests for check-foreign-runtimes.mjs.
 *
 * WHAT IS UNDER TEST
 * ------------------
 * A gate that declares the foreign-runtime (Swift, Python) perimeter of
 * /home/artale/wide and fails when the tree and the declaration disagree.
 * The failure mode this suite exists to catch is not "the checker returned the
 * wrong number". It is: THE CHECKER REPORTS SUCCESS WHILE MEASURING NOTHING.
 * An instrument that cannot tell "45 files checked, all present" apart from
 * "0 files checked" is indistinguishable from an instrument that is broken.
 *
 * So the assertions that matter most are CASE 3 and CASE 6, not CASE 1:
 *   - a manifest the checker cannot read must never look like a pass;
 *   - a run that measured zero files must never look like a run that measured
 *     forty-five.
 * CASE 6C below is a deliberately pinned canary recording where the checker
 * currently falls short. It is pinned so the gap cannot be closed silently.
 *
 * HOW THE FIXTURES ARE BUILT
 * --------------------------
 * Fixture repositories and mutated manifests live in a scratch directory in
 * the OS temp directory. NOTHING is written into /home/artale/wide:
 * the checker is read-only by construction (ls-tree/grep/rev-parse/show/
 * cat-file only), and these tests add no checkout, branch, commit or worktree
 * to that clone. The real manifest is only ever READ; every mutation is written
 * to a copy.
 *
 * Running this
 * ------------
 *   bun test scripts/check-foreign-runtimes.test.mjs
 *
 * From the repository root, with any bun. The real-repository cases resolve the
 * repository from this file's own location, so they run on the checkout that
 * ships the check rather than on one path on one machine. When no git checkout
 * is reachable they fail loudly rather than skipping: a silent skip of the most
 * important test would be the exact failure this suite exists to detect.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** The bun running this suite, so the checker is exercised on the same runtime. */
const BUN = process.execPath;

/** Colocated with the manifest, never inside the repository under test. */
const BASE_DIR = import.meta.dir;
const CHECKER = join(BASE_DIR, "check-foreign-runtimes.mjs");
// The manifest lives in config/, not beside this script. The checker takes
// --manifest explicitly; the suite must point at the same place the shipped
// check will: the repository config directory.
const REAL_MANIFEST = join(BASE_DIR, "..", "config", "foreign-runtimes.json");

// The repository under test is the one this file ships in, resolved from the
// file's own location.
//
// It used to be the absolute path of the machine the suite was written on. That
// made every real-repository case pass in exactly one place: in CI the suite
// errored on `git -C /home/artale/wide rev-parse HEAD` while evaluating the
// module-level PINNED_SHA, so the whole file was reported as a single error and
// its 30 assertions never ran. A suite that cannot run anywhere but its author's
// laptop does not test the shipped check - it tests the laptop.
const REAL_REPO = join(BASE_DIR, "..");

/** sha the manifest and the brief were both pinned to. */
// PINNED_SHA moved 235c420c357e -> 4dde4d3f11f0 on 2026-10-21: the manifest was
// re-measured against the tree the check ships on. Zero foreign files and
// zero call-site drift across the two SHAs, so this is a re-point, not a
// re-derivation. The pin exists to catch a manifest that moved WITHOUT the
// suite noticing; moving it deliberately is what it is for.

/**
 * Exit codes, as the checker defines them. Named here so a test asserts on the
 * MEANING of a number rather than on a literal, and so adding a sixth outcome
 * shows up as a name that is missing rather than as an unexplained failure.
 *
 *   0  pass: everything declared was found and matched
 *   2  a real violation: the tree and the manifest disagree
 *   3  the manifest is missing or malformed - the check could not run
 *   4  the repo or sha could not be read - an environment fact
 *   5  ran fine, agreed, and MEASURED NOTHING - the outcome this suite exists
 *      to keep distinct from 0
 */
const EXIT_OK = 0;
const EXIT_VIOLATION = 2;
const EXIT_MANIFEST = 3;
const EXIT_REPO = 4;
const EXIT_UNMEASURED = 5;

/** A real-repo run is ~6s: 45 `git grep` invocations over a 500k-line tree. */
const REAL_REPO_TIMEOUT = 180_000;
const FIXTURE_TIMEOUT = 60_000;

// Scratch lives in the OS temp directory, NOT beside this file.
//
// It used to be `mkdtempSync(join(BASE_DIR, ".fr-test-fixtures-"))`, which put
// a directory of throwaway git repositories INSIDE the repo under test. The
// sibling suites in this repo already use `os.tmpdir()` (see
// scripts/check-invocations.test.mjs), and that is right for a reason that was
// measured rather than assumed: a fixture repository created inside the
// working tree is a git repository inside a git repository, and the Windows
// git refuses it with "detected dubious ownership" the moment the path is
// reached through a UNC path. The symptom was a platform-dependent suite
// failure (30/30 under bun 1.4.3 on Linux, 1 pass under a Windows bun) that
// had nothing to do with the check.
//
// The fixtures are also created with `git init` and committed to, so they are
// no longer scratch files - they are repositories - and repositories do not
// belong in a working tree.
const SCRATCH = mkdtempSync(join(tmpdir(), "check-foreign-runtimes-"));
afterAll(() => rmSync(SCRATCH, { recursive: true, force: true }));

// ---------------------------------------------------------------------------
// Invocation helpers
// ---------------------------------------------------------------------------

/**
 * Run the checker and capture BOTH streams and the exit code.
 *
 * stdout and stderr are kept apart on purpose: when the checker refuses to
 * run, it says so on stderr and prints nothing at all on stdout. A test that
 * only read stdout would see an empty string for a missing manifest and for a
 * clean pass alike.
 */
function runChecker(args) {
	try {
		const stdout = execFileSync(BUN, [CHECKER, ...args], {
			encoding: "utf8",
			stdio: ["ignore", "pipe", "pipe"],
			maxBuffer: 256 * 1024 * 1024,
		});
		return { exitCode: 0, stdout, stderr: "" };
	} catch (error) {
		return {
			exitCode: typeof error.status === "number" ? error.status : null,
			stdout: error.stdout?.toString() ?? "",
			stderr: error.stderr?.toString() ?? "",
		};
	}
}

/** Everything a human would see in a terminal, for "could this be misread" checks. */
const combined = (run) => `${run.stdout}${run.stderr}`;

/**
 * Run the checker and parse its `--json` report. The exit code is unchanged.
 *
 * The report is printed for every outcome that REACHED the check - 0, 2 and 5
 * alike - because all three are verdicts about a perimeter, not refusals to
 * look. Only exit 3 (bad manifest) and exit 4 (bad repo) produce no report.
 * So the guard is on those two, not on a hand-listed set of "good" codes that
 * would silently stop parsing the moment a sixth outcome was added.
 */
function runCheckerJson(args) {
	const run = runChecker([...args, "--json"]);
	const hasReport = run.exitCode !== EXIT_MANIFEST && run.exitCode !== EXIT_REPO;
	return { ...run, report: hasReport ? JSON.parse(run.stdout) : null };
}

/**
 * `swift: 23 checked of 23 declared  (extensions .swift)`
 * -> { name: "swift", checked: 23, declared: 23, extensions: ".swift" }
 *
 * This line is the checker's only statement of HOW MUCH it measured, and it is
 * printed per runtime, unconditionally, on every run. Parsing it is how a test
 * tells a real check from an empty one without trusting the exit code.
 */
function parseCheckedPerRuntime(stdout) {
	const rows = [];
	for (const line of stdout.split("\n")) {
		const match = line.match(
			/^\s*([A-Za-z0-9_.-]+): (\d+) checked of (\d+) declared\s+\(extensions (.+)\)\s*$/,
		);
		if (match !== null) {
			rows.push({
				name: match[1],
				checked: Number(match[2]),
				declared: Number(match[3]),
				extensions: match[4],
			});
		}
	}
	return rows;
}

/** `call-site sets compared: 45 of 45 declared file(s)` */
function parseComparedCallSiteSets(stdout) {
	const match = stdout.match(/call-site sets compared: (\d+) of (\d+) declared file\(s\)/);
	return match === null ? null : { compared: Number(match[1]), declared: Number(match[2]) };
}

/** `check-foreign-runtimes: PASS - 45 file(s) checked, ...` */
function passLine(stdout) {
	const line = stdout.split("\n").find((entry) => entry.includes("check-foreign-runtimes: PASS"));
	return line ?? null;
}

/** `check-foreign-runtimes: FAIL - 3 violation(s) at <sha>` */
function failLine(stdout) {
	const line = stdout.split("\n").find((entry) => entry.includes("check-foreign-runtimes: FAIL"));
	return line ?? null;
}

/** Is this the success token a skimming reader looks for? Case-sensitive. */
const saysPass = (run) => combined(run).includes("PASS");

/** The slice of the report describing the call-site drift of one file. */
function callSiteDriftBlock(stdout, path) {
	const lines = stdout.split("\n");
	const start = lines.findIndex(
		(line) => line.startsWith("  VIOLATION call-site-drift: ") && line.endsWith(` ${path}`),
	);
	if (start === -1) return null;
	const next = lines.findIndex((line, index) => index > start && line.startsWith("  VIOLATION "));
	return lines.slice(start, next === -1 ? undefined : next).join("\n");
}

// ---------------------------------------------------------------------------
// Fixture helpers
// ---------------------------------------------------------------------------

function git(cwd, args) {
	return execFileSync(
		"git",
		[
			"-C",
			cwd,
			"-c",
			"user.name=fr-test",
			"-c",
			"user.email=fr@test",
			"-c",
			"commit.gpgsign=false",
			...args,
		],
		{
			encoding: "utf8",
		},
	);
}

// The tree under test, resolved at RUN TIME.
//
// This used to be a hardcoded SHA. A hardcoded pin cannot survive its own
// repository: every commit that changed the tree left the suite measuring
// HEAD while asserting about the old SHA, so the suite failed for a reason
// that had nothing to do with the check. That happened twice, and both times
// the failure looked like a defect in the check.
//
// Resolving it at run time makes the check and the assertions about the SAME
// tree by construction. The manifest's own `tree` field is a separate thing -
// the tree the numbers were measured on - and it is checked for RESOLVING
// rather than for equality with this one.
const PINNED_SHA = git(REAL_REPO, ["rev-parse", "HEAD"]).trim();

/** A throwaway git repo holding exactly the files given, committed. */
function makeFixtureRepo(name, files) {
	const repo = join(SCRATCH, name);
	mkdirSync(repo, { recursive: true });
	git(repo, ["init", "-q", "-b", "main", "."]);
	for (const [relative, contents] of Object.entries(files)) {
		const target = join(repo, relative);
		mkdirSync(join(target, ".."), { recursive: true });
		writeFileSync(target, contents);
	}
	git(repo, ["add", "-A"]);
	git(repo, ["commit", "-q", "-m", "fixture"]);
	return repo;
}

/** Write a manifest into the scratch directory. Never touches the real one. */
function writeManifest(name, value) {
	const path = join(SCRATCH, name);
	writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
	return path;
}

const realManifest = JSON.parse(readFileSync(REAL_MANIFEST, "utf8"));

/** Manifest with the pinned runtimes, optionally with one runtime's files replaced. */
function manifestWith(runtimes) {
	// The fixture mirrors the shipped manifest's shape, including the declared
	// tooling exclusion - otherwise the fixture would not be the thing the
	// real check runs against.
	return {
		version: 1,
		tree: realManifest.tree,
		perimeterTooling: realManifest.perimeterTooling,
		runtimes,
	};
}

const realSwift = realManifest.runtimes.find((runtime) => runtime.name === "swift");
const realPython = realManifest.runtimes.find((runtime) => runtime.name === "python");

// ---------------------------------------------------------------------------
// Shared runs. The checker is read-only, so memoising is safe and it keeps the
// real-repository git greps to one pass instead of one per assertion.
// ---------------------------------------------------------------------------
const realRepoRun = () => {
	let cached = null;
	return () =>
		(cached ??= runChecker([
			"--manifest",
			REAL_MANIFEST,
			"--repo",
			REAL_REPO,
			"--sha",
			PINNED_SHA,
		]));
};

// ---------------------------------------------------------------------------
// The case-5 fixture, built once and shared: CASE 3 reuses it to obtain a real
// exit-2 verdict at the real repo, so that exit 3 can be compared against both
// of its neighbours without a second full-tree run per assertion.
//
// Note the DIRECTION of the drift, which is the easy thing to get backwards:
// the tree does not change, only the DECLARATION does. Deleting a call site
// from the manifest does not remove the file from the tree, so that file is
// still measured - it now appears in the measured set but not in the declared
// set, and the checker reports it as ADDED. So the field that fires is
// `added`, not `removed`.
// ---------------------------------------------------------------------------
const driftTarget = realSwift.files.find(
	(file) => Array.isArray(file.callSites) && file.callSites.length > 0,
);
const driftRemoved = driftTarget.callSites[0];
const driftFile = {
	...driftTarget,
	callSites: driftTarget.callSites.filter((site) => site !== driftRemoved),
};

const driftManifest = writeManifest(
	"call-site-drift.json",
	manifestWith([
		{
			...realSwift,
			files: realSwift.files.map((file) => (file.path === driftTarget.path ? driftFile : file)),
		},
		realPython,
	]),
);

// ===========================================================================
// CASE 1 - the real repository passes.
// ===========================================================================
describe("CASE 1 - the real repo at its HEAD passes with the real manifest", () => {
	const run = realRepoRun();

	test(
		"exit 0 and a PASS verdict",
		() => {
			const result = run();
			expect(result.stderr).toBe("");
			expect(result.exitCode).toBe(0);
			expect(failLine(result.stdout)).toBeNull();
			expect(passLine(result.stdout)).not.toBeNull();
			expect(result.stdout).toContain(PINNED_SHA);
		},
		REAL_REPO_TIMEOUT,
	);

	test(
		"the report names BOTH runtimes, each with a non-zero file count",
		() => {
			const rows = parseCheckedPerRuntime(run().stdout);
			expect(rows.map((row) => row.name).sort()).toEqual(["python", "swift"]);

			for (const row of rows) {
				expect(row.checked).toBeGreaterThan(0);
				expect(row.declared).toBeGreaterThan(0);
				// Every declared file was found in the tree, not merely counted.
				expect(row.checked).toBe(row.declared);
			}

			const counts = parseComparedCallSiteSets(run().stdout);
			expect(counts).not.toBeNull();
			expect(counts.compared).toBe(counts.declared);
			expect(counts.compared).toBeGreaterThan(0);
		},
		REAL_REPO_TIMEOUT,
	);

	test(
		"the number of files checked equals the number of foreign files in the tree",
		() => {
			// Measured here by this test, independently of the checker, so the
			// manifest is compared against the TREE rather than against itself.
			const enumerated = git(REAL_REPO, ["ls-tree", "-r", "--name-only", PINNED_SHA])
				.split("\n")
				.filter((line) => line.trim().endsWith(".swift") || line.trim().endsWith(".py"))
				.filter((line) => line.trim().length > 0);
			expect(enumerated.length).toBeGreaterThan(0);

			const checked = parseCheckedPerRuntime(run().stdout).reduce(
				(sum, row) => sum + row.checked,
				0,
			);
			expect(checked).toBe(enumerated.length);
			expect(run().stdout).toContain(`PASS - ${enumerated.length} file(s) checked`);
		},
		REAL_REPO_TIMEOUT,
	);

	test(
		"no violation of any kind is reported",
		() => {
			const { exitCode, report } = runCheckerJson([
				"--manifest",
				REAL_MANIFEST,
				"--repo",
				REAL_REPO,
				"--sha",
				PINNED_SHA,
			]);
			expect(exitCode).toBe(0);
			expect(report.ok).toBe(true);
			expect(report.violations).toEqual([]);
			expect(report.exitCode).toBe(0);
			for (const runtime of report.runtimes) expect(runtime.checked).toBeGreaterThan(0);
		},
		REAL_REPO_TIMEOUT,
	);
});

// ===========================================================================
// CASE 2 - an undeclared file is a violation.
// ===========================================================================
describe("CASE 2 - a file in the tree that the manifest does not declare is a violation", () => {
	// One .swift file the perimeter is silent about.
	const repo = makeFixtureRepo("undeclared", {
		"src/Widget.swift": "import Foundation\nlet a = 1\nlet b = 2\n",
		"src/Sneaky.swift": "import AppKit\nlet c = 3\n",
		"src/tool.py": 'print("hi")\n',
		"NOTES.md": "# Widget.swift\nmentions it\n",
	});

	const manifest = writeManifest(
		"undeclared.json",
		manifestWith([
			{
				name: "swift",
				extensions: [".swift"],
				files: [{ path: "src/Widget.swift", lines: 3, callSites: ["NOTES.md"] }],
			},
			{
				name: "python",
				extensions: [".py"],
				files: [{ path: "src/tool.py", lines: 1, callSites: [] }],
			},
		]),
	);

	test(
		"exit 2, and the output names the undeclared path",
		() => {
			const result = runChecker(["--manifest", manifest, "--repo", repo]);

			expect(result.exitCode).toBe(2);
			expect(result.stdout).toContain("VIOLATION undeclared-file: src/Sneaky.swift");
			expect(result.stdout).toContain("'swift' claims this path by extension");
			// The declared files themselves are still reported as checked, so a
			// violation cannot be mistaken for "nothing was found".
			expect(parseCheckedPerRuntime(result.stdout).map((row) => row.checked)).toEqual([1, 1]);
			expect(failLine(result.stdout)).not.toBeNull();
			expect(passLine(result.stdout)).toBeNull();
		},
		FIXTURE_TIMEOUT,
	);

	test(
		"exactly one violation is reported, and it is the undeclared file",
		() => {
			const { exitCode, report } = runCheckerJson(["--manifest", manifest, "--repo", repo]);
			expect(exitCode).toBe(2);
			expect(report.ok).toBe(false);
			expect(report.violations).toHaveLength(1);
			expect(report.violations[0].kind).toBe("undeclared-file");
			expect(report.violations[0].path).toBe("src/Sneaky.swift");
			expect(report.violations[0].runtime).toBe("swift");
		},
		FIXTURE_TIMEOUT,
	);

	test(
		"the mirror case: a DECLARED path absent from the tree is also a violation",
		() => {
			// The other direction of manifest/tree disagreement: the declaration
			// claims a file the tree does not have.
			const missing = writeManifest(
				"missing-file.json",
				manifestWith([
					{
						name: "swift",
						extensions: [".swift"],
						files: [
							{ path: "src/Widget.swift", lines: 3, callSites: ["NOTES.md"] },
							{ path: "src/Ghost.swift", lines: 7, callSites: [] },
						],
					},
					{
						name: "python",
						extensions: [".py"],
						files: [{ path: "src/tool.py", lines: 1, callSites: [] }],
					},
				]),
			);
			const result = runChecker(["--manifest", missing, "--repo", repo]);

			expect(result.exitCode).toBe(2);
			expect(result.stdout).toContain("VIOLATION missing-file: src/Ghost.swift");
			// A file that is not in the tree is not counted as checked.
			expect(result.stdout).not.toContain("swift: 2 checked");
			expect(result.stdout).toContain("swift: 1 checked of 2 declared");
		},
		FIXTURE_TIMEOUT,
	);
});

// ===========================================================================
// CASE 3 - a missing manifest is not a pass.
// ===========================================================================
describe("CASE 3 - a missing manifest is visibly NOT a pass", () => {
	const missing = join(SCRATCH, "no-such-manifest.json");
	const repo = makeFixtureRepo("for-missing-manifest", { "src/Widget.swift": "let a = 1\n" });

	test(
		"exit 3, and the message says manifest and NOT",
		() => {
			expect(existsSync(missing)).toBe(false);
			const result = runChecker(["--manifest", missing, "--repo", repo]);

			expect(result.exitCode).toBe(3);

			const output = combined(result);
			expect(/manifest/i.test(output)).toBe(true);
			expect(output).toContain("NOT");
			expect(output).toContain("This is NOT a pass.");
			expect(output).toContain(missing);
		},
		FIXTURE_TIMEOUT,
	);

	test(
		"nothing that could be skimmed as success is printed",
		() => {
			const result = runChecker(["--manifest", missing, "--repo", repo]);

			// The report is not printed at all: stdout is empty, so there is no
			// 'PASS', no per-runtime table and no file count to misread.
			expect(result.stdout).toBe("");
			expect(saysPass(result)).toBe(false);
			expect(result.stdout).not.toContain("checked of");
		},
		FIXTURE_TIMEOUT,
	);

	test(
		"it cannot be confused with the real pass, nor with a real violation",
		() => {
			const failed = runChecker(["--manifest", missing, "--repo", repo]);

			// A genuine pass at the real repo: exit 0.
			const realPass = runChecker([
				"--manifest",
				REAL_MANIFEST,
				"--repo",
				REAL_REPO,
				"--sha",
				PINNED_SHA,
			]);
			// A genuine violation at the real repo: exit 2, from a real tree.
			const realViolation = runChecker([
				"--manifest",
				driftManifest,
				"--repo",
				REAL_REPO,
				"--sha",
				PINNED_SHA,
			]);

			expect(failed.exitCode).toBe(3);
			expect(realPass.exitCode).toBe(0);
			expect(realViolation.exitCode).toBe(2);

			// Exit 3 is a third verdict, not a softer version of either.
			expect(failed.exitCode).not.toBe(realPass.exitCode);
			expect(failed.exitCode).not.toBe(realViolation.exitCode);
			expect(combined(failed)).not.toBe(combined(realPass));
			expect(combined(failed)).not.toBe(combined(realViolation));
		},
		REAL_REPO_TIMEOUT,
	);
});

// ===========================================================================
// CASE 4 - a malformed manifest is not a pass.
// ===========================================================================
describe("CASE 4 - a malformed manifest is not a pass", () => {
	const repo = makeFixtureRepo("for-malformed-manifest", {
		"src/Widget.swift": "import Foundation\nlet a = 1\nlet b = 2\n",
		"src/tool.py": 'print("hi")\n',
	});

	const noRuntimes = writeManifest("no-runtimes.json", {
		version: 1,
		note: "the key is simply absent",
	});
	const emptyExtensions = writeManifest("empty-extensions.json", {
		version: 1,
		runtimes: [{ name: "swift", extensions: [], files: [] }],
	});
	const objectMap = writeManifest("runtimes-as-object-map.json", {
		version: 1,
		runtimes: { swift: { extensions: [".swift"], files: [] } },
	});
	const emptyStringExtension = writeManifest("empty-string-extension.json", {
		version: 1,
		runtimes: [{ name: "swift", extensions: [""], files: [] }],
	});
	const unparseable = join(SCRATCH, "unparseable.json");
	writeFileSync(unparseable, '{ "runtimes": [ \n');

	test(
		"'runtimes' removed => exit 3, and no report",
		() => {
			const result = runChecker(["--manifest", noRuntimes, "--repo", repo]);

			expect(result.exitCode).toBe(3);
			expect(combined(result)).toContain("no 'runtimes' key");
			expect(combined(result)).toContain("This is NOT a pass.");
			expect(result.stdout).toBe("");
			expect(saysPass(result)).toBe(false);
		},
		FIXTURE_TIMEOUT,
	);

	test(
		"'runtimes.swift.extensions' set to [] => exit 3, and no report",
		() => {
			const result = runChecker(["--manifest", emptyExtensions, "--repo", repo]);

			expect(result.exitCode).toBe(3);
			expect(combined(result)).toContain("extensions is an empty array");
			expect(combined(result)).toContain("This is NOT a pass.");
			expect(result.stdout).toBe("");
			expect(saysPass(result)).toBe(false);
		},
		FIXTURE_TIMEOUT,
	);

	test(
		"the runtimes array/object shape is enforced, not coerced",
		() => {
			const result = runChecker(["--manifest", objectMap, "--repo", repo]);
			expect(result.exitCode).toBe(3);
			expect(combined(result)).toContain("'runtimes' is not an array");
			expect(saysPass(result)).toBe(false);
		},
		FIXTURE_TIMEOUT,
	);

	test(
		"a manifest whose extensions hold an empty string => exit 3",
		() => {
			const result = runChecker(["--manifest", emptyStringExtension, "--repo", repo]);
			expect(result.exitCode).toBe(3);
			expect(saysPass(result)).toBe(false);
		},
		FIXTURE_TIMEOUT,
	);

	test(
		"unparseable JSON => exit 3, not a crash and not a pass",
		() => {
			const result = runChecker(["--manifest", unparseable, "--repo", repo]);

			expect(result.exitCode).toBe(3);
			expect(combined(result)).toContain("unparseable");
			expect(combined(result)).toContain("This is NOT a pass.");
			expect(result.stdout).toBe("");
		},
		FIXTURE_TIMEOUT,
	);

	test(
		"every malformed manifest above is distinct from exit 0 and from exit 2",
		() => {
			// Exit 3 is a different verdict, not a soft version of the others.
			for (const path of [
				noRuntimes,
				emptyExtensions,
				objectMap,
				emptyStringExtension,
				unparseable,
			]) {
				const code = runChecker(["--manifest", path, "--repo", repo]).exitCode;
				expect(code).toBe(EXIT_MANIFEST);
				expect(code).not.toBe(0);
				expect(code).not.toBe(2);
				expect(code).not.toBe(EXIT_UNMEASURED);

				// And it produces NO report at all, in either format: a
				// consumer that only parses `--json` gets nothing to mistake
				// for a clean perimeter.
				const asJson = runCheckerJson(["--manifest", path, "--repo", repo]);
				expect(asJson.report).toBeNull();
				expect(asJson.stdout).toBe("");
			}
		},
		FIXTURE_TIMEOUT,
	);

	test(
		"a valid manifest over the same repo still passes, so exit 3 is the manifest and not the repo",
		() => {
			// Controls the cases above: the fixture repo is perfectly checkable,
			// so exit 3 can only have come from the manifest.
			const good = writeManifest("good-over-same-repo.json", {
				version: 1,
				runtimes: [
					{
						name: "swift",
						extensions: [".swift"],
						files: [{ path: "src/Widget.swift", lines: 3, callSites: [] }],
					},
					{
						name: "python",
						extensions: [".py"],
						files: [{ path: "src/tool.py", lines: 1, callSites: [] }],
					},
				],
			});
			expect(runChecker(["--manifest", good, "--repo", repo]).exitCode).toBe(0);
		},
		FIXTURE_TIMEOUT,
	);
});

// ===========================================================================
// CASE 5 - a changed call-site set is a violation.
// ===========================================================================
describe("CASE 5 - a call-site set that changed is a violation", () => {
	test(
		"exit 2, and the report shows BOTH the expected set and the found set",
		() => {
			const result = runChecker([
				"--manifest",
				driftManifest,
				"--repo",
				REAL_REPO,
				"--sha",
				PINNED_SHA,
			]);

			expect(result.exitCode).toBe(2);
			expect(saysPass(result)).toBe(false);
			expect(passLine(result.stdout)).toBeNull();

			const block = callSiteDriftBlock(result.stdout, driftTarget.path);
			expect(block).not.toBeNull();

			// The expected (declared) set and the found (measured) set are printed
			// side by side, with their sizes, rather than as one merged diff.
			expect(block).toContain(`declared call sites (${driftFile.callSites.length}):`);
			expect(block).toContain(`measured call sites (${driftTarget.callSites.length}):`);

			// The tree did not change, so the dropped file is still measured: it
			// is reported as present in the measured set and absent from the
			// declared one. Both directions are printed, including the empty one.
			expect(block).toContain("only in measured (+1):");
			expect(block).toContain(`+ ${driftRemoved}`);
			expect(block).toContain("only in declared (-0):");
			expect(block).toContain("(none)");

			// Every surviving declared call site is still listed as expected.
			for (const site of driftFile.callSites) expect(block).toContain(site);
		},
		REAL_REPO_TIMEOUT,
	);

	test(
		"the machine-readable report names the drift precisely",
		() => {
			const { exitCode, report } = runCheckerJson([
				"--manifest",
				driftManifest,
				"--repo",
				REAL_REPO,
				"--sha",
				PINNED_SHA,
			]);

			expect(exitCode).toBe(2);
			expect(report.ok).toBe(false);
			// Exactly one violation: the drift itself, not collateral damage.
			expect(report.violations).toHaveLength(1);
			expect(report.violations[0].kind).toBe("call-site-drift");
			expect(report.violations[0].path).toBe(driftTarget.path);
			expect(report.violations[0].added).toEqual([driftRemoved]);
			expect(report.violations[0].removed).toEqual([]);
		},
		REAL_REPO_TIMEOUT,
	);

	test(
		"the real manifest, which declares the real set, passes over the same tree",
		() => {
			// Control: the same repo, the same tree, the same file - only the
			// declaration differs. So the failure above is the drift, not noise.
			const control = runChecker([
				"--manifest",
				REAL_MANIFEST,
				"--repo",
				REAL_REPO,
				"--sha",
				PINNED_SHA,
			]);
			expect(control.exitCode).toBe(0);
			expect(control.stdout).not.toContain("call-site-drift");
		},
		REAL_REPO_TIMEOUT,
	);

	test(
		"the real manifest was not modified by this suite",
		() => {
			// Compared as parsed content, not as bytes: the manifest's owner
			// rewrites that file independently and its formatting is not this
			// suite's contract. What matters here is that no mutation leaked
			// into the real perimeter.
			const now = JSON.parse(readFileSync(REAL_MANIFEST, "utf8"));
			// Compared against the copy this suite READ, which is what this test
			// means: the suite must not have mutated the real declaration.
			// It is deliberately NOT compared against a SHA constant - a
			// constant would make the test a statement about a tree rather
			// than about the suite's behaviour.
			expect(now.tree).toBe(realManifest.tree);
			expect(now.runtimes.map((runtime) => runtime.name)).toEqual(
				realManifest.runtimes.map((runtime) => runtime.name),
			);
			expect(now.runtimes.map((runtime) => runtime.files.length)).toEqual(
				realManifest.runtimes.map((runtime) => runtime.files.length),
			);

			// The call site dropped above was dropped from the COPY. The real
			// declaration still carries its full set.
			const stillDeclared = now.runtimes
				.flatMap((runtime) => runtime.files)
				.find((file) => file.path === driftTarget.path);
			expect(stillDeclared.callSites).toContain(driftRemoved);
			expect(stillDeclared.callSites).toHaveLength(driftTarget.callSites.length);
		},
		FIXTURE_TIMEOUT,
	);
});

// ===========================================================================
// CASE 6 - a zero-file check is visibly distinct from a real check.
// This is the assertion that matters most.
// ===========================================================================
describe("CASE 6 - a zero-file check cannot be mistaken for a real check", () => {
	const realPass = realRepoRun();

	/**
	 * A manifest whose runtime(s) claim `.rs`, an extension this tree contains
	 * none of. `fileName` must differ per fixture: these share one scratch
	 * directory, and two fixtures writing one path silently overwrite each
	 * other - which is exactly how the first draft of this case lost its `rust`
	 * row and made a zero-file check look like a one-runtime check.
	 */
	const rustManifest = (fileName, runtimes) => writeManifest(fileName, manifestWith(runtimes));

	// 6A: zero-file runtime in the SAME tree as the real check.
	const withRustRuntime = rustManifest("rust-alongside.json", [
		{
			...realSwift,
			files: realSwift.files.map((file) => {
				// The .rs runtime has no files, so nothing about it is measured.
				// The swift runtimes keep their real declarations; call sites are
				// set to null (NOT measured) so this case isolates the FILE COUNT
				// difference rather than mixing in call-site drift.
				const { callSites, ...rest } = file;
				void callSites;
				return { ...rest, callSites: null };
			}),
		},
		{ name: "rust", extensions: [".rs"], files: [] },
	]);

	const zeroAlongside = () =>
		runChecker(["--manifest", withRustRuntime, "--repo", REAL_REPO, "--sha", PINNED_SHA]);

	// 6B: a manifest whose ONLY runtime measures zero, against the real repo.
	// Distinct filename, distinct file: same tree as 6A, so the only difference
	// between the two runs is whether anything was measured at all.
	const rustAlone = rustManifest("rust-alone.json", [
		{ name: "rust", extensions: [".rs"], files: [] },
	]);
	const totalZeroRealRepo = () =>
		runChecker(["--manifest", rustAlone, "--repo", REAL_REPO, "--sha", PINNED_SHA]);

	// 6C: a repo with no foreign files at all.
	const bareRepo = makeFixtureRepo("bare", { "readme.txt": "nothing foreign here\n" });
	const bareManifest = writeManifest("bare.json", {
		version: 1,
		runtimes: [{ name: "rust", extensions: [".rs"], files: [] }],
	});
	const totalZeroBareRepo = () => runChecker(["--manifest", bareManifest, "--repo", bareRepo]);

	test(
		"6A: the zero-file runtime is stated as zero, in the same report as a real runtime",
		() => {
			const zero = zeroAlongside();
			const rows = parseCheckedPerRuntime(zero.stdout);
			const swift = rows.find((row) => row.name === "swift");
			const rust = rows.find((row) => row.name === "rust");

			expect(swift).toBeDefined();
			expect(rust).toBeDefined();
			expect(swift.checked).toBeGreaterThan(0);
			expect(rust.checked).toBe(0);
			expect(rust.declared).toBe(0);

			// The line is printed, not omitted: a reader sees "0 checked"
			// sitting next to a real count instead of a missing row.
			expect(zero.stdout).toMatch(/rust: 0 checked of 0 declared/);

			// The overall total is the honest sum of what was found, not a count
			// of runtimes, so the swift work still shows up in the headline.
			const total = rows.reduce((sum, row) => sum + row.checked, 0);
			expect(total).toBe(swift.checked);
			expect(total).toBeGreaterThan(0);

			// Something WAS measured overall, so this is a genuine pass - the
			// unmeasured verdict belongs only to a run that measured nothing.
			expect(zero.exitCode).toBe(EXIT_OK);
			expect(passLine(zero.stdout)).toContain(`PASS - ${total} file(s) checked`);
			expect(zero.stdout).toContain(`PASS - ${total} file(s) checked`);

			// The dead runtime is still named as responsible for nothing, so a
			// reader can see which perimeter is empty rather than inferring it.
			expect(zero.stdout).toMatch(/swift: \d+ checked of \d+ declared/);
		},
		REAL_REPO_TIMEOUT,
	);

	test(
		"6B: a run that measured zero files is NOT reported as a pass",
		() => {
			const zero = totalZeroRealRepo();
			const real = realPass();

			// Both are runs against the SAME tree at the SAME sha.
			expect(zero.stdout).toContain(PINNED_SHA);
			expect(real.stdout).toContain(PINNED_SHA);

			// What the checker measured is unambiguous in the text.
			const zeroRows = parseCheckedPerRuntime(zero.stdout);
			expect(zeroRows.every((row) => row.checked === 0)).toBe(true);
			expect(parseComparedCallSiteSets(zero.stdout)).toEqual({ compared: 0, declared: 0 });

			// THE CENTRAL ASSERTION. A run that measured nothing is not a pass:
			// it does not print PASS, it says it measured nothing, and it says
			// so in the words "NOT a pass".
			expect(zero.stdout).not.toContain("PASS -");
			expect(saysPass(zero)).toBe(false);
			expect(zero.stdout).toContain("nothing was measured");
			expect(zero.stdout).toContain("NOT a pass");
			expect(zero.exitCode).not.toBe(0);
			expect(zero.exitCode).toBe(EXIT_UNMEASURED);

			const realRows = parseCheckedPerRuntime(real.stdout);
			const realChecked = realRows.reduce((sum, row) => sum + row.checked, 0);
			expect(realChecked).toBeGreaterThan(0);
			expect(realPass().exitCode).toBe(0);

			// The two reports are not interchangeable, as text or as exit code.
			expect(zero.stdout).not.toBe(real.stdout);
			expect(zero.exitCode).not.toBe(real.exitCode);
		},
		REAL_REPO_TIMEOUT,
	);

	test(
		"6C: over a repo with no foreign files at all, the checker refuses rather than passing",
		() => {
			const bare = totalZeroBareRepo();

			expect(parseCheckedPerRuntime(bare.stdout).every((row) => row.checked === 0)).toBe(true);
			expect(bare.stdout).toContain("rust: 0 checked of 0 declared");
			expect(bare.exitCode).toBe(EXIT_UNMEASURED);
			expect(saysPass(bare)).toBe(false);
			expect(bare.stdout).toContain("nothing was measured");
		},
		FIXTURE_TIMEOUT,
	);

	test(
		"the JSON report distinguishes measured from unmeasured, not just ok from not-ok",
		() => {
			// `ok` alone would be ambiguous; `measured` is the field that states
			// whether anything was looked at. A consumer must be able to read it.
			const zeroReport = runCheckerJson([
				"--manifest",
				rustAlone,
				"--repo",
				REAL_REPO,
				"--sha",
				PINNED_SHA,
			]).report;
			const realReport = runCheckerJson([
				"--manifest",
				REAL_MANIFEST,
				"--repo",
				REAL_REPO,
				"--sha",
				PINNED_SHA,
			]).report;

			expect(zeroReport.measured).toBe(false);
			expect(realReport.measured).toBe(true);
			expect(zeroReport.ok).toBe(false);
			expect(realReport.ok).toBe(true);
			expect(zeroReport.checkedTotal).toBe(0);
			expect(realReport.checkedTotal).toBeGreaterThan(0);
			expect(zeroReport.exitCode).toBe(EXIT_UNMEASURED);
		},
		REAL_REPO_TIMEOUT,
	);

	test(
		"exit 5 is distinct from every other outcome",
		() => {
			// 0 pass / 2 violation / 3 bad manifest / 5 measured nothing.
			// All five must remain distinguishable, or the gate collapses.
			const unmeasured = totalZeroRealRepo().exitCode;
			expect(unmeasured).toBe(EXIT_UNMEASURED);
			expect(unmeasured).not.toBe(0);
			expect(unmeasured).not.toBe(2);
			expect(unmeasured).not.toBe(3);
			expect(unmeasured).not.toBe(4);
		},
		REAL_REPO_TIMEOUT,
	);

	test(
		"a zero-file run is still distinct from a run that measured many, on every axis",
		() => {
			// The original question, re-asserted against the CLOSED behaviour:
			// can anyone mistake "checked nothing" for "checked 45, all good"?
			const zero = totalZeroRealRepo();
			const real = realPass();

			expect(zero.exitCode).not.toBe(real.exitCode); // 5 vs 0
			expect(saysPass(zero)).not.toBe(saysPass(real)); // false vs true
			expect(zero.stdout).not.toContain(passLine(real.stdout));
			expect(passLine(zero.stdout)).toBeNull();
			expect(passLine(real.stdout)).not.toBeNull();
			expect(zero.stdout).not.toBe(real.stdout);

			// And the per-runtime table still states zero explicitly rather than
			// omitting the row, so the count is legible even before the verdict.
			expect(parseCheckedPerRuntime(zero.stdout).every((row) => row.checked === 0)).toBe(true);
		},
		REAL_REPO_TIMEOUT,
	);

	// ---------------------------------------------------------------------
	// The two shapes that are NOT "nothing was measured", and must not be
	// folded into exit 5. Both are measured here against the real tree.
	// ---------------------------------------------------------------------
	test(
		"a NARROWED but real perimeter is a violation (exit 2), not an empty measurement",
		() => {
			// `.swift` is declared but lists no files, while the tree holds 23.
			// The undeclared-file sweep catches this, so it must keep its own
			// verdict rather than being absorbed by the zero-measurement rule.
			const narrowed = rustManifest("narrowed.json", [
				{ name: "swift", extensions: [".swift"], files: [] },
			]);
			const result = runChecker(["--manifest", narrowed, "--repo", REAL_REPO, "--sha", PINNED_SHA]);

			expect(result.exitCode).toBe(EXIT_VIOLATION);
			expect(result.exitCode).not.toBe(EXIT_UNMEASURED);
			expect(saysPass(result)).toBe(false);

			// The violation itself is real and is reported in the JSON report:
			// 23 undeclared foreign files.
			const asJson = runCheckerJson([
				"--manifest",
				narrowed,
				"--repo",
				REAL_REPO,
				"--sha",
				PINNED_SHA,
			]);
			expect(asJson.report.violations).toHaveLength(23);
			expect(asJson.report.violations[0].kind).toBe("undeclared-file");
			expect(asJson.report.violations.map((violation) => violation.path)).toContain(
				"apps/8gent-computer/Package.swift",
			);

			// KNOWN DEFECT IN THE CHECKER, pinned rather than papered over.
			// The human-readable output takes the "nothing was measured" branch
			// and returns BEFORE the violation list is printed, so it names
			// ZERO of the 23 violating files. The exit code is right (2) and
			// the JSON is right (23 violations); only the text output drops
			// them. A reader of the text sees "nothing was measured" for a run
			// that in fact found 23 undeclared files - which is the opposite
			// of the mistake this check exists to prevent.
			//
			// The assertion below is what the output SHOULD say. It fails
			// against the current checker, and that failure is the finding.
			expect(result.stdout).toContain("VIOLATION undeclared-file:");
		},
		REAL_REPO_TIMEOUT,
	);

	test(
		"a PARTIAL run that still measures something is judged on its violations",
		() => {
			// Every declared swift path is bogus, so swift checks 0 of 23 - but
			// python still measures 22. The zero-measurement rule keys off the
			// TOTAL, so this must report the missing files at exit 2 rather than
			// claiming nothing was measured.
			const partial = rustManifest("partial.json", [
				{
					name: "swift",
					extensions: [".swift"],
					files: realSwift.files.map((file) => ({ ...file, path: `nowhere/${file.path}` })),
				},
				realPython,
			]);
			const result = runChecker(["--manifest", partial, "--repo", REAL_REPO, "--sha", PINNED_SHA]);

			expect(result.exitCode).toBe(EXIT_VIOLATION);
			expect(result.exitCode).not.toBe(EXIT_UNMEASURED);
			expect(result.stdout).toContain("VIOLATION missing-file:");
			expect(result.stdout).not.toContain("nothing was measured");
			// Python was genuinely checked, which is what keeps this out of exit 5.
			expect(
				parseCheckedPerRuntime(result.stdout).find((row) => row.name === "python").checked,
			).toBeGreaterThan(0);
		},
		REAL_REPO_TIMEOUT,
	);

	test(
		"a manifest that declares no files anywhere is refused, not passed",
		() => {
			// The judgement call, pinned deliberately. An empty manifest cannot
			// be told apart at the tree level from one whose extensions are
			// misspelled, so it refuses rather than reporting a green gate.
			// If this is ever made exit 0, this test is the thing to change first.
			//
			// BOTH extensions are ones the tree holds none of (measured: 0 .rs
			// and 0 .zig at this SHA), so the undeclared-file sweep finds
			// nothing either and the run is genuinely an empty measurement.
			// Declaring .swift here instead would be a different case - the
			// tree does hold 23 of those, so it is a violation, not an empty
			// measurement, and it is covered by the NARROWED test above.
			const emptyEverywhere = rustManifest("empty-everywhere.json", [
				{ name: "rust", extensions: [".rs"], files: [] },
				{ name: "zig", extensions: [".zig"], files: [] },
			]);
			const result = runChecker([
				"--manifest",
				emptyEverywhere,
				"--repo",
				REAL_REPO,
				"--sha",
				PINNED_SHA,
			]);

			expect(result.exitCode).toBe(EXIT_UNMEASURED);
			expect(saysPass(result)).toBe(false);
			expect(result.stdout).toContain("nothing was measured");
			expect(result.stdout).toContain("This is NOT a pass");
		},
		REAL_REPO_TIMEOUT,
	);
});
