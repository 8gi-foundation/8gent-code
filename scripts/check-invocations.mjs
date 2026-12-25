#!/usr/bin/env node
/**
 * Every declared control must have an invocation site outside its own file.
 *
 * Why this exists
 * ---------------
 * A control that nothing runs is indistinguishable from a control that is
 * broken, except that it is silent. `scripts/excluded-parse-check.test.mjs`
 * had 8 tests and 130 lines and was reachable from NO `bun test` invocation in
 * any workflow (instance #8 of the 8SO session evidence). Counting its
 * existence as coverage is exactly the mistake this check exists to stop.
 *
 * Three filters, each load-bearing, each from a real measurement error:
 *
 *   1. `package.json` is a SCRIPT DEFINITION, not an invocation. A grep that
 *      finds `"preflight:parse": "node scripts/excluded-parse-check.mjs"` and
 *      concludes the gate runs is reporting that someone WROTE the name down.
 *      What proves it runs is the same name in a workflow file or in a
 *      `scripts/*.sh` file, which is something a runner or a gate executes.
 *      Counting the definition as proof of wiring is instance #26: a 200
 *      proves a path exists, not that its content is mine.
 *
 *   2. A hit in `.yaml`/`.yml` is a KEY, not an invocation. `escalates_to`
 *      appears 8 times in `config/board-vessels.yaml` and is read by nothing.
 *      The shape is right and no code consumes it. YAML hits are therefore
 *      rejected for `symbol` controls.
 *
 *   3. A line with `export`, `function`, `def`, `const` or `interface` before
 *      the name is a DEFINITION, not a use. It names the thing again; it does
 *      not call it.
 *
 * A fourth filter was added because running this script falsified the first
 * three: the two entrypoints that `.github/workflows/ci.yml` actually invokes
 * were scored UNWIRED while this file's own header prose scored them WIRED. A
 * comment line (`*`, `//`, `#`) mentions a name without being able to run it,
 * so comment and prose lines are rejected too. That is the same shape as the
 * three above - text that says a name is not a thing that runs it - and it is
 * stated here rather than left implicit.
 *
 * WHAT COUNTS AS WIRED (and what does not)
 * ----------------------------------------
 * A control is WIRED when its name occurs at least once, in a file other than
 * the file that defines it, on a line that is not a definition, inside a file
 * allowed to invoke a control of that kind:
 *
 *   entrypoint -> a workflow file (.github/workflows/*.yml|yaml) or
 *                 scripts/*.sh. Those are the two places in this repo where
 *                 something actually executes a named thing.
 *   symbol    -> any searched source file except .yaml/.yml.
 *
 * Never: `package.json`, the manifest itself, the defining file, or this
 * check's own source and test file. Those last two are the instrument, not
 * the subject: a file that names a control in order to talk about the control
 * is not evidence that the control runs. Measured, not hypothetical - see
 * INSTRUMENT_FILES below.
 *
 * Stated limits, so the printed number is read with them:
 *   - matching is textual, and the definition test is positional: a line is a
 *     definition if `export`/`function`/`def`/`const`/`interface` appears
 *     anywhere before the name. So `const x = f();` is rejected even though it
 *     is a call, and a multi-line re-export (`export {` on one line, `name,`
 *     on the next) is counted as an invocation. Both err toward reporting a
 *     control for a human to look at rather than passing a control that has
 *     stopped running.
 *   - an `entrypoint` may legitimately be invoked by hand from a shell, which
 *     leaves no file trace. Such a control is reported UNWIRED here. Declare
 *     it only if a file should be able to prove it runs.
 *
 * ALIASES
 * -------
 * A control may declare `aliases`: other names under which it is invoked. A
 * workflow that runs `bun run preflight:parse` never spells the filename of
 * the script that name runs, so searching only the filename would report a
 * gate that CI runs on every commit as unwired. A WIRED verdict through an
 * alias is printed with `via alias '<name>'` so it is never mistaken for a hit
 * on the control's own name.
 *
 * EXIT CODES (all three reachable)
 * ---------------------------------
 *   0  every control has an invocation site
 *   2  at least one control has none (printed with its kind)
 *   3  the manifest is missing, unreadable, unparseable, or structurally
 *      invalid, or the arguments were not understood
 *
 * Exit 3 exists so that "the check could not run" never prints as "every
 * control is wired". A missing manifest that defaulted to success would be the
 * same class of failure as the gate that could not fail: it would be believed.
 *
 * Run: bun scripts/check-invocations.mjs
 *      bun scripts/check-invocations.mjs --root <dir> --manifest <file>
 */
