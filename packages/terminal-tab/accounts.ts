/**
 * @8gent/terminal-tab - accounts.ts
 *
 * Signed-in vendor accounts for terminal sessions. One person can hold several
 * subscriptions to the same CLI (three Claude accounts, a Codex account). Each
 * CLI keeps its sign-in in a config folder chosen by one environment variable,
 * so a session runs under an account when that variable points at the
 * account's folder. Nothing here reads, copies or prints a credential: the
 * file only names folders, and the person signs in inside each folder once.
 *
 * File: ~/.8gent/accounts.json (tool writes refused by permissions/path-guard.ts)
 *   { "accounts": [ { "name": "claude-aoi", "cli": "claude", "configDir": "~/.claude-aoi" } ] }
 *
 * Every account here is a rented service. Starting a session under one always
 * asks a person (packages/eight/term-tools.ts), and a local 8gent session (no
 * account) stays the first option.
 */

import { lstatSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join, relative, resolve, sep } from "node:path";

/** The variable each supported CLI reads for its config folder. Nothing else is ever set. */
export const ACCOUNT_ENV = {
	claude: "CLAUDE_CONFIG_DIR",
	codex: "CODEX_HOME",
} as const;

export type AccountCli = keyof typeof ACCOUNT_ENV;

export interface CliAccount {
	name: string;
	cli: AccountCli;
	/** Real path (no symlinks) of an existing folder inside home, outside ~/.8gent. */
	configDir: string;
}

export interface AccountsLoad {
	accounts: CliAccount[];
	/** One line per entry or file problem, and why. */
	errors: string[];
}

export function accountsFile(home: string = homedir()): string {
	return join(home, ".8gent", "accounts.json");
}

const NAME = /^[a-z0-9][a-z0-9-]{0,31}$/;

function isCli(v: unknown): v is AccountCli {
	return typeof v === "string" && Object.prototype.hasOwnProperty.call(ACCOUNT_ENV, v);
}

function realOrNull(p: string): string | null {
	try {
		// .native asks the file system, so on macOS it returns the case on disk, not the case typed.
		return realpathSync.native(p);
	} catch {
		return null;
	}
}

/**
 * The folder's real path, or null. Accepted only when: written as ~/... or an
 * absolute path with no . or .. parts; it exists and is a folder; no part of
 * it below home is a symlink; it is inside home and not home itself; and it is
 * not ~/.8gent or anything under it.
 */
export function checkConfigDir(
	raw: string,
	home: string,
	platform: NodeJS.Platform = process.platform,
): string | null {
	if (raw.split("/").some((part) => part === "." || part === "..")) return null;
	const abs = raw.startsWith("~/") ? join(home, raw.slice(2)) : raw;
	if (!abs.startsWith("/")) return null;
	const realHome = realOrNull(home);
	if (!realHome) return null;
	// The path as written, relative to home (as given or as its real path).
	let rel: string | null = null;
	for (const root of [resolve(home), realHome]) {
		if (resolve(abs).startsWith(root + sep)) {
			rel = relative(root, resolve(abs));
			break;
		}
	}
	if (!rel) return null;
	const real = realOrNull(abs);
	if (!real) return null;
	// A symlink anywhere below home changes the real path: refuse it.
	if (real !== join(realHome, rel)) return null;
	try {
		if (!statSync(real).isDirectory()) return null;
	} catch {
		return null;
	}
	// macOS and Windows file systems ignore case by default: ~/.8GENT is ~/.8gent there.
	const fold = (s: string) => (platform === "darwin" || platform === "win32" ? s.toLowerCase() : s);
	const eight = fold(join(realHome, ".8gent"));
	if (fold(real) === eight || fold(real).startsWith(eight + sep)) return null;
	return real;
}

