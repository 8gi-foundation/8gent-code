#!/usr/bin/env node
/**

 * Exit codes - one meaning each, and the contract between this checker and its
 * test suite. Do not renumber without changing both files.
 *
 *   0  pass              the tree and the manifest agree, and something was measured
 *   2  violation         the tree and the manifest disagree
 *   3  manifest-invalid  missing, unparseable, or no runtimes/extensions
 *   4  not-a-repo        not a git repository, or the SHA cannot be resolved
 *   5  nothing-measured  the sweep observed zero files. NOT a pass: agreement
 *                         found by measuring nothing is not evidence.
 * A declared foreign-runtime perimeter, bound to a git tree, that fails when
 * the tree and the manifest disagree.
 *
 * Why this exists
 * ---------------
 * A plan proposed deleting every `.swift` and `.py` file in a 500k-line
 * monorepo on the strength of a language-share percentage: Swift 1.2%, Python
 * 0.6%. A percentage is not a perimeter. Measuring it showed the real shape -
 * a small set of live Swift sources in `packages/eyes/native/swift/` and one
 * Python training script. The mistake was never the percentage; it was treating
 * an UNNAMED group of files as a deletable category. A perimeter nobody can
 * name is not a perimeter: it cannot be reviewed, it cannot be diffed, and it
 * silently re-forms every time someone adds a file to the category.
 *
 * This file is the third of three properties:
 *
 *   1. DECLARED. The foreign files are written down, per runtime, with the
 *      measurement command behind every number. Not "the .swift files" - the
 *      actual paths.
 *   2. BOUND TO ITS CALL SITES. Each declared file records the set of files
 *      that name it, so a file that gained or lost a caller shows up as a diff
 *      rather than being discovered by reading.
 *   3. FAILING. Given a manifest and a SHA, it exits non-zero the moment the
 *      tree and the manifest disagree. A perimeter that cannot fail is
 *      documentation.
 *
 * WHAT IS CHECKED, AND HOW
 * ------------------------
 *   - Every runtime declares `extensions`. The tree is enumerated once with
 *     `git ls-tree -r --name-only <sha>` and filtered by them, so a NEW
 *     foreign file is a violation rather than a silent addition to the
 *     category.
 *   - Every declared file must exist at that SHA, and its line count must
 *     match to within 0. A declared file whose lines moved is a file whose
 *     measurement in the manifest is stale.
 *   - Every declared file's call-site set is recomputed with
 *     `git grep -lI <basename> <sha> -- .`, the file itself excluded, sorted,
 *     and compared to the manifest. A difference prints as two lists.
 *
 * READ-ONLY BY CONSTRUCTION
 * -------------------------
 * Every git invocation here is `ls-tree`, `grep`, `rev-parse`, `show` or
 * `cat-file`. There is no checkout, no branch, no commit, no worktree and no
 * index write, so running this cannot modify the repository it inspects. The
 * tree is read through git's object store at a fixed SHA, so a dirty checkout
 * cannot change the verdict.
 *
 * Symlinks are never followed and `.git` and `node_modules` are never
 * entered. Because the tree is read through git rather than by walking the
 * filesystem, there is no directory walk that could escape into a vendored
 * tree or a symlinked sibling.
 *
 * NEVER PRINT 0 FOR SOMETHING NOT MEASURED
 * ----------------------------------------
 * An unmeasurable field is the string `unknown`, never `0`. A `0` printed for
 * a call-site set nobody measured is a claim that the file has no callers,
 * which is the kind of unearned number this check exists to refuse. `lines` is
 * required of every declared file precisely so that the one number this tool
 * reports per file is always a real measurement.
 *
 * EXIT CODES (five, distinct, never collapsed)
 * --------------------------------------------
 *   0  every declared file is present, no undeclared foreign file exists, and
 *      every declared call-site set is unchanged
 *   2  a real violation: an undeclared foreign file exists, a declared file is
 *      missing, a declared file's line count moved, or a call-site set changed
 *   3  the manifest is missing, unparseable, has no `runtimes` key, or names a
 *      runtime whose `extensions` is not a non-empty array of non-empty
 *      strings. Also raised for an argument that was not understood.
 *   4  --repo is not inside a git working tree, or --sha does not resolve to a
 *      commit
 *   5  the tree and the manifest agree AND zero files were checked. This is not
 *      a pass: a run that measured nothing cannot have found anything wrong,
 *      because it measured nothing to find it in. The reachable shape is a
 *      runtime whose declared extensions match no path in the tree - declare
 *      `.rs`, ship no `.rs` - where the undeclared-file sweep is also vacuously
 *      satisfied. Exits 0 would make a gate that stopped looking
 *      indistinguishable from one that looked and found nothing.
 *
 * WHAT `measured` MEANS
 * ---------------------
 * `measured` / `checkedTotal` count DECLARED files that were found - not every
 * path this run observed. A manifest that declares `.swift` and lists none of
 * the 23 `.swift` files in the tree has `checkedTotal` 0 while the
 * undeclared-file sweep has found all 23. Those are violations, and they are
 * printed as violations: a run never reports "no path in the tree matched"
 * while suppressing the paths that did match. Exit 5 applies only when there
 * are NO violations and nothing was measured; when both hold, exit 2 is the
 * verdict and the violation list is the evidence.
 *
 * Exit 3 exists so "the check could not run" never prints as "the perimeter
 * holds": a missing manifest that defaulted to success would be believed, and
 * the gate would protect nothing. Exit 5 is the same principle one level down -
 * the check RAN, and still proved nothing. Exit 4 is kept separate because a
 * bad repository or SHA is an environment fact rather than a manifest defect,
 * and a CI job that lost its checkout must not be reported as a malformed
 * manifest.
 *
 * USAGE
 * -----
 *   node check-foreign-runtimes.mjs [--manifest PATH] [--repo PATH] [--sha SHA] [--json]
 *
 *   --manifest PATH  JSON manifest. Default: config/foreign-runtimes.json,
 *                    resolved against --repo first, then against the cwd.
 *   --repo PATH      git repository to read. Default: "."
 *   --sha SHA        tree to check; any revision git can resolve. Default:
 *                    `git rev-parse HEAD` in --repo.
 *   --json           emit the result as JSON on stdout. The exit code is
 *                    unchanged and still distinguishes all five outcomes.
 *
 * MANIFEST SHAPE
 * --------------
 *   { "runtimes": [ { "name": "swift", "extensions": [".swift"],
 *                     "files": [ { "path": "...", "lines": 113,
 *                                  "callSites": ["..."] } ] } ] }
 *
 * `extensions` and `lines` are required. `callSites` is optional: when it is
 * absent the call-site set is reported as `unknown` and is NOT compared,
 * because an unmeasured field must never be compared as though it had been
 * measured. `[]` and `null` mean different things on purpose - `[]` is a
 * measured empty set, absent is no measurement at all.
 */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { isAbsolute, resolve, sep } from "node:path";

