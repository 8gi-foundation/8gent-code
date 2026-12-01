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
 * File: ~/.8gent/accounts.json
 *   { "accounts": [ { "name": "claude-aoi", "cli": "claude", "configDir": "~/.claude-aoi" } ] }
 *
 * Every account here is a rented service. The tool text says so, and a local
 * 8gent session (no account) stays the first option.
 */

import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

/** The variable each supported CLI reads for its config folder. Nothing else is ever set. */
export const ACCOUNT_ENV = {
	claude: "CLAUDE_CONFIG_DIR",
	codex: "CODEX_HOME",
} as const;

export type AccountCli = keyof typeof ACCOUNT_ENV;

export interface CliAccount {
	name: string;
	cli: AccountCli;
	/** Absolute, normalised, inside the home folder. */
	configDir: string;
}

export interface AccountsLoad {
	accounts: CliAccount[];
	/** One line per entry that was skipped, and why. */
	errors: string[];
}

export const ACCOUNTS_FILE = join(homedir(), ".8gent", "accounts.json");

const NAME = /^[a-z0-9][a-z0-9-]{0,31}$/;

function isCli(v: unknown): v is AccountCli {
	return typeof v === "string" && Object.prototype.hasOwnProperty.call(ACCOUNT_ENV, v);
}

/** Expand a leading ~/, then accept only an absolute path inside `home` (not `home` itself), written without . or .. parts. */
export function checkConfigDir(raw: string, home: string): string | null {
	if (raw.split("/").some((part) => part === "." || part === "..")) return null;
	const p = raw.startsWith("~/") ? join(home, raw.slice(2)) : raw;
	if (!p.startsWith("/")) return null;
	const abs = resolve(p);
	const root = resolve(home);
	if (abs === root || !abs.startsWith(`${root}/`)) return null;
	return abs;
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
	const seen = new Set<string>();
	list.forEach((entry, i) => {
		const e = (entry ?? {}) as Record<string, unknown>;
		const name = typeof e.name === "string" ? e.name : "";
		if (!NAME.test(name))
			return errors.push(`entry ${i}: name must be lower-case letters, digits and -`);
		if (seen.has(name)) return errors.push(`entry ${i}: name "${name}" is used twice`);
		if (!isCli(e.cli)) {
			return errors.push(`entry ${i}: cli must be one of ${Object.keys(ACCOUNT_ENV).join(", ")}`);
		}
		const dir = typeof e.configDir === "string" ? checkConfigDir(e.configDir, home) : null;
		if (!dir) return errors.push(`entry ${i}: configDir must be a folder inside the home folder`);
		seen.add(name);
		accounts.push({ name, cli: e.cli, configDir: dir });
	});
	return { accounts, errors };
}

/** Read the accounts file. A missing file means no accounts, not an error. */
export function loadAccounts(path: string = ACCOUNTS_FILE, home: string = homedir()): AccountsLoad {
	let raw: string;
	try {
		raw = readFileSync(path, "utf8");
	} catch {
		return { accounts: [], errors: [] };
	}
	return parseAccounts(raw, home);
}

/** The one variable a session under this account gets. */
export function accountEnv(account: CliAccount): Record<string, string> {
	return { [ACCOUNT_ENV[account.cli]]: account.configDir };
}

/**
 * Which account a spawn runs under. No name: none. A name must match a loaded
 * account, and the command must be exactly that account's CLI, so one
 * vendor's folder never reaches another program.
 */
export function resolveSpawnAccount(
	command: string,
	name: unknown,
	accounts: CliAccount[],
): { account: CliAccount | null } | { refusal: string } {
	if (name === undefined || name === null || name === "") return { account: null };
	const known =
		accounts.map((a) => a.name).join(", ") || "none (add them to ~/.8gent/accounts.json)";
	const account = accounts.find((a) => a.name === name);
	if (!account)
		return {
			refusal: `no account named "${String(name)}". Accounts: ${known}. Nothing was started.`,
		};
	if (command !== account.cli) {
		return {
			refusal: `account "${account.name}" is for ${account.cli}, so the command must be exactly "${account.cli}", not "${command}". Nothing was started.`,
		};
	}
	return { account };
}