import { existsSync, lstatSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));

/** Build outputs and vendored code. Never repo sources, never an enforcement site. */
const SKIP_DIRS = new Set([".git", "node_modules", "dist", ".next", "coverage", "vendor"]);

/** Where a CI runner executes a named thing. */
const WORKFLOW_DIR = ".github/workflows";

/**
 * Directories entered even though they are dotfile directories.
 *
 * `.github` is the one exception, and only its `workflows` child. Every other
 * dot directory is per-machine state (`.8gent/`, `.claude/`) or VCS metadata,
 * but a workflow file is the primary proof that an entrypoint runs, so
 * pruning `.github` would make this check unable to ever see the evidence it
 * exists to look for.
 */
const ENTER_ANYWAY = new Set([`${WORKFLOW_DIR}/workflows`]);

/** `.sh` gates live beside each other in scripts/ and shell out to each other. */
const SCRIPTS_SHELL = /^scripts\/[^/]+\.sh$/;

/**
 * This check and its tests are the INSTRUMENT, not the subject.
 *
 * They are excluded from the search for the same reason the manifest is: a
 * file that names a control in order to talk ABOUT the control cannot be the
 * evidence that the control runs. Measured, not hypothetical: this file's
 * header documents `escalates_to` as the yaml-filter example, and the test
 * file builds eight synthetic `escalates_to` yaml lines as fixtures. With both
 * files in scope, `escalates_to` - which 8SO recorded as appearing 8 times in
 * `config/board-vessels.yaml` and being read by nothing - was scored WIRED
 * against a fixture, in the checker that was supposed to catch it.
 */
const INSTRUMENT_FILES = new Set([
	"scripts/check-invocations.mjs",
	"scripts/check-invocations.test.mjs",
]);

/**
 * Files above this size are never read. The repo carries a 419 KB PDF and a
 * 153 KB CHANGELOG; a control name cannot meaningfully be invoked from inside
 * a blob, and reading every blob would make the run time a function of what is
 * checked out rather than of what is declared. Every file skipped is counted
 * and printed, so the searched-file total carries its own limit.
 */
const MAX_FILE_BYTES = 2 * 1024 * 1024;

/** A NUL in the first block means binary. Used only to skip, never to match. */
const BINARY_PROBE_BYTES = 8000;

const DEFINITION_KEYWORDS = /\b(?:export|function|def|const|interface)\b/;

const KINDS = new Set(["entrypoint", "symbol"]);

const DEFAULT_MANIFEST = "scripts/invocation-controls.json";

/** Raised only for manifest and argument problems. Always exits 3. */
class ManifestError extends Error {}

/** Posix-style path relative to the searched root, so manifests stay portable. */
function toRepoPath(root, absolute) {
	return relative(root, absolute).split(sep).join("/");
}

/**
 * Should this directory be left unentered?
 *
 * Build outputs and vendored code are never repo sources. Every dot-prefixed
 * directory is per-machine state (`.8gent/`, `.claude/`) or VCS metadata, with
 * one exception: `.github` and its `workflows` child are entered, because a
 * workflow file is the primary proof that an entrypoint runs. Pruning them
 * would leave this check unable to see the evidence it exists to look for.
 */
function shouldSkipDir(name, repoPath) {
	if (SKIP_DIRS.has(name)) return true;
	if (!name.startsWith(".")) return false;
	if (name === ".github") return false; // carries only workflows
	return !ENTER_ANYWAY.has(repoPath);
}

/**
 * Walk the repo, collecting every file that could carry an invocation site.
 *
 * Symlinks are not followed: `8GENT.md -> AGENTS.md` and `.git` are links,
 * and following them would double-count a file and could cycle.
 */
function collectFiles(root) {
	const files = [];
	const skippedDirs = new Map();
	let unreadableDirs = 0;

	function visit(dir) {
		let entries;
		try {
			entries = readdirSync(dir, { withFileTypes: true });
		} catch {
			unreadableDirs++;
			return;
		}
		for (const entry of entries) {
			const absolute = join(dir, entry.name);
			if (entry.isDirectory()) {
				const repoPath = toRepoPath(root, absolute);
				if (shouldSkipDir(entry.name, repoPath)) {
					skippedDirs.set(entry.name, (skippedDirs.get(entry.name) ?? 0) + 1);
					continue;
				}
				visit(absolute);
				continue;
			}
			if (!entry.isFile()) continue; // symlinks, sockets, fifos
			files.push(absolute);
		}
	}

	visit(root);
	return { files, skippedDirs, unreadableDirs };
}