const EXIT_OK = 0;
const EXIT_VIOLATION = 2;
const EXIT_MANIFEST = 3;
const EXIT_REPO = 4;
/**
 * The tree and the manifest agreed AND nothing was measured. Distinct from
 * exit 0 so a gate that checked zero files can never be read as a gate that
 * checked forty-five and found them all correct.
 */
const EXIT_UNMEASURED = 5;

const DEFAULT_MANIFEST = "config/foreign-runtimes.json";

/** Never entered, never followed. */
const SKIP_SEGMENTS = new Set([".git", "node_modules"]);

/** Raised for manifest and argument problems. Always exits 3. */
class ManifestError extends Error {}
/** Raised when the repository or SHA cannot be used. Always exits 4. */
class RepoError extends Error {}

/**
 * Run git read-only and return stdout.
 *
 * `git grep` exits 1 when it matches nothing. That is a MEASUREMENT - the
 * string occurs in no file - not a failure, so it is folded into an empty
 * result and a zero call-site set is reported as the number it is. Every other
 * non-zero exit propagates, so a genuine git failure is never misread as "no
 * match".
 */
function git(repo, args, { allowExitOne = false } = {}) {
	try {
		return execFileSync("git", ["-C", repo, ...args], {
			encoding: "utf8",
			maxBuffer: 256 * 1024 * 1024,
			stdio: ["ignore", "pipe", "pipe"],
		});
	} catch (error) {
		if (allowExitOne && error.status === 1) return "";
		const detail = (error.stderr ?? "").toString().trim() || error.message;
		throw new RepoError(`git ${args[0]} failed: ${detail}`);
	}
}

/** Same as `git`, but returns raw bytes for blob reads. */
function gitBuffer(repo, args) {
	try {
		return execFileSync("git", ["-C", repo, ...args], {
			maxBuffer: 256 * 1024 * 1024,
			stdio: ["ignore", "pipe", "pipe"],
		});
	} catch (error) {
		const detail = (error.stderr ?? "").toString().trim() || error.message;
		throw new RepoError(`git ${args[0]} failed: ${detail}`);
	}
}

/** Trimmed non-empty lines, or [] for an empty stream. */
function toLines(text) {
	if (!text) return [];
	return text
		.split("\n")
		.map((line) => line.replace(/\r$/, "").trim())
		.filter((line) => line.length > 0);
}

/** Posix form, so manifests stay portable and comparisons are stable. */
function toPosix(value) {
	return value.split(sep).join("/");
}

