#!/usr/bin/env bun
/**
 * No copy of unreleased code may be public on a forge.
 *
 * The finding this exists for: an unreleased mirror of the 8GI code was
 * `private: false` on a forge. It carried a `.gitleaks.toml` and a secret-scan
 * workflow - so the *anti-secret* protection was in place, and the protection
 * that was actually needed was **visibility**. A gitleaks config stops a secret
 * being pushed; it does not stop the code being read by anyone the forge
 * publishes to.
 *
 * So this reads every repository the forge exposes and fails when one of them
 * is public. It is a host-side check - it needs the forge's token - so it runs
 * from the audit script beside the other host-side checks, not as a control.
 *
 * Usage: bun scripts/check-repo-visibility.mjs [--forge <url>]
 * Exit 0 = every repository is private, 1 = one is public, 2 = the forge could
 * not be read.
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
 * The WSL path of a Windows path: `C:\Users\Artale` -> `/mnt/c/Users/Artale`.
 *
 * The forge credential is a Windows-side file, and this runs under WSL, where
 * the Windows home is not `$HOME` and `path.join` does not translate it.
 */
export function wslPath(windowsPath) {
	const m = /^([A-Za-z]):[\\/](.*)$/.exec(windowsPath);
	if (!m) return windowsPath;
	return `/mnt/${m[1].toLowerCase()}/${m[2].split(/[\\/]/).join("/")}`;
}

/**
 * Where the credential file may live.
 *
 * `GIT_CREDENTIALS_8GI` overrides everything; then the WSL home; then the
 * Windows home, translated.
 */
export function credentialPaths(home = homedir(), env = process.env) {
	const paths = [];
	if (env.GIT_CREDENTIALS_8GI) paths.push(env.GIT_CREDENTIALS_8GI);
	paths.push(join(home, CREDENTIAL_FILE));
	if (env.USERPROFILE) paths.push(join(wslPath(env.USERPROFILE), CREDENTIAL_FILE));
	// Under WSL there is no USERPROFILE - it is a Windows-only variable - so
	// the Windows home is reached by the mirrored user name.
	const user = home.split("/").filter(Boolean).pop();
	if (user) paths.push(join("/mnt/c/Users", user, CREDENTIAL_FILE));
	return paths;
}

/** The token for a forge, read from the user's own credential file. */
export function readToken(home = homedir(), env = process.env) {
	for (const path of credentialPaths(home, env)) {
		if (!existsSync(path)) continue;
		try {
			for (const line of readFileSync(path, "utf8").split("\n")) {
				// The file holds `http://user:token@host` - with a scheme,
				// unlike .git-credentials. The scheme and the user are both
				// optional, and the token is the part between the last colon
				// and the at.
				const m = /^(?:[a-z]+:\/\/)?[^:@]*:([^@]+)@/.exec(line.trim());
				if (m) return m[1];
			}
		} catch {
			continue;
		}
	}
	return "";
}

/** Every repository the forge exposes. */
export async function listRepos(forge = DEFAULT_FORGE, token = "") {
	const headers = token ? { Authorization: `token ${token}` } : {};
	const response = await fetch(`${forge}/api/v1/repos/search?limit=60`, { headers });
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

/** The check. */
export async function checkVisibility(forge = DEFAULT_FORGE, token = readToken()) {
	const repos = await listRepos(forge, token);
	if (repos === null) {
		return { error: `the forge at ${forge} could not be read`, public: [], total: 0 };
	}
	const open = publicRepos(repos);
	return { error: null, public: open, total: repos.length };
}

async function main() {
	const forgeIndex = process.argv.indexOf("--forge");
	const forge = forgeIndex >= 0 ? process.argv[forgeIndex + 1] : DEFAULT_FORGE;
	const result = await checkVisibility(forge);
	if (result.error) {
		console.error(`[repo-visibility] ${result.error}`);
		return EXIT_UNREADABLE;
	}
	for (const repo of result.public) {
		console.error(
			`[repo-visibility] ${repo.full_name} is PUBLIC${repo.mirror ? " (a mirror)" : ""} - ` +
				`unreleased code that anyone can read is not protected by a secret scanner`,
		);
	}
	if (result.public.length) {
		console.error(
			`[repo-visibility] ${result.public.length} of ${result.total} repositories are public. ` +
				`Make them private: PATCH /api/v1/repos/<owner>/<repo> {"private": true}`,
		);
		return EXIT_PUBLIC;
	}
	console.log(`[repo-visibility] ${result.total} repositories, every one private`);
	return EXIT_OK;
}

if (process.argv[1] && process.argv[1].endsWith("check-repo-visibility.mjs")) {
	process.exit(await main());
}