/**
 * Read a file once, or report why it was not read.
 * Returns `{ text }` or `{ skip: "binary" | "oversized" | "unreadable" }`.
 */
function readSearchable(absolute) {
	let stats;
	try {
		stats = lstatSync(absolute);
	} catch {
		return { skip: "unreadable" };
	}
	if (stats.size > MAX_FILE_BYTES) return { skip: "oversized" };
	let bytes;
	try {
		bytes = readFileSync(absolute);
	} catch {
		return { skip: "unreadable" };
	}
	if (bytes.subarray(0, BINARY_PROBE_BYTES).includes(0)) return { skip: "binary" };
	return { text: bytes.toString("utf8") };
}

/**
 * Does this line invoke the name, or merely declare it?
 *
 * True when at least one occurrence of `name` has no definition keyword
 * anywhere before it on that line. The test is positional and blunt, which is
 * the specified rule, and it has a consequence worth stating rather than
 * hiding:
 *
 *   const result = doThing();   <- REJECTED as a definition
 *
 * That line is a real call. It is rejected anyway, because `const` precedes
 * the name. A declaration and a call are only distinguishable by parsing the
 * line's shape, and this check does not parse. A control whose every call
 * site happens to be assigned on the same line will therefore be reported
 * UNWIRED. That direction is deliberate: a false UNWIRED is a name someone has
 * to look at, whereas a false WIRED is a control that stops running silently.
 */
function lineInvokesName(line, name) {
	for (let at = line.indexOf(name); at !== -1; at = line.indexOf(name, at + 1)) {
		if (!DEFINITION_KEYWORDS.test(line.slice(0, at))) return true;
	}
	return false;
}

/**
 * Lines that quote a control name without being able to invoke it.
 *
 * Prose mentioning the name is evidence of nothing. Without this, a control
 * that is described in this file's own header, or in a report that explains
 * why it is unwired, would be scored WIRED by the checker documenting it. That
 * is the same shape as the filters above: text that says the name is not a
 * thing that runs the name.
 */
