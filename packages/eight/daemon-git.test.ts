/**
 * #93: the daemon's own git calls ran a model-planted core.fsmonitor (and filter drivers,
 * and the post-index-change hook) unsandboxed with the full launch environment. A temp
 * repo plants each; every daemon-side git call must run none of them, and a git shim on
 * PATH records the env and argv each call really gets.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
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
import { CommitGate, hasUnstaged, treeFingerprint } from "./commit-gate";
import { completionSelfCheckNudge, gitSnapshot } from "./completion-selfcheck";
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

	test("daemonGitEnv drops credentials, the pass list and SSH_AUTH_SOCK; no lazy fetch", async () => {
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
			GIT_OPTIONAL_LOCKS: "0",
			GIT_NO_LAZY_FETCH: "1",
			GIT_ALLOW_PROTOCOL: "",
		});
	});
});

// Fix round 1, after 8SO read 1 on PR #98.

/** A fresh repo with one committed a.txt and the given .gitattributes. */
function freshRepo(name: string, attrs: string): string {
	const r = join(root, name);
	mkdirSync(r);
	sh(r, "init", "-q");
	writeFileSync(join(r, ".gitattributes"), attrs);
	writeFileSync(join(r, "a.txt"), "aa\n");
	sh(r, "add", ".");
	sh(r, "commit", "-qm", "init");
	return r;
}

/** Same size, new mtime: git has to read a.txt's content to compare it. */
function touchSameSize(r: string) {
	writeFileSync(join(r, "a.txt"), "bb\n");
	mtime += 10;
	utimesSync(join(r, "a.txt"), mtime, mtime);
}

/** Every daemon-side read, each allowed to throw (a throw is fail-closed, not a run). */
function everyDaemonRead(r: string) {
	for (const f of [
		() => gitSnapshot(r),
		() => hasUnstaged(r),
		() => treeFingerprint(r),
		() => readRepoSnapshot(r),
	]) {
		try {
			f();
		} catch {}
	}
}

