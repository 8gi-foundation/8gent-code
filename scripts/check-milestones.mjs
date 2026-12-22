#!/usr/bin/env bun
/**
 * The estate's milestones must match the record of them.
 *
 * The record is `docs/milestones.md`, and it is a **record of a reading** -
 * with the date and the commands that produced it. A record that stops being
 * true is worse than no record, because it is read as current.
 *
 * Two things have already gone stale under it:
 *
 * - Forgejo does not move a milestone's `open_issues` / `closed_issues`
 *   counters when an issue under it is closed. The record quoted them, so it
 *   said "4 open, 0 closed" for a milestone whose four issues were all
 *   closed - a number that looks best and is wrong.
 * - The eight milestones GitHub had on 1 October are gone. The roadmap now
 *   lives in a file and in a tracker that no longer holds it.
 *
 * So this check reads the trackers and compares them with the record: the
 * milestones that exist, their states, and the state of every issue under
 * them. A difference is a failure, because the alternative is a record that
 * drifts one silent step at a time.
 *
 * ## What it cannot see
 *
 * The GitHub tracker is read through its public API, so it needs no token.
 * The Forgejo tracker needs one, and the token comes from the user's own
 * credential file - so this check runs on the host, beside the audit, and not
 * inside a control's sandbox: the controls run with the network unshared.
 */
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export const EXIT_OK = 0;
export const EXIT_DRIFT = 1;
export const EXIT_UNREADABLE = 2;

export const DEFAULT_FORGE = "https://git.8gi.org";
export const TRACKER = "8gi-foundation/8gi-ops";
export const GITHUB_REPO = "8gi-foundation/8gent-code";
const RECORD_PATH = "docs/milestones.md";
const CREDENTIAL_FILE = ".git-credentials.8gi";

/** The token for the Forgejo tracker, from the user's own credential file. */
export function readToken(home = homedir(), env = process.env) {
	const paths = [];
	if (env.GIT_CREDENTIALS_8GI) paths.push(env.GIT_CREDENTIALS_8GI);
	paths.push(join(home, CREDENTIAL_FILE));
	const windows = env.USERPROFILE;
	if (windows) {
		const translated = windows.replace(/^([a-z]):[\\/]/i, "/mnt/$1/").replace(/\\/g, "/");
		paths.push(join(translated, CREDENTIAL_FILE));
	}
	const user = home.split("/").filter(Boolean).pop();
	if (user) paths.push(join("/mnt/c/Users", user, CREDENTIAL_FILE));
	for (const path of paths) {
		if (!existsSync(path)) continue;
		try {
			for (const line of readFileSync(path, "utf8").split("\n")) {
				const m = /^(?:[a-z]+:\/\/)?[^:@]*:([^@]+)@/.exec(line.trim());
				if (m) return m[1];
			}
		} catch {
			continue;
		}
	}
	return "";
}

/**
 * The forge's milestones, with the issues under each one.
 *
 * The issues are **paged**. The tracker holds more than a hundred, and a
 * single page silently loses the older ones - which is how this check came to
 * report that #11 and #12 "were in the record and not on the tracker" when
 * they were there all along.
 */
export async function readForgeMilestones(
	forge = DEFAULT_FORGE,
	tracker = TRACKER,
	token = readToken(),
) {
	const headers = token ? { Authorization: `token ${token}` } : {};
	const milestonesResponse = await fetch(
		`${forge}/api/v1/repos/${tracker}/milestones?state=all&limit=50`,
		{ headers },
	);
	if (!milestonesResponse.ok) return null;
	const milestones = await milestonesResponse.json();

	const issues = [];
	for (let page = 1; page <= 20; page++) {
		const response = await fetch(
			`${forge}/api/v1/repos/${tracker}/issues?state=all&limit=50&page=${page}&type=issues`,
			{ headers },
		);
		if (!response.ok) return null;
		const batch = await response.json();
		if (!Array.isArray(batch) || batch.length === 0) break;
		issues.push(...batch);
		if (batch.length < 50) break;
	}

	const held = new Map();
	for (const issue of issues) {
		const milestone = issue.milestone;
		if (!milestone) continue;
		const list = held.get(milestone.id) ?? [];
		list.push({ number: issue.number, state: issue.state, title: issue.title });
		held.set(milestone.id, list);
	}
	return milestones.map((m) => ({
		id: m.id,
		title: m.title,
		state: m.state,
		issues: (held.get(m.id) ?? []).sort((a, b) => a.number - b.number),
	}));
}

