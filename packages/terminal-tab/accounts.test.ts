import { describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	accountEnv,
	checkConfigDir,
	loadAccounts,
	parseAccounts,
	resolveSpawnAccount,
} from "./accounts.js";
import { buildTmuxNewSessionArgs, newTmuxRun, sessionEnvWith } from "./tmux-session.js";

const HOME = "/home/person";

describe("checkConfigDir", () => {
	it("expands ~/ and keeps folders inside home", () => {
		expect(checkConfigDir("~/.claude-aoi", HOME)).toBe("/home/person/.claude-aoi");
		expect(checkConfigDir("/home/person/.codex", HOME)).toBe("/home/person/.codex");
	});
	it("refuses home itself, outside home, relative paths and dot parts", () => {
		for (const bad of [
			"~/",
			"/home/person",
			"/etc/claude",
			"relative/dir",
			"~/../other",
			"~/./x",
			"/home/personX/.c",
		]) {
			expect(checkConfigDir(bad, HOME)).toBeNull();
		}
	});
});

describe("parseAccounts", () => {
	it("loads good entries and skips bad ones with a reason", () => {
		const raw = JSON.stringify({
			accounts: [
				{ name: "claude-aoi", cli: "claude", configDir: "~/.claude-aoi" },
				{ name: "codex-main", cli: "codex", configDir: "~/.codex" },
				{ name: "claude-aoi", cli: "claude", configDir: "~/.claude-x" },
				{ name: "Bad Name", cli: "claude", configDir: "~/.y" },
				{ name: "shell", cli: "sh", configDir: "~/.z" },
				{ name: "escape", cli: "claude", configDir: "/tmp/x" },
			],
		});
		const { accounts, errors } = parseAccounts(raw, HOME);
		expect(accounts.map((a) => a.name)).toEqual(["claude-aoi", "codex-main"]);
		expect(errors).toHaveLength(4);
	});
	it("gives no accounts for a broken file", () => {
		expect(parseAccounts("{nope", HOME).accounts).toEqual([]);
		expect(parseAccounts("{}", HOME).accounts).toEqual([]);
	});
	it("treats a missing file as no accounts and no error", () => {
		expect(loadAccounts("/nonexistent/accounts.json", HOME)).toEqual({ accounts: [], errors: [] });
	});
	it("reads a real file", () => {
		const dir = mkdtempSync(join(tmpdir(), "accounts-"));
		try {
			const f = join(dir, "accounts.json");
			writeFileSync(
				f,
				JSON.stringify({ accounts: [{ name: "a", cli: "claude", configDir: "~/.claude-a" }] }),
			);
			expect(loadAccounts(f, HOME).accounts).toEqual([
				{ name: "a", cli: "claude", configDir: "/home/person/.claude-a" },
			]);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe("accountEnv and resolveSpawnAccount", () => {
	const { accounts } = parseAccounts(
		JSON.stringify({
			accounts: [
				{ name: "claude-aoi", cli: "claude", configDir: "~/.claude-aoi" },
				{ name: "codex-main", cli: "codex", configDir: "~/.codex" },
			],
		}),
		HOME,
	);
	it("sets only the CLI's own config variable", () => {
		expect(accountEnv(accounts[0])).toEqual({ CLAUDE_CONFIG_DIR: "/home/person/.claude-aoi" });
		expect(accountEnv(accounts[1])).toEqual({ CODEX_HOME: "/home/person/.codex" });
	});
	it("no account name means no account", () => {
		expect(resolveSpawnAccount("claude", undefined, accounts)).toEqual({ account: null });
		expect(resolveSpawnAccount("claude", "", accounts)).toEqual({ account: null });
	});
	it("refuses an unknown name and lists the known ones", () => {
		const r = resolveSpawnAccount("claude", "claude-nope", accounts);
		expect("refusal" in r && r.refusal).toContain("claude-aoi, codex-main");
	});
	it("refuses a command that is not exactly the account's CLI", () => {
		for (const cmd of ["codex", "/bin/sh", "claude --dangerously-skip-permissions", "env claude"]) {
			expect("refusal" in resolveSpawnAccount(cmd, "claude-aoi", accounts)).toBe(true);
		}
		expect(resolveSpawnAccount("claude", "claude-aoi", accounts)).toEqual({ account: accounts[0] });
	});
});

describe("sessionEnvWith", () => {
	const run = newTmuxRun("/home/person/.8gent/term");
	const base = { PATH: "/usr/bin", HOME: HOME };
	it("adds the account variable to the allowlisted set and the spawn line carries it", () => {
		const env = sessionEnvWith({ CLAUDE_CONFIG_DIR: "/home/person/.claude-aoi" }, base, run);
		expect(env).toEqual({ ...base, CLAUDE_CONFIG_DIR: "/home/person/.claude-aoi" });
		const argv = buildTmuxNewSessionArgs(
			{ sessionId: "8gent-term-x", command: "claude", cwd: "/tmp" },
			env,
		);
		const line = argv[argv.length - 1];
		expect(line).toContain("CLAUDE_CONFIG_DIR='/home/person/.claude-aoi'");
		expect(line).toContain("env -i");
	});
	it("refuses allowlisted names, EIGHT_ names, odd names and socket paths", () => {
		expect(() => sessionEnvWith({ PATH: "/x" }, base, run)).toThrow();
		expect(() => sessionEnvWith({ EIGHT_UNATTENDED: "0" }, base, run)).toThrow();
		expect(() => sessionEnvWith({ "A;B": "x" }, base, run)).toThrow();
		expect(() => sessionEnvWith({ X: "/home/person/.8gent/term/1.sock" }, base, run)).toThrow();
	});
});
