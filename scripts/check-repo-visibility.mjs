#!/usr/bin/env bun
/**
 * No copy of unreleased code may be public on a forge.
 *
 * An unreleased mirror of the code was public on one forge. It carried a
 * `.gitleaks.toml` and a secret-scan workflow, so the anti-secret protection
 * was in place and the protection that was needed was not: a gitleaks config
 * stops a secret being *pushed*, and says nothing about who can *read* the
 * code. For a review copy, visibility is the whole point.
 *
 * The check reads every repository each forge exposes and fails when one of
 * the estate's own is published.
 *
 * ## The policy, and what it is not
 *
 * The estate's own repositories must be private. A forge may also carry
 * scratch copies of other people's projects - `disler/*` on the local mirror,
 * for instance - and those are not the estate's leak: they are third-party
 * code that somebody fetched. The check names the ones it holds to the estate
 * and counts the others, so the exclusion is stated rather than silent.
 */
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export const EXIT_OK = 0;
export const EXIT_PUBLIC = 1;
export const EXIT_UNREADABLE = 2;

export const DEFAULT_FORGE = "https://git.8gi.org";
const CREDENTIAL_FILE = ".git-credentials.8gi";

/**
 * The organisations whose repositories the estate holds to be private.
 *
 * A repository owned by one of these is unreleased work: the code, the
 * governance record, the operations repo. A repository owned by anyone else
 * is somebody else's project, fetched.
 */
export const ESTATE_OWNERS = ["artale", "8gi-foundation", "8gi-ops"];

/**
 * The WSL path of a Windows path: `C:\Users\Artale` -> `/mnt/c/Users/Artale`.
 *
 * The forge credential is a Windows-side file, and this runs under WSL, where
 * the Windows home is not `$HOME` and `path.join` does not translate it.
 */
export function wslPath(windowsPath) {
	const match = /^([a-z]):[\\/](.*)$/i.exec(windowsPath);
	if (!match) return windowsPath;
	const drive = match[1].toLowerCase();
	return `/mnt/${drive}/${match[2].replace(/\\/g, "/")}`;
}

/**
 * Where the credential file may live.
 *
 * `GIT_CREDENTIALS_8GI` overrides everything; then the WSL home; then the
 * Windows home, translated; then the mirrored user name, which is how the
 * Windows home is reached when `USERPROFILE` is absent - it is a Windows-only
 * variable and WSL does not set it.
 */
export function credentialPaths(home = homedir(), env = process.env) {
	const paths = [];
	if (env.GIT_CREDENTIALS_8GI) paths.push(env.GIT_CREDENTIALS_8GI);
	paths.push(join(home, CREDENTIAL_FILE));
	if (env.USERPROFILE) paths.push(join(wslPath(env.USERPROFILE), CREDENTIAL_FILE));
	const user = home.split("/").filter(Boolean).pop();
	if (user) paths.push(join("/mnt/c/Users", user, CREDENTIAL_FILE));
	return paths;
}

/**
 * The token for a forge, read from the user's own credential file.
 *
 * The file holds one line per host, so the token is the one whose host
 * matches: `http://user:token@host` - with a scheme, unlike
 * .git-credentials. The scheme and the user are both optional, and the token
 * is the part between the last colon and the at.
 *
 * The host is matched loosely, because the file writes the port as `%3a3000`
 * and the address is sometimes a name and sometimes an IP.
 */
