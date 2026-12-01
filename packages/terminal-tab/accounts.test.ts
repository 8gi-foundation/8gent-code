import { afterAll, describe, expect, it } from "bun:test";
import {
	chmodSync,
	mkdirSync,
	mkdtempSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	commandWritesStartupCode,
	isStartupCodePath,
	validatePath,
} from "../permissions/path-guard";
import {
	type AccountsLoad,
	accountEnv,
	accountFolders,
	checkConfigDir,
	loadAccounts,
	parseAccounts,
	resolveSpawnAccount,
} from "./accounts.js";
import {
	buildTmuxNewSessionArgs,
	newTmuxRun,
	sessionEnvWith,
	tmuxProcessEnv,
} from "./tmux-session.js";

/** A real scratch home: folders must exist and are checked with realpath. */
const HOME = realpathSync(mkdtempSync(join(tmpdir(), "acct-home-")));
for (const d of [
	".claude-aoi",
	".claude-easyrfp",
	".codex",
	".8gent",
	".8gent/inner",
	"real-target",
]) {
	mkdirSync(join(HOME, d), { recursive: true });
}
symlinkSync(join(HOME, "real-target"), join(HOME, ".claude-link"));
const OUTSIDE = realpathSync(mkdtempSync(join(tmpdir(), "acct-out-")));
afterAll(() => {
	rmSync(HOME, { recursive: true, force: true });
	rmSync(OUTSIDE, { recursive: true, force: true });
});

function writeAccounts(body: unknown, mode = 0o600): string {
	const f = join(HOME, ".8gent", "accounts.json");
	rmSync(f, { force: true });
	writeFileSync(f, JSON.stringify(body));
	chmodSync(f, mode);
	return f;
}

describe("checkConfigDir", () => {
	it("accepts an existing folder inside home and returns its real path", () => {
		expect(checkConfigDir("~/.claude-aoi", HOME)).toBe(join(HOME, ".claude-aoi"));
		expect(checkConfigDir(join(HOME, ".codex"), HOME)).toBe(join(HOME, ".codex"));
	});
	it("refuses a folder reached through a symlink", () => {
		expect(checkConfigDir("~/.claude-link", HOME)).toBeNull();
	});
	it("refuses a folder that does not exist", () => {
		expect(checkConfigDir("~/.claude-missing", HOME)).toBeNull();
	});
	it("refuses ~/.8gent and anything under it", () => {
		expect(checkConfigDir("~/.8gent", HOME)).toBeNull();
		expect(checkConfigDir("~/.8gent/inner", HOME)).toBeNull();
	});
	it("on a case-folding platform, refuses ~/.8gent spelled in another case", () => {
		// A real folder spelled .8GENT, judged as macOS and Windows judge it.
		mkdirSync(join(HOME, ".8GENT", "keys"), { recursive: true });
		expect(checkConfigDir("~/.8GENT/keys", HOME, "darwin")).toBeNull();
		expect(checkConfigDir("~/.8GENT", HOME, "win32")).toBeNull();
		// On Linux it is a different folder, so it is accepted there.
		if (process.platform === "linux") {
			expect(checkConfigDir("~/.8GENT/keys", HOME, "linux")).toBe(join(HOME, ".8GENT", "keys"));
		}
	});
	it("refuses home itself, outside home, relative paths and dot parts", () => {
		for (const bad of [
			"~/",
			HOME,
			OUTSIDE,
			"relative/dir",
			"~/../x",
			"~/./.codex",
			`${HOME}X/.c`,
		]) {
			expect(checkConfigDir(bad, HOME)).toBeNull();
		}
	});
});