/** Repo-relative, forward-slash, no leading ./ and no trailing slash. */
function normalizeRepoPath(value) {
	const trimmed = toPosix(value).replace(/^\.\//, "").replace(/\/+$/, "");
	return trimmed === "." ? "" : trimmed;
}

/**
 * Is this path one this check never enters?
 *
 * Only VCS metadata and vendored dependencies are pruned. Dot-directories are
 * NOT pruned in general: `.github/workflows` is where a foreign runtime is
 * built and invoked by CI, so pruning dot-dirs would hide the evidence this
 * check exists to read.
 */
function isSkippedPath(repoPath) {
	return repoPath.split("/").some((segment) => SKIP_SEGMENTS.has(segment));
}

/** Confirm the path is a usable git working tree. */
function resolveRepo(repoArg) {
	const repo = resolve(repoArg);
	if (!existsSync(repo)) throw new RepoError(`repository path does not exist: ${repo}`);
	let real;
	try {
		real = realpathSync(repo);
	} catch (error) {
		throw new RepoError(`repository path is not resolvable: ${repo} (${error.message})`);
	}
	let inside;
	try {
		inside = git(real, ["rev-parse", "--is-inside-work-tree"]).trim();
	} catch (error) {
		throw new RepoError(`${repo} is not inside a git repository (${error.message})`);
	}
	if (inside !== "true") throw new RepoError(`${repo} is not inside a git working tree`);
	return real;
}

/**
 * Expand the revision to a full 40-character commit id.
 *
 * Pinning the full id up front means every later command names the same
 * immutable object, instead of a branch that could move between two calls.
 */
function resolveSha(repo, shaArg) {
	const spec = shaArg ?? "HEAD";
	let sha;
	try {
		sha = git(repo, ["rev-parse", "--verify", `${spec}^{commit}`]).trim();
	} catch (error) {
		throw new RepoError(`--sha ${spec} does not resolve to a commit (${error.message})`);
	}
	if (!/^[0-9a-f]{40}$/.test(sha))
		throw new RepoError(`resolved revision is not a commit id: ${sha}`);
	return sha;
}

/**
 * Locate the manifest: repo-relative first, then relative to the cwd, so the
 * default works from either side of the repository.
 */
function findManifest(manifestArg, repo) {
	const raw = manifestArg ?? DEFAULT_MANIFEST;
	const candidates = isAbsolute(raw) ? [raw] : [resolve(repo, raw), resolve(raw)];
	for (const candidate of candidates) {
		if (existsSync(candidate)) return resolve(candidate);
	}
	return resolve(repo, raw);
}

/**
 * Load and validate the manifest.
 *
 * A manifest that cannot be read as a perimeter must not be treated as one,
 * so every structural requirement is enforced rather than defaulted. A path
 * declared under two runtimes is also rejected: it could be claimed by either,
 * and would be checked twice.
 */
function loadManifest(manifestPath) {
	if (!existsSync(manifestPath)) throw new ManifestError(`manifest not found: ${manifestPath}`);

	let parsed;
	try {
		parsed = JSON.parse(readFileSync(manifestPath, "utf8"));
	} catch (error) {
		throw new ManifestError(`manifest unparseable: ${manifestPath} (${error.message})`);
	}

	if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
		throw new ManifestError(`manifest is not a JSON object: ${manifestPath}`);
	}
	if (!Object.hasOwn(parsed, "runtimes")) {
		throw new ManifestError(`manifest has no 'runtimes' key: ${manifestPath}`);
	}

	// `perimeterTooling` names the paths that describe the perimeter rather
	// than call into it: this manifest, the checker, the checker suite, and the
	// CI step that runs them. Every one of them SPELLS the foreign basenames
	// (the manifest lists all 45 paths), so without this exclusion the check
	// counts its own declaration as 45 call sites and fails the moment it is
	// installed. That was measured, not anticipated: landing this check broke
	// it, with exactly one violation per declared file.
	//
	// The exclusion is DECLARED in the manifest and REPORTED in the output.
	// It is not a silent filter: a silent filter would make the reported set
	// differ from the command the manifest says produced it, which is the
	// failure this whole check exists to prevent. The manifest is the one
	// place that says what the measurement means, so it is the one place that
	// gets to say what is excluded.
	const tooling = parsed.perimeterTooling;
	if (tooling !== undefined) {
		if (!Array.isArray(tooling)) {
			throw new ManifestError(`manifest 'perimeterTooling' is not an array: ${manifestPath}`);
		}
		if (tooling.some((entry) => typeof entry !== "string" || entry.length === 0)) {
			throw new ManifestError(
				`manifest 'perimeterTooling' must contain only non-empty strings: ${manifestPath}`,
			);
		}
	}

	// `runtimes` is strictly an ARRAY of runtime objects. An object map keyed
	// by runtime name is rejected rather than coerced: this check exists so a
	// perimeter has one declared shape, and accepting two shapes means a
	// reviewer cannot tell which one a given manifest uses without reading the
	// code that consumes it.
	if (!Array.isArray(parsed.runtimes)) {
		throw new ManifestError(
			`manifest 'runtimes' is not an array (got ${parsed.runtimes === null ? "null" : typeof parsed.runtimes}): ${manifestPath}`,
		);
	}
	if (parsed.runtimes.length === 0) {
		throw new ManifestError(`manifest 'runtimes' is empty: ${manifestPath}`);
	}

	const runtimes = parsed.runtimes.map((runtime, index) => {
		const where = `runtimes[${index}]`;
		if (runtime === null || typeof runtime !== "object" || Array.isArray(runtime)) {
			throw new ManifestError(`${where} is not an object in ${manifestPath}`);
		}
		const { name } = runtime;
		if (typeof name !== "string" || name.length === 0) {
			throw new ManifestError(
				`${where}.name is missing or not a non-empty string in ${manifestPath}`,
			);
		}
		const { extensions } = runtime;
		if (!Array.isArray(extensions)) {
			throw new ManifestError(
				`${where}.extensions is missing or not an array for runtime '${runtime.name}' in ${manifestPath}`,
			);
		}
		if (extensions.length === 0) {
			throw new ManifestError(
				`${where}.extensions is an empty array for runtime '${runtime.name}' in ${manifestPath}`,
			);
		}
		if (extensions.some((ext) => typeof ext !== "string" || ext.length === 0)) {
			throw new ManifestError(
				`${where}.extensions must contain only non-empty strings for runtime '${runtime.name}' in ${manifestPath}`,
			);
		}
		if (runtime.files !== undefined && !Array.isArray(runtime.files)) {
			throw new ManifestError(
				`${where}.files is present but not an array for runtime '${runtime.name}' in ${manifestPath}`,
			);
		}

		const files = (runtime.files ?? []).map((file, fileIndex) => {
			const fileWhere = `${where}.files[${fileIndex}]`;
			if (file === null || typeof file !== "object" || Array.isArray(file)) {
				throw new ManifestError(`${fileWhere} is not an object in ${manifestPath}`);
			}
			if (typeof file.path !== "string" || file.path.length === 0) {
				throw new ManifestError(
					`${fileWhere}.path is missing or not a non-empty string in ${manifestPath}`,
				);
			}
			if (typeof file.lines !== "number" || !Number.isInteger(file.lines) || file.lines < 0) {
				throw new ManifestError(
					`${fileWhere}.lines is missing or not a non-negative integer for '${file.path}' in ${manifestPath}`,
				);
			}
			const path = normalizeRepoPath(file.path);
			if (isSkippedPath(path)) {
				throw new ManifestError(
					`${fileWhere}.path is inside a directory that is never entered (${file.path}) in ${manifestPath}`,
				);
			}
			const { callSites } = file;
			if (callSites !== undefined && callSites !== null && !Array.isArray(callSites)) {
				throw new ManifestError(
					`${fileWhere}.callSites is present but not an array for '${file.path}' in ${manifestPath}`,
				);
			}
			if (Array.isArray(callSites) && callSites.some((site) => typeof site !== "string")) {
				throw new ManifestError(
					`${fileWhere}.callSites must contain only strings for '${file.path}' in ${manifestPath}`,
				);
			}
			return {
				path,
				lines: file.lines,
				// null means NOT MEASURED. [] means measured and empty. Keeping
				// them distinct is the whole point: `[]` is compared, null is
				// reported as `unknown` and left alone.
				callSites: Array.isArray(callSites) ? [...callSites].map(normalizeRepoPath).sort() : null,
			};
		});

		return { name: runtime.name, extensions: [...extensions], files };
	});

	const owner = new Map();
	for (const runtime of runtimes) {
		for (const file of runtime.files) {
			const previous = owner.get(file.path);
			if (previous !== undefined) {
				throw new ManifestError(
					`path declared by both '${previous}' and '${runtime.name}': ${file.path} in ${manifestPath}`,
				);
			}
			owner.set(file.path, runtime.name);
		}
	}

	return {
		runtimes,
		declared: owner,
		tooling: (tooling ?? []).map(normalizeRepoPath),
	};
}