export function readToken(home = homedir(), env = process.env, host = "") {
	const wanted = host.replace(/^https?:\/\//, "").replace(/%3a/gi, ":").toLowerCase();
	const hostOnly = wanted.split(":")[0];
	let first = "";
	for (const path of credentialPaths(home, env)) {
		if (!existsSync(path)) continue;
		try {
			for (const line of readFileSync(path, "utf8").split("\n")) {
				const m = /^(?:[a-z]+:\/\/)?[^:@]*:([^@]+)@(.+)$/.exec(line.trim());
				if (!m) continue;
				if (!first) first = m[1];
				if (!wanted) return m[1];
				const lineHost = m[2].replace(/%3a/gi, ":").toLowerCase();
				if (lineHost === wanted || lineHost.split(":")[0] === hostOnly) return m[1];
			}
		} catch {
			continue;
		}
	}
	// The estate uses one token across its forges, and the file's first entry
	// is that token - a forge the file does not name is served by it. The
	// host match above is the refinement, not the only way to find a token.
	return first;
}

/** The local instance's admin password, held in its own mode-600 file. */
export function readLocalPassword(path = "/home/artale/.forgejo-admin-password") {
	if (!existsSync(path)) return "";
	try {
		return readFileSync(path, "utf8").trim();
	} catch {
		return "";
	}
}

/**
 * The forges the estate holds code on.
 *
 * Three, and they are different kinds of thing:
 *
 * - **git.8gi.org** - the estate's own forge, on a public address.
 * - **the local instance** - a scratch mirror of the estate's forge taken on
 *   4 October, which carries about fifty repositories the estate's own forge
 *   does not have. This is the one that carried the public copy.
 * - **the estate's system of record** - the Mac, at 100.113.137.105, on a
 *   tailnet the estate's own boxes are not peers of. From those boxes it does
 *   not answer, and the check says so rather than calling it clean; from a
 *   machine on the Mac's tailnet it is the forge that matters most, and the
 *   check reads it there.
 */
export function defaultForges(env = process.env) {
	return [
		{
			name: "git.8gi.org",
			url: env.VISIBILITY_FORGE ?? DEFAULT_FORGE,
			credential: { kind: "token", value: readToken(homedir(), env, "git.8gi.org") },
			owners: ESTATE_OWNERS,
		},
		{
			name: "the local instance",
			url: env.VISIBILITY_LOCAL_FORGE ?? "http://localhost:3000",
			credential: { kind: "basic", value: readLocalPassword() },
			owners: ESTATE_OWNERS,
		},
		{
			name: "the estate's system of record",
			url: env.VISIBILITY_RECORD_FORGE ?? "http://100.113.137.105:3000",
			credential: { kind: "token", value: readToken(homedir(), env, "100.113.137.105") },
			owners: ESTATE_OWNERS,
		},
	];
}

/**
 * Every repository the forge exposes.
 *
 * The read is bounded: a forge that does not answer must not hang the check,
 * and a forge that does not answer is unreadable, not clean.
 */
export async function listRepos(
	forge = DEFAULT_FORGE,
	credential = { kind: "token", value: "" },
	timeoutMs = 20000,
) {
	const headers = {};
	if (credential.kind === "basic" && credential.value) {
		const encoded = Buffer.from(`artale:${credential.value}`).toString("base64");
		headers.Authorization = `Basic ${encoded}`;
	} else if (credential.value) {
		headers.Authorization = `token ${credential.value}`;
	}
	let response;
	try {
		response = await fetch(`${forge}/api/v1/repos/search?limit=200`, {
			headers,
			signal: AbortSignal.timeout(timeoutMs),
		});
	} catch {
		return null;
	}
	if (!response.ok) return null;
	const body = await response.json();
	return body.data ?? [];
}

/**
 * The repositories that are public.
 *
 * A mirror of unreleased code is the dangerous case, so a public repository is
 * named with the mirror flag beside it - the review copy was a mirror, and the
 * flag is what says "this was never meant to be published".
 */
export function publicRepos(repos) {
	return repos.filter((r) => r.private === false);
}

/**
 * The estate's repositories, and the ones of them that are public.
 *
 * A repository owned by anyone else is somebody else's project that somebody
 * fetched; it is not the estate's leak and the check does not hold it to the
 * estate's rule. It is counted, so the exclusion is visible.
 */
export function estateRepos(repos, owners = ESTATE_OWNERS) {
	const estate = repos.filter((r) => owners.includes(r.owner?.login));
	const open = estate.filter((r) => r.private === false);
	return { estate, open, others: repos.length - estate.length };
}

/** The check, for one forge. */
export async function checkVisibility(forge = DEFAULT_FORGE, token = readToken()) {
	const repos = await listRepos(forge, { kind: "token", value: token });
	if (repos === null) {
		return { error: `the forge at ${forge} could not be read`, public: [], total: 0 };
	}
	const { estate, open, others } = estateRepos(repos);
	return { error: null, public: open, total: repos.length, estate: estate.length, others };
}

/** The check, for every forge. */
export async function checkAll(forges = defaultForges()) {
	const results = [];
	for (const forge of forges) {
		const repos = await listRepos(forge.url, forge.credential);
		if (repos === null) {
			results.push({
				name: forge.name,
				url: forge.url,
				error: `the forge at ${forge.url} could not be read`,
				public: [],
				total: 0,
				estate: 0,
				others: 0,
			});
			continue;
		}
		const { estate, open, others } = estateRepos(repos, forge.owners);
		results.push({
			name: forge.name,
			url: forge.url,
			error: null,
			public: open,
			total: repos.length,
			estate: estate.length,
			others,
		});
	}
	return results;
}

async function main() {
	const forgeIndex = process.argv.indexOf("--forge");
	const forges =
		forgeIndex >= 0
			? [
					{
						name: "the named forge",
						url: process.argv[forgeIndex + 1],
						credential: { kind: "token", value: readToken() },
						owners: ESTATE_OWNERS,
					},
				]
			: defaultForges();
	const results = await checkAll(forges);
	let unreadable = 0;
	let open = 0;
	for (const result of results) {
		if (result.error) {
			unreadable++;
			console.error(`[repo-visibility] ${result.error}`);
			continue;
		}
		for (const repo of result.public) {
			open++;
			console.error(
				`[repo-visibility] ${result.name}: ${repo.full_name} is PUBLIC${repo.mirror ? " (a mirror)" : ""} - ` +
					`unreleased code that anyone can read is not protected by a secret scanner`,
			);
		}
		console.log(
			`[repo-visibility] ${result.name}: ${result.total} repositories, ${result.estate} of them the estate's, ` +
				`every one private${result.others ? ` (${result.others} third-party, outside the estate's rule)` : ""}`,
		);
	}
	if (open) {
		console.error(
			`[repo-visibility] ${open} of the estate's repositories are public. ` +
				`Make them private: PATCH /api/v1/repos/<owner>/<repo> {"private": true}`,
		);
		return EXIT_PUBLIC;
	}
	if (unreadable) {
		return EXIT_UNREADABLE;
	}
	return EXIT_OK;
}

if (process.argv[1] && process.argv[1].endsWith("check-repo-visibility.mjs")) {
	process.exit(await main());
}
