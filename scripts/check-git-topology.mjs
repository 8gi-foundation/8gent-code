#!/usr/bin/env node
/**
 * The forge topology, declared, and the clone bound to it.
 *
 * Exit codes - one meaning each, and the contract between this checker and its
 * test suite. Do not renumber without changing both files.
 *
 *   0  pass             the clone's remotes agree with the declaration
 *   2  violation        the clone can push somewhere the declaration does not name
 *   3  declaration-invalid   the declaration is missing, unparseable, or still
 *                             the repository's example
 *   4  nothing-declared the declaration lists no repositories at all
 *   5  no-clone         there is no git repository here to check
 *
 * Why this exists
 * ---------------
 * The same repository name lives on more than one forge, and one clone holds a
 * remote for each of them. Measured on 2026-11-27: the seat's lineage was
 * reachable at six different heads - `example-owner/8gent-code-ship` on the estate at
 * 2ce16240, the same name on this box's development instance at d8f40712,
 * `example-owner/8gent-code` on the estate at d2d9897d, the same name on the
 * development instance at 1cc566fb, and the GitHub mirror at 3d179b12 - and
 * the clone carried nine remotes, every one of them push-enabled, two of them
 * carrying a credential in the URL.
 *
 * Nothing bound a push to a declared canonical host. A push to the wrong
 * remote was accepted, and the wrong remote was the mirror of a public
 * repository. The lineage was one keystroke away from being written into a
 * third history.
 *
 * WHAT IS CHECKED, AND HOW
 * ------------------------
 *   - Every remote in this clone has an effective push URL - the explicit
 *     pushurl if there is one, otherwise the fetch URL, which is git's own
 *     rule. It must be either the declared canonical push target or the
 *     sentinel DISABLED. The sentinel is a URL git cannot use, so a push to
 *     that remote fails loudly instead of writing to a host nobody declared.
 *   - The canonical target has a remote, and that remote is push-enabled. A
 *     clone that cannot ship is not a compliant clone.
 *   - No remote URL, fetch or push, carries a credential. The credential
 *     belongs in the credential store, where it can be rotated for one host;
 *     in a remote URL it is copied into every clone of the repository and
 *     printed by `git remote -v`.
 *   - Exactly one declared repository is canonical, and it is the declared
 *     canonical push target.
 *
 * READ-ONLY BY CONSTRUCTION
 * -------------------------
 * Every git invocation here is `rev-parse`, `config --get-regexp` or
 * `config --get`. There is no checkout, no branch, no commit, no worktree, no
 * index write and no remote write, so running this cannot modify the
 * repository or the remotes it inspects. It reports; it does not fix.
 *
 * Usage
 * -----
 *   node scripts/check-git-topology.mjs [--json]
 */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export const EXIT_OK = 0;
export const EXIT_VIOLATION = 2;
export const EXIT_DECLARATION_INVALID = 3;
export const EXIT_NOTHING_DECLARED = 4;
export const EXIT_NO_CLONE = 5;

/** The sentinel a fetch-only remote's push URL carries. */
export const DISABLED = "DISABLED";

const DECLARATION = "config/git-topology.json";

/**
 * The machine's own declaration. The one in the repository is marked as an
 * example, so the real hosts and accounts stay out of it; the check never
 * passes on the example.
 */
function ownDeclaration(env) {
	return (
		env.GIT_TOPOLOGY_FILE ||
		join(env.EIGHT_DATA_DIR || join(env.HOME || homedir(), ".8gent"), "git-topology.json")
	);
}

/**
 * The push URL git would use for a remote: the explicit pushurl when there is
 * one, otherwise the fetch URL. This is git's own rule, so the check and git
 * agree about where a push would land.
 */
export function effectivePushUrl(remote) {
	const push = (remote.pushUrl || "").trim();
	return push !== "" ? push : (remote.url || "").trim();
}

/**
 * Parse `git config --get-regexp '^remote\..*\.(url|pushurl)$'` output into
 * the remotes it names. A remote name may contain dots, so the key is split
 * at its LAST `.url` or `.pushurl`.
 */