/** Which runtime, if any, would claim this tree path by extension. */
function claimingRuntime(path, runtimes) {
	for (const runtime of runtimes) {
		if (runtime.extensions.some((ext) => path.endsWith(ext))) return runtime.name;
	}
	return null;
}

/**
 * Lines in one blob at a SHA.
 *
 * Counted as newline BYTES out of a raw blob, which is exactly `wc -l`. Going
 * through raw bytes rather than decoded text means the count does not depend
 * on how the blob happens to decode, and it matches the command the manifest
 * writer ran (`git show <sha>:<path> | wc -l`). An empty blob measures 0
 * because it contains no newline byte - a real measurement of an empty file,
 * not a missing measurement.
 */
function lineCount(repo, sha, path) {
	const blob = gitBuffer(repo, ["cat-file", "blob", `${sha}:${path}`]);
	let count = 0;
	for (const byte of blob) if (byte === 0x0a) count += 1;
	return count;
}

/**
 * Recompute a declared file's call-site set.
 *
 * `git grep -lI <basename> <sha> -- .` lists the text files naming the
 * basename; -I skips binaries. Output is `<sha>:<path>`, which is stripped,
 * and the file itself is excluded so a file is never its own call site.
 *
 * A LIMIT OF THE MEASUREMENT, stated because it is measured and not
 * hypothetical: this measures files that spell the FILENAME. The Swift sources
 * in `packages/eyes/native/swift/` are reached through TypeScript identifiers
 * instead - `packages/eyes/utils/display.ts` calls the screen listing through
 * an interface named `ScreenListData`, `packages/eight/tools.ts` reaches it
 * through `windowList` - and neither ever spells `ScreenList.swift`. So for
 * those files this correctly reports an empty set, which means "no file spells
 * this basename" and NOT "nothing calls this file".
 *
 * That is precisely why a declared `callSites` array is compared EXACTLY
 * rather than required to be non-empty: `[]` is a faithful measurement and is
 * compared as one. Requiring it to be non-empty would turn a correct record
 * into a violation.
 *
 * The same measurement over-reports in the other direction, also measured
 * rather than assumed: the match is a bare substring, so `packages/lsp/index.ts`
 * is returned as a call site of `cli.py` because line 152 reads
 * `checkOnSave: { command: "clippy" }` and "clippy" contains "cli.py". That
 * hit is real output of the specified measurement and is reported as such.
 * It is NOT quietly filtered: a silent filter would make the reported set
 * differ from the command the manifest says produced it, which is the exact
 * failure this whole check is built to prevent.
 */

