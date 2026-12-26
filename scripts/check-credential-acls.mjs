#!/usr/bin/env bun
/**
 * The credential files on this machine must be readable by their owner and
 * by nobody else.
 *
 * `docs/security/windows-secrets-file.md` records the accepted risk for the
 * browser secrets file: "the ACL itself is not read. A user who loosens the
 * ACL on their own home folder, or adds an explicit grant to the file, is not
 * caught."
 *
 * This is that gap, for the files that hold the forge token and the
 * cloudflared tunnel secrets.
 *
 * The trap is that a read-only attribute is not protection. Mode 444 blocks
 * *writing*; it says nothing about *reading*, and a credential file that
 * every local account can read is a credential file that every local process
 * can take. The protection on Windows is an ACL, and the only way to know the
 * ACL is right is to read it.
 *
 * On Linux and macOS the equivalent check is a mode bit, and `stat` is the
 * whole story. On Windows the mode bits do not exist - `stat` reports 0o666
 * for every file - so `icacls` is the only thing that can answer.
 *
 * Usage: bun scripts/check-credential-acls.mjs
 * Exit 0 = every credential file is owner-only, 1 = one is not, 2 = the
 * check could not run (not Windows, or icacls missing), 3 = a file is missing.
 */
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import { join } from "node:path";

export const EXIT_OK = 0;
export const EXIT_LOOSE = 1;
export const EXIT_CANNOT_RUN = 2;
export const EXIT_MISSING = 3;

/**
 * The credential files this check governs, and why each one matters.
 *
 * `.git-credentials.8gi` holds the forge token. The cloudflared tunnel
 * secrets are the other half of a tunnel: with them, a process can claim
 * the tunnel and serve traffic as this machine.
 */
export const CREDENTIAL_FILES = [
	{ path: ".git-credentials.8gi", what: "the 8GI forge token" },
	{ path: ".cloudflared", what: "the cloudflared tunnel secrets", directory: true },
];

/**
 * Parse an `icacls` listing into the identities that have an entry.
 *
 * The output is one line per ACE. The first line carries the path and the
 * first identity together:
 *
 *   C:\Users\user\.git-credentials.8gi DESKTOP-EXAMPLE\user:(F)
 *
 * and every later line is an identity with its rights, indented. The rights
 * are the LAST parenthesised group; anything before it is a flag, and an
 * inherited entry reads `(I)(RX,W)` - flags first, then the rights.
 */
export function parseAcl(output) {
	const entries = [];
	for (const line of output.split(/\r?\n/)) {
		const trimmed = line.trim();
		if (!trimmed) continue;
		if (/^Successfully processed/i.test(trimmed)) continue;
		let rest = trimmed;
		if (/^[A-Za-z]:/.test(rest)) {
			const withPath = /^[A-Za-z]:\\\S*\s+(.*)$/.exec(rest);
			if (withPath) rest = withPath[1];
			else continue;
		}
		// The identity can contain a space - "NT AUTHORITY\SYSTEM" is one -
		// so it is everything up to the rights, not a single token.
		const m = /^(.+?)\s*:\s*((?:\([^)]*\)\s*)+)$/.exec(rest);
		if (!m) continue;
		const groups = [...m[2].matchAll(/\(([^)]*)\)/g)].map((g) => g[1]);
		const rights = groups.length ? groups[groups.length - 1] : "";
		const flags = groups.slice(0, -1);
		entries.push({
			identity: m[1].trim(),
			rights: rights.trim(),
			inherited: flags.some((f) => /(^|,)I(,|$)/.test(f)),
		});
	}
	return entries;
}

/**
 * The identity of the user this process runs as, in the form `icacls`
 * writes it: `MACHINE\user`.
 */
export function currentOwner(env = process.env) {
	const name = env.USERNAME ?? env.USER ?? userInfo().username;
	const domain = env.USERDOMAIN ?? "";
	return domain ? `${domain}\\${name}` : name;
}

/** The last component of an identity: `MACHINE\user` -> `user`. */
function shortName(identity) {
	const parts = identity.split("\\");
	return (parts[parts.length - 1] ?? identity).toLowerCase();
}

/**
 * Identities that may read a credential file whatever its ACL says.
 *
 * SYSTEM and Administrators are the administrators of the machine; a
 * credential file they cannot read is a credential file the machine's own
 * owner cannot rotate. Everyone else - the local Users group, Everyone, a
 * service account - is a risk.
 */