describe("parseAccounts", () => {
	it("loads good entries and skips bad ones with a reason", () => {
		const { accounts, errors } = parseAccounts(
			JSON.stringify({
				accounts: [
					{ name: "claude-aoi", cli: "claude", configDir: "~/.claude-aoi" },
					{ name: "codex-main", cli: "codex", configDir: "~/.codex" },
					{ name: "claude-aoi", cli: "claude", configDir: "~/.claude-easyrfp" },
					{ name: "Bad Name", cli: "claude", configDir: "~/.claude-easyrfp" },
					{ name: "shell", cli: "sh", configDir: "~/.claude-easyrfp" },
					{ name: "escape", cli: "claude", configDir: OUTSIDE },
					{ name: "linked", cli: "claude", configDir: "~/.claude-link" },
				],
			}),
			HOME,
		);
		expect(accounts.map((a) => a.name)).toEqual(["claude-aoi", "codex-main"]);
		expect(errors).toHaveLength(5);
	});
	it("refuses a folder already used by another account", () => {
		const { accounts, errors } = parseAccounts(
			JSON.stringify({
				accounts: [
					{ name: "one", cli: "claude", configDir: "~/.claude-aoi" },
					{ name: "two", cli: "claude", configDir: join(HOME, ".claude-aoi") },
				],
			}),
			HOME,
		);
		expect(accounts.map((a) => a.name)).toEqual(["one"]);
		expect(errors[0]).toContain("already used");
	});
	it("gives no accounts for a broken file", () => {
		expect(parseAccounts("{nope", HOME).accounts).toEqual([]);
		expect(parseAccounts("{}", HOME).accounts).toEqual([]);
	});
});

describe("loadAccounts", () => {
	const good = { accounts: [{ name: "a", cli: "claude", configDir: "~/.claude-aoi" }] };
	it("treats a missing file as no accounts and no error", () => {
		expect(loadAccounts(join(OUTSIDE, "none.json"), HOME)).toEqual({ accounts: [], errors: [] });
	});
	it("reads a private file owned by this user", () => {
		writeAccounts(good);
		expect(loadAccounts(undefined, HOME).accounts).toEqual([
			{ name: "a", cli: "claude", configDir: join(HOME, ".claude-aoi") },
		]);
		expect(accountFolders(HOME)).toEqual([join(HOME, ".claude-aoi")]);
	});
	it("refuses a file the group or others can write", () => {
		writeAccounts(good, 0o620);
		expect(loadAccounts(undefined, HOME).accounts).toEqual([]);
		writeAccounts(good, 0o602);
		expect(loadAccounts(undefined, HOME).errors[0]).toContain("written by others");
	});
	it("refuses a symlinked file", () => {
		const real = join(OUTSIDE, "accounts.json");
		writeFileSync(real, JSON.stringify(good));
		chmodSync(real, 0o600);
		const f = join(HOME, ".8gent", "accounts.json");
		rmSync(f, { force: true });
		symlinkSync(real, f);
		expect(loadAccounts(undefined, HOME)).toEqual({
			accounts: [],
			errors: ["accounts file is a symlink"],
		});
		rmSync(f, { force: true });
	});
});

describe("path guard protects accounts.json and account folders", () => {
	it("accounts.json is startup code: tools and shell may not write it", () => {
		writeAccounts({ accounts: [{ name: "a", cli: "claude", configDir: "~/.claude-aoi" }] });
		const host = { home: HOME };
		expect(isStartupCodePath(join(HOME, ".8gent", "accounts.json"), host)).toBe(true);
		expect(commandWritesStartupCode("echo '{}' > ~/.8gent/accounts.json", HOME, host)).toBe(true);
	});
	it("a configured account folder is neither readable nor writable by tools, and shell writes are refused", () => {
		writeAccounts({ accounts: [{ name: "a", cli: "claude", configDir: "~/.claude-aoi" }] });
		const host = { home: HOME };
		const inside = join(HOME, ".claude-aoi", ".credentials.json");
		expect(validatePath(inside, HOME, host, "read").ok).toBe(false);
		expect(validatePath(inside, HOME, host, "write").ok).toBe(false);
		expect(commandWritesStartupCode("rm -rf ~/.claude-aoi", HOME, host)).toBe(true);
		// A folder no account names stays as it was.
		expect(validatePath(join(HOME, ".claude-easyrfp", "x"), HOME, host, "read").ok).toBe(true);
	});
});