/** Call-site sets keyed by basename, so a shared basename is grepped once. */
function makeCallSiteResolver(repo, sha, tooling) {
	const cache = new Map();
	const excluded = new Set(tooling);
	return (path) => {
		const basename = path.split("/").pop();
		const cached = cache.get(basename);
		if (cached !== undefined) return cached.filter((entry) => entry !== path);
		const raw = git(repo, ["grep", "-lI", basename, sha, "--", "."], { allowExitOne: true });
		const sites = toLines(raw)
			.map((line) => line.replace(/^[0-9a-f]{7,40}:/, ""))
			.map(normalizeRepoPath)
			.filter((entry) => entry !== "" && !isSkippedPath(entry) && !excluded.has(entry))
			.sort();
		cache.set(basename, sites);
		return sites.filter((entry) => entry !== path);
	};
}

function parseArgs(argv) {
	const options = { manifest: null, repo: null, sha: null, json: false, write: false };
	for (let index = 0; index < argv.length; index += 1) {
		const arg = argv[index];
		const value = () => {
			const next = argv[index + 1];
			if (next === undefined) throw new ManifestError(`${arg} needs a value`);
			index += 1;
			return next;
		};
		if (arg === "--manifest") options.manifest = value();
		else if (arg === "--repo") options.repo = value();
		else if (arg === "--sha") options.sha = value();
		else if (arg === "--json") options.json = true;
		else if (arg === "--write") options.write = true;
		else if (arg === "--help" || arg === "-h") {
			console.log(
				"usage: check-foreign-runtimes.mjs [--manifest PATH] [--repo PATH] [--sha SHA] [--json] [--write]",
			);
			return null;
		} else throw new ManifestError(`unknown argument: ${arg}`);
	}
	return options;
}

/**
 * Check the tree against the manifest.
 *
 * Order is deliberate: existence first (a missing file makes every other
 * measurement of it meaningless), then line count, then call sites, and only
 * then the whole-tree sweep for undeclared foreign files.
 */
