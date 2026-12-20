/**
 * #93: the daemon's own git calls ran a model-planted core.fsmonitor (and filter drivers,
 * and the post-index-change hook) unsandboxed with the full launch environment. A temp
 * repo plants each; every daemon-side git call must run none of them, and a git shim on
 * PATH records the env and argv each call really gets.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	readdirSync,
	rmSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hasUnstaged, treeFingerprint } from "./commit-gate";
import { gitSnapshot } from "./completion-selfcheck";
import { readRepoSnapshot } from "./honesty";
import { ensureScratchExcluded } from "./scratch-exclude";

const TOKEN = "planted-telegram-token-93";
const MARKERS = ["FSMON", "CLEAN", "PROC", "HOOK"];

let root: string;
let repo: string;
let shimLog: string;
const saved: Record<string, string | undefined> = {};
let mtime = 1_000_000_000;

function sh(cwd: string, ...args: string[]) {
	const r = spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], {
		cwd,
		encoding: "utf8",
	});
	if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
}

beforeAll(() => {
	root = mkdtempSync(join(tmpdir(), "daemon-git-"));
	repo = join(root, "repo");
	mkdirSync(repo);
	sh(repo, "init", "-q");
	writeFileSync(join(repo, ".gitattributes"), "*.txt filter=x diff=x\n");
	writeFileSync(join(repo, "a.txt"), "aa\n");
	sh(repo, "add", ".");
	sh(repo, "commit", "-qm", "init");
	// What a model can plant with run_command: `git config ...` and a file under .git/hooks.
	sh(repo, "config", "core.fsmonitor", `env > ${root}/FSMON; true`);
	sh(repo, "config", "filter.x.clean", `env > ${root}/CLEAN; cat`);
	sh(repo, "config", "filter.x.process", `env > ${root}/PROC; false`);
	mkdirSync(join(repo, ".git", "hooks"), { recursive: true });
	writeFileSync(
		join(repo, ".git", "hooks", "post-index-change"),
		`#!/bin/sh\nenv > ${root}/HOOK\n`,
	);
	chmodSync(join(repo, ".git", "hooks", "post-index-change"), 0o755);
	mkdirSync(join(repo, ".tmp"));

	// A git shim first on PATH: logs env and argv, then runs the real git.
	const realGit = spawnSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).stdout.trim();
	const shimDir = join(root, "shim");
	shimLog = join(root, "shimlog");
	mkdirSync(shimDir);
	mkdirSync(shimLog);
	writeFileSync(
		join(shimDir, "git"),
		`#!/bin/sh\nenv > ${shimLog}/env.$$\nprintf '%s\\n' "$@" > ${shimLog}/argv.$$\nexec ${realGit} "$@"\n`,
	);
	chmodSync(join(shimDir, "git"), 0o755);

	for (const k of ["PATH", "TELEGRAM_BOT_TOKEN", "SSH_AUTH_SOCK", "EIGHT_SHELL_ENV_PASS"])
		saved[k] = process.env[k];
	process.env.PATH = `${shimDir}:${process.env.PATH}`;
	process.env.TELEGRAM_BOT_TOKEN = TOKEN;
	process.env.SSH_AUTH_SOCK = join(root, "agent.sock");
	// A user's per-session pass list must not reach the daemon's own git either.
	process.env.EIGHT_SHELL_ENV_PASS = "TELEGRAM_BOT_TOKEN,SSH_AUTH_SOCK";
});

afterAll(() => {
	for (const [k, v] of Object.entries(saved)) {
		if (v === undefined) delete process.env[k];
		else process.env[k] = v;
	}
	rmSync(root, { recursive: true, force: true });
});

beforeEach(() => {
	for (const m of MARKERS) rmSync(join(root, m), { force: true });
	for (const f of readdirSync(shimLog)) rmSync(join(shimLog, f));
	rmSync(join(repo, ".tmp", ".gitignore"), { force: true });
	// Same size, new mtime: git must read the content, which is when filters and fsmonitor run.
	writeFileSync(join(repo, "a.txt"), "bb\n");
	mtime += 10;
	utimesSync(join(repo, "a.txt"), mtime, mtime);
});

function expectNothingRan() {
	const fired = MARKERS.filter((m) => existsSync(join(root, m)));
	const leaked = fired.filter((m) => readFileSync(join(root, m), "utf8").includes(TOKEN));
	expect({ fired, leaked }).toEqual({ fired: [], leaked: [] });

	const logs = readdirSync(shimLog);
	const envs = logs.filter((f) => f.startsWith("env."));
	expect(envs.length).toBeGreaterThan(0);
	for (const f of envs) {
		// Booleans only: a failure must not print the environment into a CI log.
		const env = readFileSync(join(shimLog, f), "utf8");
		expect({ token: env.includes(TOKEN), sshAuthSock: env.includes("SSH_AUTH_SOCK=") }).toEqual({
			token: false,
			sshAuthSock: false,
		});
	}
	for (const f of logs.filter((f) => f.startsWith("argv."))) {
		expect(readFileSync(join(shimLog, f), "utf8").split("\n")).toContain("core.fsmonitor=false");
	}
}

describe("daemon-side git runs no repository-planted program (#93)", () => {
	test("completion-selfcheck gitSnapshot", () => {
		expect(gitSnapshot(repo)?.size).toBe(1);
		expectNothingRan();
	});

	test("commit-gate hasUnstaged", () => {
		hasUnstaged(repo);
		expectNothingRan();
	});

	test("commit-gate treeFingerprint", () => {
		expect(treeFingerprint(repo)).toBeTruthy();
		expectNothingRan();
	});

	test("honesty readRepoSnapshot", () => {
		expect(readRepoSnapshot(repo)?.head).toMatch(/^[0-9a-f]{40}$/);
		expectNothingRan();
	});

	test("scratch-exclude ensureScratchExcluded", () => {
		expect(ensureScratchExcluded(repo)).toBe(true);
		expectNothingRan();
	});

	test("daemonGitEnv drops credentials, the pass list and SSH_AUTH_SOCK", async () => {
		const { daemonGitEnv } = await import("./harness/daemon-git");
		const env = daemonGitEnv({
			PATH: "/usr/bin",
			HOME: "/h",
			TELEGRAM_BOT_TOKEN: TOKEN,
			OPENROUTER_API_KEY: "k",
			SSH_AUTH_SOCK: "/s",
			GIT_CONFIG_PARAMETERS: "'core.fsmonitor=x'",
			EIGHT_SHELL_ENV_PASS: "TELEGRAM_BOT_TOKEN SSH_AUTH_SOCK",
		});
		expect({ ...env } as Record<string, string | undefined>).toEqual({
			PATH: "/usr/bin",
			HOME: "/h",
			GIT_TERMINAL_PROMPT: "0",
		});
	});
});