describe("accountEnv and resolveSpawnAccount", () => {
	const load: AccountsLoad = parseAccounts(
		JSON.stringify({
			accounts: [
				{ name: "claude-aoi", cli: "claude", configDir: "~/.claude-aoi" },
				{ name: "codex-main", cli: "codex", configDir: "~/.codex" },
			],
		}),
		HOME,
	);
	it("sets only the CLI's own config variable", () => {
		expect(accountEnv(load.accounts[0])).toEqual({ CLAUDE_CONFIG_DIR: join(HOME, ".claude-aoi") });
		expect(accountEnv(load.accounts[1])).toEqual({ CODEX_HOME: join(HOME, ".codex") });
	});
	it("no account name means no account", () => {
		expect(resolveSpawnAccount("claude", undefined, [], load)).toEqual({ account: null });
		expect(resolveSpawnAccount("claude", "", ["--anything"], load)).toEqual({ account: null });
	});
	it("refuses an unknown name and lists the known ones", () => {
		const r = resolveSpawnAccount("claude", "claude-nope", [], load);
		expect("refusal" in r && r.refusal).toContain("claude-aoi, codex-main");
	});
	it("refuses a command that is not exactly the account's CLI", () => {
		for (const cmd of ["codex", "/bin/sh", "claude --dangerously-skip-permissions", "env claude"]) {
			expect("refusal" in resolveSpawnAccount(cmd, "claude-aoi", [], load)).toBe(true);
		}
		expect(resolveSpawnAccount("claude", "claude-aoi", [], load)).toEqual({
			account: load.accounts[0],
		});
	});
	it("refuses every argument under an account, the unsafe flags included", () => {
		const unsafe: [string, string, string[]][] = [
			["claude", "claude-aoi", ["--dangerously-skip-permissions"]],
			["claude", "claude-aoi", ["--settings", "/tmp/s.json"]],
			["claude", "claude-aoi", ["--permission-mode", "bypassPermissions"]],
			["codex", "codex-main", ["--dangerously-bypass-approvals-and-sandbox"]],
			["claude", "claude-aoi", ["--model", "x"]],
		];
		for (const [cmd, name, args] of unsafe) {
			const r = resolveSpawnAccount(cmd, name, args, load);
			expect("refusal" in r && r.refusal).toContain("takes no arguments");
		}
	});
});

describe("sessionEnvWith and tmuxProcessEnv", () => {
	const run = newTmuxRun(join(HOME, ".8gent", "term"));
	const base = { PATH: "/usr/bin", HOME };
	it("adds the account variable to the allowlisted set and the spawn line carries it", () => {
		const env = sessionEnvWith({ CLAUDE_CONFIG_DIR: join(HOME, ".claude-aoi") }, base, run);
		expect(env).toEqual({ ...base, CLAUDE_CONFIG_DIR: join(HOME, ".claude-aoi") });
		const argv = buildTmuxNewSessionArgs(
			{ sessionId: "8gent-term-x", command: "claude", cwd: "/tmp" },
			env,
		);
		const line = argv[argv.length - 1];
		expect(line).toContain(`CLAUDE_CONFIG_DIR='${join(HOME, ".claude-aoi")}'`);
		expect(line).toContain("env -i");
	});
	it("refuses allowlisted names, EIGHT_ names, odd names and socket paths", () => {
		expect(() => sessionEnvWith({ PATH: "/x" }, base, run)).toThrow();
		expect(() => sessionEnvWith({ EIGHT_UNATTENDED: "0" }, base, run)).toThrow();
		expect(() => sessionEnvWith({ "A;B": "x" }, base, run)).toThrow();
		expect(() =>
			sessionEnvWith({ X: join(HOME, ".8gent", "term", "1.sock") }, base, run),
		).toThrow();
	});
	it("tmux itself runs with the allowlist and TERM only, never a vendor key", () => {
		const parent = {
			PATH: "/usr/bin",
			HOME,
			TERM: "xterm",
			ANTHROPIC_API_KEY: "k",
			OPENAI_API_KEY: "k",
		};
		const env = tmuxProcessEnv(parent as unknown as NodeJS.ProcessEnv);
		expect(env).toEqual({
			PATH: "/usr/bin",
			HOME,
			TERM: "xterm",
			SHELL: "/bin/sh",
		} as unknown as NodeJS.ProcessEnv);
	});
});