function check(repo, sha, runtimes, declared, tooling) {
	const treePaths = toLines(git(repo, ["ls-tree", "-r", "--name-only", sha]));
	const tree = new Set(treePaths);
	const callSites = makeCallSiteResolver(repo, sha, tooling);

	const violations = [];
	const checkedPerRuntime = new Map();

	for (const runtime of runtimes) {
		let checked = 0;
		for (const file of runtime.files) {
			if (!tree.has(file.path)) {
				violations.push({
					kind: "missing-file",
					runtime: runtime.name,
					path: file.path,
					detail: `declared by '${runtime.name}' but absent at ${sha}`,
				});
				continue;
			}
			checked += 1;

			const measuredLines = lineCount(repo, sha, file.path);
			if (measuredLines !== file.lines) {
				violations.push({
					kind: "line-count",
					runtime: runtime.name,
					path: file.path,
					declared: file.lines,
					measured: measuredLines,
				});
			}

			// Not measured, so not compared and not reported as a number.
			if (file.callSites === null) continue;

			const measuredSites = callSites(file.path);
			const declaredSet = new Set(file.callSites);
			const measuredSet = new Set(measuredSites);
			const added = measuredSites.filter((site) => !declaredSet.has(site));
			const removed = file.callSites.filter((site) => !measuredSet.has(site));
			if (added.length > 0 || removed.length > 0) {
				violations.push({
					kind: "call-site-drift",
					runtime: runtime.name,
					path: file.path,
					declaredSites: file.callSites,
					measuredSites,
					added,
					removed,
				});
			}
		}
		checkedPerRuntime.set(runtime.name, checked);
	}

	const undeclared = [];
	for (const path of treePaths) {
		if (isSkippedPath(path)) continue;
		if (declared.has(path)) continue;
		const runtime = claimingRuntime(path, runtimes);
		if (runtime !== null) undeclared.push({ path, runtime });
	}
	undeclared.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
	for (const entry of undeclared) {
		violations.push({
			kind: "undeclared-file",
			runtime: entry.runtime,
			path: entry.path,
			detail: `'${entry.runtime}' claims this path by extension; it is not declared`,
		});
	}

	return { violations, checkedPerRuntime };
}

/** The report, in one shape, for both the human and the `--json` path. */
function buildReport(repo, sha, manifestPath, runtimes, checkedPerRuntime, violations, tooling) {
	const declaredTotal = runtimes.reduce((sum, runtime) => sum + runtime.files.length, 0);
	const checkedTotal = runtimes.reduce(
		(sum, runtime) => sum + (checkedPerRuntime.get(runtime.name) ?? 0),
		0,
	);
	// A run that checked NOTHING cannot have found anything wrong, because it
	// measured nothing to find it in. Printing that as PASS makes a gate that
	// has stopped looking indistinguishable from a gate that looked and found
	// nothing - the same shape as "the check could not run", which exit 3
	// already exists to keep distinct from "the check passed".
	//
	// The reachable shape is a runtime whose declared extensions match no path
	// in the tree: declare `.rs`, ship no `.rs`, and the undeclared-file sweep
	// finds nothing either, so every other check is vacuously satisfied. That
	// is not a legitimately empty perimeter, and the sweep cannot catch it.
	const measuredNothing = checkedTotal === 0;
	const ok = violations.length === 0 && !measuredNothing;

	return {
		tool: "check-foreign-runtimes",
		ok,
		measured: !measuredNothing,
		exitCode: ok ? EXIT_OK : violations.length === 0 ? EXIT_UNMEASURED : EXIT_VIOLATION,
		repo,
		sha,
		manifest: manifestPath,
		checkedTotal,
		declaredTotal,
		runtimes: runtimes.map((runtime) => ({
			name: runtime.name,
			extensions: runtime.extensions,
			declared: runtime.files.length,
			checked: checkedPerRuntime.get(runtime.name) ?? 0,
			files: runtime.files.map((file) => ({
				path: file.path,
				lines: file.lines,
				callSites: file.callSites === null ? "unknown" : file.callSites,
			})),
		})),
		violations: violations.map((violation) => ({ ...violation })),
		// The declared exclusion, reported so the measurement's scope is
		// visible in the output and not hidden in the code.
		perimeterTooling: [...tooling].sort(),
	};
}

function printList(label, entries, indent) {
	console.log(`${indent}${label} (${entries.length}):`);
	if (entries.length === 0) {
		console.log(`${indent}  (none)`);
		return;
	}
	for (const entry of entries) console.log(`${indent}  ${entry}`);
}