function isDocumentationLine(line) {
	return /^\s*(?:\/\*|\*|\/\/|#)/.test(line);
}

/**
 * Is this file allowed to be the invocation site for a control of this kind?
 * Returns `null` when it counts, or the reason it does not.
 */
function rejectionReason(repoPath, kind) {
	const base = repoPath.slice(repoPath.lastIndexOf("/") + 1);
	// This check and its tests describe controls; they do not run them.
	if (INSTRUMENT_FILES.has(repoPath)) return "this check's own source or tests, not an invocation";
	// Filter 1: a `package.json` hit is the author writing the name down.
	if (base === "package.json") return "package.json script definition, not an invocation";
	if (repoPath.startsWith(`${WORKFLOW_DIR}/`)) return null; // a workflow executes things
	if (kind === "entrypoint") {
		if (SCRIPTS_SHELL.test(repoPath)) return null; // scripts/*.sh gates
		return `entrypoint needs a workflow file or scripts/*.sh, not ${repoPath}`;
	}
	// Filter 2: YAML holds keys; nothing reads them.
	if (/\.ya?ml$/.test(repoPath)) return "yaml key, not an invocation";
	return null;
}

/**
 * One read of every searchable file, classified against every control at once.
 *
 * The per-file verdicts (`defining file`, `package.json`, wrong kind of file)
 * do not depend on the line, so they are computed once per file and reused for
 * each hit inside it.
 *
 * A file that cannot be read (binary, oversized, unreadable) is counted ONCE,
 * against the searched-file total, and never against a control. Charging every
 * unreadable file to every control's tally would report "120 binary hits" for
 * a name that occurs in no file at all, which is how a real count and its
 * limits get separated from each other.
 */
function scan(files, root, controls) {
	const hits = controls.map(() => []);
	const rejected = controls.map(() => new Map());
	const notRead = new Map();
	let read = 0;

	const bump = (index, reason) => {
		const counts = rejected[index];
		counts.set(reason, (counts.get(reason) ?? 0) + 1);
	};

	for (const absolute of files) {
		const repoPath = toRepoPath(root, absolute);
		const contents = readSearchable(absolute);
		if (contents.skip !== undefined) {
			notRead.set(contents.skip, (notRead.get(contents.skip) ?? 0) + 1);
			continue;
		}
		read++;
		const fileVerdict = controls.map((control) => {
			if (repoPath === control.file) return `defining file (${control.file})`;
			return rejectionReason(repoPath, control.kind);
		});
		const lines = contents.text.split(/\r?\n/);
		for (const [offset, line] of lines.entries()) {
			// Prose never invokes anything; decide this once per line, not per control.
			const isProse = isDocumentationLine(line);
			for (const [index, control] of controls.entries()) {
				// A control is matched under its own name first; if that finds
				// nothing, its aliases are tried. The reported hit always says
				// which term matched, so a WIRED verdict can be traced back to
				// the text that produced it.
				for (const term of [control.name, ...control.aliases]) {
					if (!line.includes(term)) continue;
					// Prose is checked before the file-kind rule so that a
					// comment naming an entrypoint reports WHY it was rejected
					// ("this is a comment") rather than a true but less useful
					// reason ("this file is not a workflow"). Both reject it.
					if (isProse) {
						bump(index, "comment or prose mention, not an invocation");
						continue;
					}
					const reason = fileVerdict[index];
					if (reason !== null) {
						bump(index, reason);
						continue;
					}
					// Filter 3.
					if (!lineInvokesName(line, term)) {
						bump(index, "definition line (a keyword precedes the name)");
						continue;
					}
					hits[index].push({
						repoPath,
						line: offset + 1,
						text: line.trim(),
						term,
						alias: term !== control.name,
					});
				}
			}
		}
	}
	return { hits, rejected, notRead, read };
}

/**
 * Load and validate the manifest.
 *
 * JSON is read and parsed. A `.ts`/`.mjs`/`.js` manifest is imported, so a
 * declared list may be computed rather than written out. Anything that is not
 * an array of `{ name, file, kind }` with a known kind is a manifest problem,
 * not an unwired control: a malformed list cannot support the claim "every
 * control is wired".
 */
async function loadControls(manifestPath) {
	if (!existsSync(manifestPath)) throw new ManifestError(`manifest not found: ${manifestPath}`);

	const isJson = manifestPath.endsWith(".json");
	let parsed;
	if (isJson) {
		let text;
		try {
			text = readFileSync(manifestPath, "utf8");
		} catch (error) {
			throw new ManifestError(`manifest unreadable: ${manifestPath} (${error.message})`);
		}
		try {
			parsed = JSON.parse(text);
		} catch (error) {
			throw new ManifestError(`manifest unparseable: ${manifestPath} (${error.message})`);
		}
	} else {
		try {
			parsed = await import(pathToFileURL(manifestPath).href);
		} catch (error) {
			throw new ManifestError(`manifest unimportable: ${manifestPath} (${error.message})`);
		}
	}

	const controls = Array.isArray(parsed) ? parsed : parsed?.controls;
	if (!Array.isArray(controls))
		throw new ManifestError(`manifest has no controls array: ${manifestPath}`);
	for (const [index, control] of controls.entries()) {
		const where = `controls[${index}]`;
		if (!control || typeof control !== "object" || Array.isArray(control)) {
			throw new ManifestError(`${where} is not an object in ${manifestPath}`);
		}
		for (const field of ["name", "file", "kind"]) {
			if (typeof control[field] !== "string" || control[field].length === 0) {
				throw new ManifestError(`${where}.${field} is missing or not a string in ${manifestPath}`);
			}
		}
		if (!KINDS.has(control.kind)) {
			throw new ManifestError(
				`${where}.kind is "${control.kind}", expected entrypoint or symbol, in ${manifestPath}`,
			);
		}
		control.aliases ??= [];
		if (
			!Array.isArray(control.aliases) ||
			control.aliases.some((a) => typeof a !== "string" || !a)
		) {
			throw new ManifestError(
				`${where}.aliases must be an array of non-empty strings in ${manifestPath}`,
			);
		}
	}
	return controls;
}

function printLimits(root, controls, walk, read, notRead) {
	const skippedDirs = [...walk.skippedDirs.entries()]
		.sort((a, b) => b[1] - a[1])
		.map(([name, count]) => `${name} (${count})`)
		.join(", ");
	const notReadTotal = [...notRead.values()].reduce((sum, count) => sum + count, 0);
	console.log(`check-invocations: ${controls.length} control(s) declared; searching ${root}`);
	console.log(
		`  files considered: ${walk.files.length}; read as text: ${read}; not read: ${notReadTotal}` +
			(notReadTotal > 0
				? ` (${[...notRead.entries()].map(([why, count]) => `${why}: ${count}`).join(", ")})`
				: "") +
			`; directories never entered: ${skippedDirs || "none"}; directories unreadable: ${walk.unreadableDirs}`,
	);
	console.log(
		"  a control counts as WIRED when its name appears in a file other than the one that defines it,",
	);
	console.log(
		"  on a line that is not a comment and carries no `export`/`function`/`def`/`const`/`interface`",
	);
	console.log("  before the name, and in a file allowed to invoke that kind:");
	console.log("    entrypoint -> .github/workflows/*.yml|yaml or scripts/*.sh");
	console.log("    symbol     -> any file read above except .yaml/.yml");
	console.log(
		"  never counted: package.json (a script definition is not an invocation), the manifest,",
	);
	console.log(
		"  the defining file, and this check's own source and tests. Matching is textual and positional:",
	);
	console.log(
		"  a multi-line re-export line that carries the name but not the keyword counts as an",
	);
	console.log(
		"  invocation, a definition keyword anywhere earlier in the line rejects it, and an entrypoint",
	);
	console.log("  invoked only by hand leaves no file trace.");
}

function parseArgs(argv) {
	const options = { root: null, manifest: null };
	for (let index = 0; index < argv.length; index += 1) {
		const arg = argv[index];
		if (arg === "--root") {
			const value = argv[++index];
			if (!value) throw new ManifestError("--root needs a directory");
			options.root = value;
		} else if (arg === "--manifest") {
			const value = argv[++index];
			if (!value) throw new ManifestError("--manifest needs a file");
			options.manifest = value;
		} else if (arg === "--help" || arg === "-h") {
			console.log("usage: check-invocations.mjs [--root <dir>] [--manifest <file>]");
			return null;
		} else {
			throw new ManifestError(`unknown argument: ${arg}`);
		}
	}
	return options;
}

async function main(argv) {
	const options = parseArgs(argv);
	if (options === null) return 0;

	const root = resolve(options.root ?? join(SCRIPT_DIR, ".."));
	const manifestPath = resolve(options.manifest ?? join(root, DEFAULT_MANIFEST));

	let controls;
	try {
		controls = await loadControls(manifestPath);
	} catch (error) {
		if (error instanceof ManifestError) {
			console.error(`check-invocations: ${error.message}`);
			console.error("check-invocations: no control could be classified. This is NOT a pass.");
			return 3;
		}
		throw error;
	}

	const walk = collectFiles(root);
	// The manifest declares the controls, so it can never be their invocation.
	const manifestRepoPath = toRepoPath(root, manifestPath);
	const files = walk.files.filter((absolute) => toRepoPath(root, absolute) !== manifestRepoPath);
	const { hits, rejected, notRead, read } = scan(files, root, controls);

	printLimits(root, controls, walk, read, notRead);

	const unwired = [];
	for (const [index, control] of controls.entries()) {
		const found = hits[index];
		if (found.length > 0) {
			const first = found[0];
			const more = found.length > 1 ? ` (+${found.length - 1} more)` : "";
			// An alias hit says which name was matched, so a WIRED verdict
			// through `preflight:parse` is not mistaken for a hit on the
			// filename itself.
			const via = first.alias ? ` via alias '${first.term}'` : "";
			console.log(
				`  WIRED   ${control.name} (${control.kind})${via} <- ${first.repoPath}:${first.line}${more}`,
			);
			continue;
		}
		unwired.push(control);
		const missing = existsSync(join(root, control.file))
			? ""
			: "  [defining file is absent from disk]";
		console.log(`  UNWIRED ${control.name} (${control.kind})${missing}`);
		for (const [reason, count] of [...rejected[index].entries()].sort((a, b) => b[1] - a[1])) {
			console.log(`            ${count} hit(s) rejected: ${reason}`);
		}
	}

	if (unwired.length === 0) {
		console.log(`check-invocations: PASS - ${controls.length}/${controls.length} controls wired`);
		return 0;
	}
	console.log(
		`check-invocations: FAIL - ${unwired.length}/${controls.length} controls have no invocation site`,
	);
	for (const control of unwired) console.log(`  unwired: ${control.name} (${control.kind})`);
	return 2;
}

try {
	process.exitCode = await main(process.argv.slice(2));
} catch (error) {
	console.error(`check-invocations: ${error?.stack ?? error}`);
	process.exitCode = 3;
}