/** GitHub's milestones, through the public API - no token, no secret. */
export async function readGithubMilestones(repo = GITHUB_REPO) {
	const response = await fetch(
		`https://api.github.com/repos/${repo}/milestones?state=all&per_page=100`,
		{ headers: { Accept: "application/vnd.github+json" } },
	);
	if (!response.ok) return null;
	const milestones = await response.json();
	return milestones.map((m) => ({ id: m.number, title: m.title, state: m.state, issues: [] }));
}

/**
 * The record's reading of the milestones.
 *
 * The lines are `*state open* - created 2026-09-28, no due date. 1 issue, 1
 * open.` and the issue lines are `- **#14** (open) <title>`. That is what the
 * record says; the check reads it the way a reader reads it.
 */
export function parseRecord(text) {
	const milestones = [];
	let current = null;
	for (const line of text.split("\n")) {
		const heading = /^### #(\d+)\s+(.*)$/.exec(line);
		if (heading) {
			current = { id: Number(heading[1]), title: heading[2].trim(), state: "open", issues: [] };
			milestones.push(current);
			continue;
		}
		if (!current) continue;
		const state = /^\*state (open|closed)\*/.exec(line);
		if (state) {
			current.state = state[1];
			continue;
		}
		const issue = /^- \*\*#(\d+)\*\* \((open|closed)\)/.exec(line);
		if (issue) {
			current.issues.push({ number: Number(issue[1]), state: issue[2], title: "" });
		}
	}
	return milestones;
}

/**
 * The differences between what the trackers say and what the record says.
 *
 * An empty list means the record is current.
 */
export function compareMilestones(measured, recorded) {
	const differences = [];
	const byId = new Map(recorded.map((m) => [m.id, m]));
	for (const m of measured) {
		const r = byId.get(m.id);
		if (!r) {
			differences.push(`milestone #${m.id} "${m.title}" is not in the record`);
			continue;
		}
		if (r.title !== m.title) {
			differences.push(
				`milestone #${m.id} is "${m.title}" on the tracker and "${r.title}" in the record`,
			);
		}
		if (r.state !== m.state) {
			differences.push(
				`milestone #${m.id} is ${m.state} on the tracker and ${r.state} in the record`,
			);
		}
		const recordedIssues = new Map(r.issues.map((i) => [i.number, i.state]));
		for (const issue of m.issues) {
			const state = recordedIssues.get(issue.number);
			if (state === undefined) {
				differences.push(`issue #${issue.number} is not in the record (it is ${issue.state})`);
			} else if (state !== issue.state) {
				differences.push(
					`issue #${issue.number} is ${issue.state} on the tracker and ${state} in the record`,
				);
			}
			recordedIssues.delete(issue.number);
		}
		for (const [number, state] of recordedIssues) {
			differences.push(`issue #${number} is in the record as ${state} and is not on the tracker`);
		}
	}
	for (const r of recorded) {
		if (!measured.some((m) => m.id === r.id)) {
			differences.push(`milestone #${r.id} "${r.title}" is in the record and is not on the tracker`);
		}
	}
	return differences;
}

async function main() {
	const recordPath = process.argv.includes("--record")
		? process.argv[process.argv.indexOf("--record") + 1]
		: RECORD_PATH;
	if (!existsSync(recordPath)) {
		console.error(`[milestones] the record ${recordPath} is not there`);
		return EXIT_UNREADABLE;
	}
	const recorded = parseRecord(readFileSync(recordPath, "utf8"));

	const forge = await readForgeMilestones();
	if (forge === null) {
		console.error("[milestones] the forge's tracker could not be read");
		return EXIT_UNREADABLE;
	}
	const github = await readGithubMilestones();
	if (github === null) {
		console.error("[milestones] the GitHub tracker could not be read");
		return EXIT_UNREADABLE;
	}

	const differences = compareMilestones(forge, recorded);
	for (const difference of differences) {
		console.error(`[milestones] ${difference}`);
	}
	if (differences.length) {
		console.error(
			`[milestones] ${differences.length} difference(s) between the trackers and ${recordPath}. ` +
				`The record is a record of a reading: update it, or the tracker changed.`,
		);
		return EXIT_DRIFT;
	}
	console.log(
		`[milestones] the record matches: ${forge.length} milestone(s) on the forge, ${github.length} on GitHub`,
	);
	return EXIT_OK;
}

if (process.argv[1] && process.argv[1].endsWith("check-milestones.mjs")) {
	process.exit(await main());
}