function printReport(report, runtimes) {
	console.log(`check-foreign-runtimes: tree ${report.sha}`);
	console.log(`  repo:     ${report.repo}`);
	console.log(`  manifest: ${report.manifest}`);
	console.log(`  files checked per runtime:`);
	for (const runtime of runtimes) {
		const summary = report.runtimes.find((entry) => entry.name === runtime.name);
		// Printed per runtime and unconditionally, so a run that checked zero
		// files is visibly different from one that checked eight. That is the
		// whole reason this check exists.
		console.log(
			`    ${runtime.name}: ${summary.checked} checked of ${summary.declared} declared` +
				`  (extensions ${runtime.extensions.join(", ")})`,
		);
	}
	const declared = report.runtimes.reduce((sum, runtime) => sum + runtime.declared, 0);
	const compared = report.runtimes.reduce(
		(sum, runtime) => sum + runtime.files.filter((file) => file.callSites !== "unknown").length,
		0,
	);
	console.log(`  call-site sets compared: ${compared} of ${declared} declared file(s)`);
	// The exclusion is printed, never applied silently: these paths describe
	// the perimeter rather than call into it, and every one of them spells the
	// foreign basenames, so without this the check counts its own
	// declaration as 45 call sites and fails the moment it is installed.
	if (report.perimeterTooling.length > 0) {
		console.log(
			`  perimeter tooling excluded from call-site measurement (${report.perimeterTooling.length}):`,
		);
		for (const entry of report.perimeterTooling) console.log(`    ${entry}`);
	}

	// A violation list is NEVER suppressed, and never summarised away.
	//
	// This branch is reached first on purpose. `measured` is derived from how
	// many DECLARED files were found, so a manifest that declares an extension
	// and lists none of its files has checkedTotal 0 while the undeclared-file
	// sweep has found every matching path in the tree. Testing `!report.measured`
	// before printing violations would make that run report "no path in the
	// tree matched" - while suppressing the paths that DID match and ARE the
	// violations. A run that names its evidence is the whole point; a run that
	// reports a state contradicting the tree, while hiding it, is worse than no
	// check at all.
	const hasViolations = report.violations.length > 0;

	if (!hasViolations && !report.measured) {
		// Genuinely nothing: no violations AND no declared file found. Every
		// other check was vacuously satisfied, so this is its own outcome and
		// never a PASS - agreement found by measuring nothing is not evidence.
		console.log("");
		console.log("check-foreign-runtimes: FAIL - 0 file(s) checked; nothing was measured");
		for (const runtime of report.runtimes) {
			console.log(
				`  runtime '${runtime.name}' declares extensions ${runtime.extensions.join(", ")}` +
					` and ${runtime.declared} file(s), and no path in the tree matched them`,
			);
		}
		console.log("");
		console.log(
			`  A perimeter that matches nothing in the tree cannot be verified. Declare the files,`,
		);
		console.log(
			`  or drop the runtime. This is NOT a pass: exit ${report.exitCode}, not ${EXIT_OK}.`,
		);
		return;
	}

	if (report.ok) {
		const checked = report.runtimes.reduce((sum, runtime) => sum + runtime.checked, 0);
		console.log(
			`check-foreign-runtimes: PASS - ${checked} file(s) checked, every declared file present,` +
				` no undeclared foreign file, no call-site drift`,
		);
		return;
	}

	console.log("");
	for (const violation of report.violations) {
		switch (violation.kind) {
			case "undeclared-file":
				console.log(`  VIOLATION undeclared-file: ${violation.path}`);
				console.log(`    ${violation.detail}`);
				break;
			case "missing-file":
				console.log(`  VIOLATION missing-file: ${violation.path}`);
				console.log(`    ${violation.detail}`);
				break;
			case "line-count":
				console.log(`  VIOLATION line-count: ${violation.path}`);
				console.log(
					`    declared ${violation.declared} line(s), measured ${violation.measured} line(s)`,
				);
				break;
			case "call-site-drift":
				console.log(`  VIOLATION call-site-drift: ${violation.path}`);
				printList("declared call sites", violation.declaredSites, "    ");
				printList("measured call sites", violation.measuredSites, "    ");
				console.log(`    only in measured (+${violation.added.length}):`);
				console.log(
					violation.added.length === 0
						? "      (none)"
						: violation.added.map((s) => `      + ${s}`).join("\n"),
				);
				console.log(`    only in declared (-${violation.removed.length}):`);
				console.log(
					violation.removed.length === 0
						? "      (none)"
						: violation.removed.map((s) => `      - ${s}`).join("\n"),
				);
				break;
			default:
				console.log(`  VIOLATION ${violation.kind}: ${violation.path}`);
				break;
		}
	}
	console.log("");
	console.log(
		`check-foreign-runtimes: FAIL - ${report.violations.length} violation(s) at ${report.sha}`,
	);
	console.log(
		"  The manifest and the tree disagree: the declared perimeter is not what is in the tree.",
	);
	// The unmeasured case can also arrive WITH violations - a manifest that
	// declares an extension and lists none of its files has checkedTotal 0
	// while the sweep found every matching path. Say so, so the "0 checked"
	// line above cannot be misread as "the sweep also found nothing".
	if (!report.measured) {
		console.log(
			`  No DECLARED file was found (${report.checkedTotal} checked of ${report.declaredTotal} declared);`,
		);
		console.log(
			`  the ${report.violations.length} violation(s) above are paths found in the tree that nothing claims.`,
		);
	}
}