export function remotesFrom(configText) {
	const byName = new Map();
	for (const line of String(configText || "").split("\n")) {
		const match = /^(remote\..+)\.(url|pushurl)\s+(.*)$/.exec(line.trim());
		if (!match) continue;
		const [, prefix, kind, value] = match;
		const name = prefix.slice("remote.".length);
		if (!byName.has(name)) byName.set(name, { name, url: "", pushUrl: "" });
		const remote = byName.get(name);
		if (kind === "url") remote.url = value.trim();
		else remote.pushUrl = value.trim();
	}
	return [...byName.values()].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

/** A URL that carries a credential: scheme, user, password, host. */
export function hasEmbeddedCredential(url) {
	return /^[a-z]+:\/\/[^/@]*:[^/@]*@/i.test(String(url || ""));
}

/**
 * A URL with its credential replaced, so a finding can name the remote
 * without printing the token into an evidence file.
 */
export function maskUrl(url) {
	return String(url || "").replace(/^([a-z]+:\/\/)[^/@]*:[^/@]*@/i, "$1<credential>@");
}

/** The reasons this clone's remotes disagree with the declaration. */
export function violationsFor({ remotes, declaration }) {
	const out = [];
	const canonicalUrl = (declaration?.canonicalPushUrl || "").trim();
	if (canonicalUrl === "") {
		out.push("the declaration names no canonical push target");
		return out;
	}
	const declared = Array.isArray(declaration?.repos) ? declaration.repos : [];
	const canonicalRepos = declared.filter((repo) => repo?.canonical === true);
	if (canonicalRepos.length !== 1) {
		out.push(
			`the declaration marks ${canonicalRepos.length} repositories canonical; it must mark exactly one`,
		);
	} else if ((canonicalRepos[0].url || "").trim() !== canonicalUrl) {
		out.push(
			`the canonical repository is ${canonicalRepos[0].url}, but the canonical push target is ${canonicalUrl}`,
		);
	}

	let canonicalRemote = null;
	for (const remote of remotes) {
		const push = effectivePushUrl(remote);
		if (hasEmbeddedCredential(remote.url)) {
			out.push(
				`${remote.name}: its URL carries a credential. A credential in a remote URL is copied into every clone and printed by git remote -v; it belongs in the credential store.`,
			);
		}
		if (hasEmbeddedCredential(remote.pushUrl)) {
			out.push(`${remote.name}: its push URL carries a credential`);
		}
		if (push === DISABLED) continue;
		if (push === canonicalUrl) {
			canonicalRemote = remote;
			continue;
		}
		const known = declared.some((repo) => (repo?.url || "").trim() === push);
		out.push(
			`${remote.name}: a push would go to ${maskUrl(push)}, which the declaration does not name as the canonical push target${known ? " (it is a declared repository, and not the canonical one)" : ""}`,
		);
	}
	if (!canonicalRemote) {
		out.push(
			`no remote pushes to the canonical target ${canonicalUrl}. A clone that cannot ship is not a compliant clone.`,
		);
	}
	return out;
}

function git(args, cwd) {
	return execFileSync("git", args, { cwd, encoding: "utf8" });
}

function readDeclaration(root, env) {
	const own = ownDeclaration(env);
	// A file somebody named and that is not there is an error, not a reason to use another one.
	const path = env.GIT_TOPOLOGY_FILE || existsSync(own) ? own : join(root, DECLARATION);
	if (!existsSync(path)) {
		return { error: `the declaration is missing: ${path}` };
	}
	try {
		const declaration = JSON.parse(readFileSync(path, "utf8"));
		if (declaration?.example === true) {
			return {
				error: `NOT CHECKED: ${path} is an example. Put this machine's own declaration in ${own}, without the "example" line`,
			};
		}
		return { declaration };
	} catch (error) {
		return { error: `the declaration is not valid JSON: ${error.message}` };
	}
}

export function main(argv = process.argv.slice(2), cwd = process.cwd(), env = process.env) {
	const asJson = argv.includes("--json");
	let root;
	try {
		root = git(["rev-parse", "--show-toplevel"], cwd).trim();
	} catch {
		process.stdout.write("[git-topology] there is no git repository here\n");
		return EXIT_NO_CLONE;
	}

	const { declaration, error } = readDeclaration(root, env);
	if (error) {
		process.stdout.write(`[git-topology] ${error}\n`);
		return EXIT_DECLARATION_INVALID;
	}
	if (!Array.isArray(declaration.repos) || declaration.repos.length === 0) {
		process.stdout.write("[git-topology] the declaration lists no repositories\n");
		return EXIT_NOTHING_DECLARED;
	}

	let configText = "";
	try {
		configText = git(["config", "--get-regexp", "^remote\\..*\\.(url|pushurl)$"], root);
	} catch {
		configText = "";
	}
	const remotes = remotesFrom(configText);
	const violations = violationsFor({ remotes, declaration });

	if (violations.length === 0) {
		process.stdout.write(
			`[git-topology] ${remotes.length} remote(s), one push target: ${declaration.canonicalPushUrl}\n`,
		);
		return EXIT_OK;
	}
	if (asJson) {
		process.stdout.write(`${JSON.stringify({ remotes, violations }, null, 2)}\n`);
		return EXIT_VIOLATION;
	}
	for (const violation of violations) {
		process.stdout.write(`[git-topology] ${violation}\n`);
	}
	return EXIT_VIOLATION;
}

if (process.argv[1]?.endsWith("check-git-topology.mjs")) {
	process.exit(await main());
}