/** Parse the accounts file text. Bad entries are skipped with a reason; a bad file gives no accounts. */
export function parseAccounts(raw: string, home: string = homedir()): AccountsLoad {
	let data: unknown;
	try {
		data = JSON.parse(raw);
	} catch {
		return { accounts: [], errors: ["accounts file is not valid JSON"] };
	}
	const list = (data as { accounts?: unknown })?.accounts;
	if (!Array.isArray(list))
		return { accounts: [], errors: ['accounts file has no "accounts" list'] };

	const accounts: CliAccount[] = [];
	const errors: string[] = [];
	const names = new Set<string>();
	const dirs = new Set<string>();
	list.forEach((entry, i) => {
		const e = (entry ?? {}) as Record<string, unknown>;
		const name = typeof e.name === "string" ? e.name : "";
		if (!NAME.test(name))
			return errors.push(`entry ${i}: name must be lower-case letters, digits and -`);
		if (names.has(name)) return errors.push(`entry ${i}: name "${name}" is used twice`);
		if (!isCli(e.cli)) {
			return errors.push(`entry ${i}: cli must be one of ${Object.keys(ACCOUNT_ENV).join(", ")}`);
		}
		const dir = typeof e.configDir === "string" ? checkConfigDir(e.configDir, home) : null;
		if (!dir) {
			return errors.push(
				`entry ${i}: configDir must be an existing folder inside home, outside ~/.8gent, with no symlink`,
			);
		}
		if (dirs.has(dir)) return errors.push(`entry ${i}: folder is already used by another account`);
		names.add(name);
		dirs.add(dir);
		accounts.push({ name, cli: e.cli, configDir: dir });
	});
	return { accounts, errors };
}

/**
 * Read the accounts file. A missing file means no accounts, not an error. A
 * file that is a symlink, is not owned by this user, or can be written by the
 * group or others gives no accounts: someone else could otherwise choose which
 * folder a session signs in with.
 */
export function loadAccounts(path?: string, home: string = homedir()): AccountsLoad {
	const file = path ?? accountsFile(home);
	let st: ReturnType<typeof lstatSync>;
	try {
		st = lstatSync(file);
	} catch {
		return { accounts: [], errors: [] };
	}
	if (st.isSymbolicLink()) return { accounts: [], errors: ["accounts file is a symlink"] };
	if (!st.isFile()) return { accounts: [], errors: ["accounts file is not a regular file"] };
	const uid = typeof process.getuid === "function" ? process.getuid() : null;
	if (uid !== null && st.uid !== uid)
		return { accounts: [], errors: ["accounts file is not owned by you"] };
	if (st.mode & 0o022) {
		return {
			accounts: [],
			errors: ["accounts file can be written by others (run: chmod 600 on it)"],
		};
	}
	let raw: string;
	try {
		raw = readFileSync(file, "utf8");
	} catch {
		return { accounts: [], errors: ["accounts file could not be read"] };
	}
	return parseAccounts(raw, home);
}

/** Real paths of every configured account folder, for the path guard. Never throws. */
export function accountFolders(home: string = homedir()): string[] {
	try {
		return loadAccounts(undefined, home).accounts.map((a) => a.configDir);
	} catch {
		return [];
	}
}

/** The one variable a session under this account gets. */
export function accountEnv(account: CliAccount): Record<string, string> {
	return { [ACCOUNT_ENV[account.cli]]: account.configDir };
}

/**
 * Which account a spawn runs under. No name: none. A name must match a loaded
 * account, the command must be exactly that account's CLI, and no arguments
 * are allowed: the session is driven by typing into it, so it needs none, and
 * a list of unsafe flags (skip permissions, bypass sandbox, other settings
 * files) would always trail what each vendor adds next.
 */
export function resolveSpawnAccount(
	command: string,
	name: unknown,
	cmdArgs: string[],
	load: AccountsLoad,
): { account: CliAccount | null } | { refusal: string } {
	if (name === undefined || name === null || name === "") return { account: null };
	const known = load.accounts.map((a) => a.name).join(", ") || "none";
	const problems = load.errors.length
		? ` Problems in ~/.8gent/accounts.json: ${load.errors.join("; ")}.`
		: "";
	const account = load.accounts.find((a) => a.name === name);
	if (!account) {
		return {
			refusal: `no account named "${String(name)}". Accounts: ${known}.${problems} Nothing was started.`,
		};
	}
	if (command !== account.cli) {
		return {
			refusal: `account "${account.name}" is for ${account.cli}, so the command must be exactly "${account.cli}", not "${command}". Nothing was started.`,
		};
	}
	if (cmdArgs.length > 0) {
		return {
			refusal: `a session under account "${account.name}" takes no arguments; type into it with term_send instead. Nothing was started.`,
		};
	}
	return { account };
}