/**
 * The measured perimeter at one tree, in the manifest's own shape.
 *
 * Every number here comes from the same helpers the check uses - `lineCount`,
 * `makeCallSiteResolver`, `isSkippedPath`, `claimingRuntime` - so a manifest
 * produced by `--write` and a manifest verified by a plain run cannot disagree
 * about what the measurement means. A second implementation would be a second
 * definition of the perimeter, which is the thing this file exists to prevent.
 *
 * Declared fields (`status`, `reason`, `ciInvokers`, `note`) are carried over
 * untouched: they are assertions about intent, not measurements, and `--write`
 * has no evidence to re-derive them from.
 */
function measure(repo, sha, previous, tooling) {
	const treePaths = toLines(git(repo, ["ls-tree", "-r", "--name-only", sha]));
	const callSites = makeCallSiteResolver(repo, sha, tooling);

	const runtimes = previous.runtimes.map((runtime) => {
		const files = treePaths
			.filter((path) => !isSkippedPath(path))
			.filter((path) => claimingRuntime(path, [runtime]) !== null)
			.map((path) => ({
				path,
				lines: lineCount(repo, sha, path),
				callSites: callSites(path),
			}))
			.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));

		return {
			...runtime,
			fileCount: files.length,
			totalLines: files.reduce((sum, file) => sum + file.lines, 0),
			files,
		};
	});

	return {
		...previous,
		tree: sha,
		measurement: {
			...previous.measurement,
			tree: sha,
			rewrittenBy: "check-foreign-runtimes.mjs --write",
		},
		runtimes,
	};
}

/**
 * Replace the manifest with the perimeter measured at `sha`.
 *
 * Refuses when the measurement is empty. A rewrite that measured nothing would
 * turn every later run into a pass over an empty perimeter - the exact outcome
 * `EXIT_UNMEASURED` exists to make impossible - so it is refused here rather
 * than written and discovered later.
 */
function writeMeasuredManifest(repo, sha, manifestPath) {
	const previous = JSON.parse(readFileSync(manifestPath, "utf8"));
	const { tooling } = loadManifest(manifestPath);
	const next = measure(repo, sha, previous, tooling);

	const measured = next.runtimes.reduce((sum, runtime) => sum + runtime.fileCount, 0);
	if (measured === 0) {
		throw new ManifestError(
			`--write measured zero foreign files at ${sha}; refusing to replace ${manifestPath} with an empty perimeter`,
		);
	}

	writeFileSync(manifestPath, `${JSON.stringify(next, null, "\t")}\n`);
	console.error(
		`check-foreign-runtimes: rewrote ${manifestPath} at ${sha}: ${measured} file(s) across ${next.runtimes.length} runtime(s)`,
	);
}

function main(argv) {
	const options = parseArgs(argv);
	if (options === null) return EXIT_OK;

	const repo = resolveRepo(options.repo ?? ".");
	const sha = resolveSha(repo, options.sha);
	const manifestPath = findManifest(options.manifest, repo);

	// A write is followed immediately by the check in the same process, so the
	// run that measured the manifest is the run that verifies it. Writing and
	// then trusting the write without checking would let a bad measurement be
	// reported as a successful rewrite.
	if (options.write) writeMeasuredManifest(repo, sha, manifestPath);

	const { runtimes, declared, tooling } = loadManifest(manifestPath);

	const { violations, checkedPerRuntime } = check(repo, sha, runtimes, declared, tooling);
	const report = buildReport(
		repo,
		sha,
		manifestPath,
		runtimes,
		checkedPerRuntime,
		violations,
		tooling,
	);

	if (options.json) {
		console.log(JSON.stringify(report, report.ok ? null : 2));
	} else {
		printReport(report, runtimes);
	}

	// The report owns the verdict. Returning a verdict recomputed here from
	// `violations.length` alone is exactly how a zero-measurement run would
	// print FAIL and exit 0.
	return report.exitCode;
}

try {
	process.exitCode = main(process.argv.slice(2));
} catch (error) {
	if (error instanceof ManifestError) {
		console.error(`check-foreign-runtimes: ${error.message}`);
		console.error("check-foreign-runtimes: no perimeter could be checked. This is NOT a pass.");
		process.exitCode = EXIT_MANIFEST;
	} else if (error instanceof RepoError) {
		console.error(`check-foreign-runtimes: ${error.message}`);
		console.error("check-foreign-runtimes: no tree could be read. This is NOT a pass.");
		process.exitCode = EXIT_REPO;
	} else {
		console.error(`check-foreign-runtimes: ${error?.stack ?? error}`);
		process.exitCode = EXIT_MANIFEST;
	}
}
