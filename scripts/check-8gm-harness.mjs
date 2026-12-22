#!/usr/bin/env bun
/**
 * The 8GM harness's agents must not be empty.
 *
 * An agent file with no content is a silently broken agent: the packager copies
 * it, the plugin conformance check passes it, and the harness runs it. Nothing
 * in the tree checked that an agent has a name, a description, or a single
 * line of mandate - which is how an emptied agent survived every gate in this
 * repository, twice, with the whole suite green.
 *
 * The committed copy was whole both times, so this is not about a commit: it
 * is about the gap between "the file is in the tree" and "the agent is there".
 *
 * Usage: bun scripts/check-8gm-harness.mjs
 * Exit 0 = every agent and rule has content, 1 = one does not, 2 = the
 * harness could not be read.
 */
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

export const EXIT_OK = 0;
export const EXIT_MALFORMED = 1;
export const EXIT_UNREADABLE = 2;

const ROOT = join(import.meta.dir, "..");
const AGENTS_DIR = join(ROOT, "packages", "8gm", "agents");
const RULES_DIR = join(ROOT, "packages", "8gm", "rules");

/**
 * The frontmatter keys a harness file must carry, and why.
 *
 * An AGENT is a person in the harness, so it has a name. A RULE is a rule, and
 * a rule is not anybody - the cursor plugin format asks a rule for a
 * description and leaves the name out, and asking for one here would have
 * failed a file that is exactly right.
 */
export const REQUIRED_FOR_AGENT = ["name", "description"];
export const REQUIRED_FOR_RULE = ["description"];

/** An agent with fewer lines than this has no mandates in it. */
export const MIN_LINES = 10;

/** Which set of keys a file must carry, from its extension. */
export function requiredFor(fileName) {
	return fileName.endsWith(".mdc") ? REQUIRED_FOR_RULE : REQUIRED_FOR_AGENT;
}

/** Parse the YAML frontmatter of a markdown file into a flat map. */
export function frontmatter(text) {
	if (!text.startsWith("---")) return {};
	const end = text.indexOf("\n---", 3);
	if (end < 0) return {};
	const out = {};
	for (const line of text.slice(3, end).split("\n")) {
		const m = /^([A-Za-z][A-Za-z0-9_-]*):\s*(.*)$/.exec(line);
		if (m) out[m[1]] = m[2].trim();
	}
	return out;
}

/** Check one harness file. */
export function checkFile(name, text) {
	const problems = [];
	if (text === null || text === undefined || text.trim().length === 0) {
		return [`${name}: is EMPTY - an empty agent is a silently broken agent`];
	}
	const meta = frontmatter(text);
	for (const key of requiredFor(name)) {
		if (!meta[key]) problems.push(`${name}: has no ${key} in its frontmatter`);
	}
	const lines = text.split("\n").length;
	// The line minimum is about AGENTS. A rule is short by nature - it is a
	// rule, not a persona, and a three-line rule that says the right thing
	// is a good rule.
	if (!name.endsWith(".mdc") && lines < MIN_LINES) {
		problems.push(`${name}: is ${lines} lines - an agent with no mandates in it`);
	}
	return problems;
}

/** Check every agent, and every rule. */
export function checkHarness(agentsDir = AGENTS_DIR, rulesDir = RULES_DIR) {
	const problems = [];
	const checked = [];
	for (const dir of [agentsDir, rulesDir]) {
		if (!existsSync(dir)) {
			problems.push(`${dir}: does not exist - the harness is not there`);
			continue;
		}
		let entries;
		try {
			entries = readdirSync(dir);
		} catch (err) {
			problems.push(`${dir}: could not be read: ${err.message}`);
			continue;
		}
		const files = entries.filter((f) => f.endsWith(".md") || f.endsWith(".mdc")).sort();
		if (!files.length) problems.push(`${dir}: has no harness files in it`);
		for (const file of files) {
			const path = join(dir, file);
			checked.push(path);
			problems.push(...checkFile(file, readFileSync(path, "utf8")));
		}
	}
	if (!checked.length) problems.push("no harness files were found at all");
	return { problems, checked: checked.length };
}

function main() {
	const result = checkHarness();
	for (const problem of result.problems) console.error(`[8gm-harness] ${problem}`);
	if (result.problems.length) {
		console.error(`[8gm-harness] ${result.problems.length} problem(s) with the harness`);
		return EXIT_MALFORMED;
	}
	console.log(`[8gm-harness] ${result.checked} harness file(s), every one has content`);
	return EXIT_OK;
}

if (process.argv[1] && process.argv[1].endsWith("check-8gm-harness.mjs")) {
	process.exit(main());
}