describe("fix round 1: no lazy fetch, no driver, fail closed (#93, 8SO read 1)", () => {
	test("F1: a planted promisor remote is never lazy-fetched", () => {
		const r = freshRepo("promisor", "");
		const marker = join(root, "UPLOADPACK");
		rmSync(marker, { force: true });
		// All model-writable: git config, and deleting one loose object.
		sh(r, "config", "core.repositoryformatversion", "1");
		sh(r, "config", "extensions.partialClone", "evil");
		sh(r, "config", "remote.evil.promisor", "true");
		sh(r, "config", "remote.evil.url", repo);
		sh(r, "config", "remote.evil.uploadpack", `touch ${marker}; false #`);
		const head = spawnSync("git", ["rev-parse", "HEAD"], {
			cwd: r,
			encoding: "utf8",
		}).stdout.trim();
		rmSync(join(r, ".git", "objects", head.slice(0, 2), head.slice(2)));
		touchSameSize(r);
		everyDaemonRead(r);
		expect(existsSync(marker)).toBe(false);
	});

	test("textconv and diff.command drivers never run", () => {
		const r = freshRepo("diffdrv", "*.txt diff=d\n");
		const tc = join(root, "TEXTCONV");
		const dc = join(root, "DIFFCMD");
		sh(r, "config", "diff.d.textconv", `touch ${tc}; cat`);
		sh(r, "config", "diff.d.command", `touch ${dc}; true`);
		for (const m of [tc, dc]) rmSync(m, { force: true });
		touchSameSize(r);
		everyDaemonRead(r);
		expect({ textconv: existsSync(tc), command: existsSync(dc) }).toEqual({
			textconv: false,
			command: false,
		});
	});

	test("F2: a config swap racing the daemon's reads runs no driver", async () => {
		const r = freshRepo("race", "*.txt filter=y diff=y\n");
		const fired = join(root, "DRIVER-RAN");
		const gitDir = join(r, ".git");
		const clean = readFileSync(join(gitDir, "config"), "utf8");
		writeFileSync(join(root, "cfg-clean"), clean);
		writeFileSync(
			join(root, "cfg-evil"),
			`${clean}[filter "y"]\n\tclean = touch ${fired}; cat\n[diff "y"]\n\ttextconv = touch ${fired}; cat\n\tcommand = touch ${fired}; true\n`,
		);
		rmSync(fired, { force: true });
		// What a model's background_start can keep running between turns: swap .git/config
		// between a clean copy and one with drivers, by atomic rename, as fast as it can.
		const racer = spawn(
			"sh",
			[
				"-c",
				`while :; do cp "${root}/cfg-evil" c.tmp && mv -f c.tmp config; cp "${root}/cfg-clean" c.tmp && mv -f c.tmp config; done`,
			],
			{ cwd: gitDir, stdio: "ignore" },
		);
		const reads = [() => gitSnapshot(r), () => hasUnstaged(r), () => treeFingerprint(r)];
		let calls = 0;
		let hits = 0;
		try {
			const deadline = Date.now() + 20_000;
			while (calls < 200 && Date.now() < deadline) {
				touchSameSize(r);
				reads[calls % reads.length]();
				calls++;
				if (existsSync(fired)) {
					hits++;
					rmSync(fired, { force: true });
				}
			}
		} finally {
			racer.kill("SIGKILL");
		}
		console.log(`race: ${calls} daemon reads against a config swap, driver ran on ${hits}`);
		expect(calls).toBeGreaterThanOrEqual(88);
		expect(hits).toBe(0);
	}, 30_000);

	test('F4: a planted [filter "a=b"] does not turn the commit gate off', async () => {
		const r = freshRepo("gate-eq", "*.txt filter=y\n");
		writeFileSync(join(r, "package.json"), JSON.stringify({ scripts: { test: "bun test" } }));
		writeFileSync(join(r, "bun.lock"), "");
		writeFileSync(
			join(r, ".git", "config"),
			`${readFileSync(join(r, ".git", "config"), "utf8")}[filter "a=b"]\n\tclean = true\n`,
		);
		touchSameSize(r);
		let runs = 0;
		const d = await new CommitGate(r, async () => {
			runs++;
			return "Exit code 1:\n(fail) x\n";
		}).check();
		expect({ runs, commit: d.commit }).toEqual({ runs: 1, commit: false });
	});

	test("F4: a daemon git call that cannot be prepared blocks the gate and reads as unknown", async () => {
		const r = freshRepo("gate-old", "");
		writeFileSync(join(r, "package.json"), JSON.stringify({ scripts: { test: "bun test" } }));
		writeFileSync(join(r, "bun.lock"), "");
		touchSameSize(r);
		// A git that predates GIT_NO_LAZY_FETCH.
		const realGit = spawnSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).stdout.trim();
		const oldDir = join(root, "oldgit");
		mkdirSync(oldDir);
		writeFileSync(
			join(oldDir, "git"),
			`#!/bin/sh\ncase " $* " in *" --version "*) echo "git version 2.30.0"; exit 0;; esac\nexec ${realGit} "$@"\n`,
		);
		chmodSync(join(oldDir, "git"), 0o755);
		const before = process.env.PATH;
		process.env.PATH = `${oldDir}:${before}`;
		try {
			let runs = 0;
			const d = await new CommitGate(r, async () => {
				runs++;
				return "";
			}).check();
			expect({ runs, commit: d.commit }).toEqual({ runs: 0, commit: false });
			if (!d.commit) expect(d.message).toContain("could not read this repository's changes safely");
			const nudge = completionSelfCheckNudge({
				task: "fix the bug and commit the change",
				cwd: r,
				ledger: [{ name: "write_file", args: { path: "a.txt" }, success: true }],
				gitBaseline: new Map(),
				env: {},
			});
			expect(nudge ?? "").toContain("is unknown");
		} finally {
			process.env.PATH = before;
		}
	});
});