export const PRIVILEGED = [/^NT AUTHORITY\\SYSTEM$/i, /BUILTIN\\Administrators$/i, /^BUILTIN\\BUILTIN$/i];

/**
 * Is this ACL owner-only, as far as anybody who is not an administrator is
 * concerned?
 *
 * Owner-only means: no identity other than the owner, SYSTEM and
 * Administrators has an entry that grants reading. An inherited entry from a
 * parent that grants other people access is not owner-only, and neither is an
 * explicit grant to Everyone, to Users, or to any other identity.
 */
export function isOwnerOnly(entries, owner) {
	if (!entries.length) return false;
	const privileged = (identity) => PRIVILEGED.some((p) => p.test(identity));
	const mine = owner ? shortName(owner) : null;
	const outsiders = entries.filter((e) => {
		if (!/[RFM]/.test(e.rights.toUpperCase())) return false;
		if (mine && shortName(e.identity) === mine) return false;
		return !privileged(e.identity);
	});
	if (outsiders.length) return false;
	// The owner's own entry must be able to write: a read-only entry would
	// stop the file being rotated.
	if (mine) {
		const own = entries.find((e) => shortName(e.identity) === mine);
		if (!own) return false;
		const rights = own.rights.toUpperCase();
		if (!(rights.includes("F") || rights.includes("W") || rights.includes("M"))) return false;
	}
	return true;
}

/** The identities an ACL grants access to, for the report. */
export function readableBy(entries) {
	return entries.filter((e) => /[RFM]/.test(e.rights.toUpperCase())).map((e) => e.identity);
}

/** Run `icacls` and hand back the parsed entries. */
export function readAcl(path) {
	const result = spawnSync("icacls", [path], { encoding: "utf8" });
	if (result.error || result.status !== 0) return null;
	return parseAcl(result.stdout ?? "");
}

/** The files to check, given a home directory. */
export function credentialPaths(home = homedir()) {
	const out = [];
	for (const entry of CREDENTIAL_FILES) {
		const base = join(home, entry.path);
		if (entry.directory) {
			if (!existsSync(base)) continue;
			// The private key, the tunnel secret, and every tunnel
			// definition: a cloudflared tunnel JSON carries the AccountTag
			// and the secret itself. The CERTIFICATE is public - it is what
			// the other side pins - so it is not here.
			for (const name of ["TunnelSecret", "key.pem"]) {
				const candidate = join(base, name);
				if (existsSync(candidate)) out.push({ ...entry, path: candidate });
			}
			for (const name of readdirSync(base)) {
				if (!name.endsWith(".json")) continue;
				out.push({ ...entry, path: join(base, name) });
			}
			continue;
		}
		out.push({ ...entry, path: base });
	}
	return out;
}

/** Check every credential file. */
export function checkCredentials(home = homedir(), owner = currentOwner()) {
	const findings = [];
	const checked = [];
	for (const entry of credentialPaths(home)) {
		if (!existsSync(entry.path)) {
			findings.push(`${entry.path}: does not exist`);
			continue;
		}
		const acl = readAcl(entry.path);
		if (acl === null) {
			findings.push(`${entry.path}: the ACL could not be read`);
			continue;
		}
		checked.push({ path: entry.path, what: entry.what, acl });
		if (!isOwnerOnly(acl, owner)) {
			const others = readableBy(acl).filter(
				(i) => shortName(i) !== shortName(owner) && !PRIVILEGED.some((p) => p.test(i)),
			);
			findings.push(
				`${entry.path} (${entry.what}) is readable by ${others.length ? others.join(", ") : "an identity that is not the owner"} - ` +
					`a read-only attribute blocks writing, not reading`,
			);
		}
	}
	return { findings, checked };
}

function main() {
	if (process.platform !== "win32") {
		console.error("[credential-acls] this check is about NTFS ACLs; on this platform it does not apply");
		return EXIT_CANNOT_RUN;
	}
	const result = checkCredentials();
	for (const finding of result.findings) console.error(`[credential-acls] ${finding}`);
	if (result.findings.length) {
		console.error(
			"[credential-acls] a credential file is readable by more than its owner. The fix is the ACL, not the attribute:",
		);
		console.error('  icacls "<file>" /inheritance:r');
		console.error('  icacls "<file>" /grant:r "<owner>:(F)"');
		return EXIT_LOOSE;
	}
	console.log(`[credential-acls] ${result.checked.length} credential file(s), each readable by its owner alone`);
	return EXIT_OK;
}

if (process.argv[1] && process.argv[1].endsWith("check-credential-acls.mjs")) {
	process.exit(main());
}
