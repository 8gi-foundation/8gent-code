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
	linkSync,
	mkdtempSync,
	readFileSync,
	readdirSync,
	renameSync,
	rmSync,
	symlinkSync,
	truncateSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CommitGate, hasUnstaged, treeFingerprint } from "./commit-gate";
import { completionSelfCheckNudge, gitSnapshot } from "./completion-selfcheck";
import { HASH_CAP, readWorkTree, workTreeEntry } from "./harness/daemon-git";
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
		// What git was started with, as the stand-in git recorded it.
		const argv = readFileSync(join(shimLog, f), "utf8").split("\n");
		expect({ fsmonitorOff: argv.includes("core.fsmonitor=false") }).toEqual({ fsmonitorOff: true });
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

// Fix round 2, after 8SO read 2 on PR #98 and the 8GO ruling: the daemon's reader of work-tree
// files must not block (F6), must not read a huge file whole (F7) and must not read beyond a
// symlinked directory (F8), in readWorkTree and in treeFingerprint alike.

const DAEMON_GIT = join(import.meta.dir, "harness", "daemon-git.ts");
const COMMIT_GATE = join(import.meta.dir, "commit-gate.ts");

/** Calls one exported function on a repo in a loop for `ms` (at least once); prints a summary. */
const CALLER = `
const [mod, entry, repo, ms] = process.argv.slice(2);
const fn = (await import(mod))[entry];
let n = 0, last;
const end = Date.now() + Number(ms);
do { last = fn(repo); n++; } while (Date.now() < end);
const out = last && typeof last === "object" && "unstaged" in last ? Object.fromEntries(last.unstaged) : last;
console.log(JSON.stringify({ n, out }));
`;

/** Swaps f<a>..f<b-1> between a regular file and a FIFO, by link and rename, as fast as it can. */
const RACER = `
import { linkSync, renameSync } from "node:fs";
const [repo, a, b] = [process.argv[2], Number(process.argv[3]), Number(process.argv[4])];
for (;;) for (let i = a; i < b; i++) for (const src of ["reg", "fifo"]) {
	const tmp = repo + "/.git/swap/t" + i;
	try { linkSync(repo + "/.git/swap/" + src + i, tmp); renameSync(tmp, repo + "/f" + i); } catch {}
}
`;

function script(name: string, src: string): string {
	const p = join(root, name);
	if (!existsSync(p)) writeFileSync(p, src);
	return p;
}

/**
 * Runs CALLER in a child under a hard deadline, so a hang fails the test instead of hanging
 * the suite (or the daemon).
 */
function watchdog(mod: string, entry: string, r: string, ms: number, deadline: number) {
	const c = spawnSync(process.execPath, [script("caller.ts", CALLER), mod, entry, r, String(ms)], {
		encoding: "utf8",
		timeout: deadline,
		killSignal: "SIGKILL",
		// Without the logging shim: what is under test here is the reader, not git's argv.
		env: { ...process.env, PATH: saved.PATH },
	});
	const hung = c.status === null;
	const res = hung
		? { n: 0, out: undefined }
		: JSON.parse(c.stdout.trim().split("\n").pop() ?? "{}");
	return { hung, status: c.status, n: res.n as number, out: res.out as unknown };
}

/** Tracked f0..f<n-1>, changed on disk, with a FIFO and a regular file ready to swap in. */
function swapRepo(name: string, n: number): string {
	const r = freshRepo(name, "");
	const swap = join(r, ".git", "swap");
	mkdirSync(swap);
	for (let i = 0; i < n; i++) writeFileSync(join(r, `f${i}`), "x\n");
	sh(r, "add", ".");
	sh(r, "commit", "-qm", "f");
	for (let i = 0; i < n; i++) writeFileSync(join(swap, `reg${i}`), "yy\n");
	const fifos = Array.from({ length: n }, (_, i) => join(swap, `fifo${i}`));
	expect(spawnSync("mkfifo", fifos).status).toBe(0);
	return r;
}

/** Stage a path git would never let `add` create, as a model can with update-index. */
function plant(r: string, oid: string, p: string, mode = "100644") {
	sh(r, "update-index", "--add", "--cacheinfo", `${mode},${oid},${p}`);
}

function blobOid(r: string, file: string): string {
	return spawnSync("git", ["hash-object", "--no-filters", file], {
		cwd: r,
		encoding: "utf8",
	}).stdout.trim();
}

/** A sparse file: size bytes of zeros, almost nothing on disk. */
function sparse(p: string, size: number) {
	writeFileSync(p, "");
	truncateSync(p, size);
}

describe("fix round 2: the work-tree reader never blocks, never reads whole, stays inside (#93, 8SO read 2)", () => {
	for (const [entry, mod] of [
		["readWorkTree", DAEMON_GIT],
		["treeFingerprint", COMMIT_GATE],
	] as const) {
		test(`F6: ${entry} finishes while tracked files are swapped for FIFOs`, () => {
			// 16 files, 8 racers, 2 trials of 4 s. At 3b8c7b7a these trials hung 12 of 12 (three
			// runs, both entry points); one racer on 8 files hung 0 of 4, too slow to bite.
			const [n, k] = [16, 8];
			const r = swapRepo(`swap-${entry}`, n);
			const racers = Array.from({ length: k }, (_, j) =>
				spawn(process.execPath, [script("racer.ts", RACER), r, String(j * 2), String(j * 2 + 2)], {
					stdio: "ignore",
				}),
			);
			const trials: string[] = [];
			try {
				for (let t = 0; t < 2; t++) {
					const c = watchdog(mod, entry, r, 4000, 12_000);
					trials.push(c.hung ? "hung" : `${c.n} calls`);
				}
			} finally {
				for (const p of racers) p.kill("SIGKILL");
			}
			console.log(`F6 ${entry}: ${trials.join(", ")}`);
			expect(trials.filter((t) => t === "hung")).toEqual([]);
		}, 40_000);
	}

	test("F6: a tracked FIFO, a tracked path through a symlink to /dev and a FIFO package.json read without blocking", () => {
		const r = freshRepo("static-fifo", "");
		expect(spawnSync("mkfifo", [join(r, "pipe"), join(r, "package.json")]).status).toBe(0);
		symlinkSync("/dev", join(r, "devl"));
		const any = blobOid(r, "a.txt");
		plant(r, any, "pipe");
		plant(r, any, "package.json");
		plant(r, any, "devl/zero");
		const wt = watchdog(DAEMON_GIT, "readWorkTree", r, 0, 10_000);
		expect({ hung: wt.hung, out: wt.out }).toEqual({
			hung: false,
			out: { pipe: "D", "package.json": "D", "devl/zero": "D" },
		});
		for (const entry of ["treeFingerprint", "detectTestCommand"]) {
			const c = watchdog(COMMIT_GATE, entry, r, 0, 10_000);
			expect({ entry, hung: c.hung, status: c.status }).toEqual({ entry, hung: false, status: 0 });
		}
	}, 40_000);

	test("F7: a file over the cap reads as modified and is never read; under the cap it is read in chunks", () => {
		const r = freshRepo("big", "");
		sparse(join(r, "mid"), 200 * 1024 * 1024);
		plant(r, blobOid(r, "mid"), "mid");
		sparse(join(r, "big"), 1024 * 1024 * 1024);
		sparse(join(r, "huge"), 5 * 1024 * 1024 * 1024);
		for (const p of ["big", "huge"]) plant(r, blobOid(r, "a.txt"), p);
		// Peak RSS (KiB) in a fresh child, so earlier tests do not hide the growth.
		const MEASURE = `
const [mod, gate, repo] = process.argv.slice(2);
const { readWorkTree } = await import(mod);
const { treeFingerprint } = await import(gate);
const peak = () => process.resourceUsage().maxRSS / 1024;
const base = peak();
let t = performance.now();
const wt = readWorkTree(repo);
const wtMs = performance.now() - t;
const wtGrowth = peak() - base;
t = performance.now();
const fp = treeFingerprint(repo);
const fpMs = performance.now() - t;
console.log(JSON.stringify({ unstaged: Object.fromEntries(wt.unstaged), wtGrowth, wtMs, fpGrowth: peak() - base, fpMs, fp }));
`;
		const run = () => {
			const c = spawnSync(
				process.execPath,
				[script("measure.ts", MEASURE), DAEMON_GIT, COMMIT_GATE, r],
				{
					encoding: "utf8",
					timeout: 60_000,
					killSignal: "SIGKILL",
				},
			);
			expect(c.status).toBe(0);
			return JSON.parse(c.stdout.trim().split("\n").pop() ?? "{}");
		};
		const m = run();
		console.log(
			`F7: readWorkTree +${m.wtGrowth.toFixed(1)} MiB RSS in ${m.wtMs.toFixed(0)} ms, treeFingerprint +${m.fpGrowth.toFixed(1)} MiB in ${m.fpMs.toFixed(0)} ms (200 MiB hashed, 1 GiB and 5 GiB over the cap)`,
		);
		// mid hashes to git's own oid; big and huge read as modified without a read.
		expect(m.unstaged).toEqual({ big: "M", huge: "M" });
		expect(m.wtGrowth).toBeLessThan(64);
		expect(m.fpGrowth).toBeLessThan(64);
		// Over the cap the fingerprint follows the stat: a touch changes it.
		mtime += 10;
		utimesSync(join(r, "big"), mtime, mtime);
		expect(run().fp).not.toBe(m.fp);
	}, 120_000);

	test("F7: hashes match git hash-object --no-filters across chunk boundaries, sha1 and sha256", () => {
		const sizes = [0, 1, 1024 * 1024 - 1, 1024 * 1024, 1024 * 1024 + 1, 3 * 1024 * 1024 + 17];
		for (const format of ["sha1", "sha256"]) {
			const r = join(root, `eq-${format}`);
			mkdirSync(r);
			sh(r, "init", "-q", `--object-format=${format}`);
			for (const s of sizes) {
				const b = Buffer.alloc(s);
				for (let i = 0; i < s; i++) b[i] = (i * 2654435761) >>> 24;
				writeFileSync(join(r, `s${s}`), b);
			}
			sh(r, "add", ".");
			sh(r, "commit", "-qm", "sizes");
			const wt = readWorkTree(r);
			expect({ format, files: wt?.staged.size, unstaged: [...(wt?.unstaged ?? [])] }).toEqual({
				format,
				files: 0,
				unstaged: [],
			});
		}
	});

	test("F8: a tracked path beyond a symlinked directory reads as deleted, its target unread", () => {
		const r = freshRepo("beyond", "");
		const out = join(root, "outside");
		mkdirSync(join(out, "deep"), { recursive: true });
		writeFileSync(join(out, "secret"), "s\n");
		writeFileSync(join(out, "deep", "c"), "c\n");
		symlinkSync(out, join(r, "l"));
		mkdirSync(join(r, "a"));
		symlinkSync(out, join(r, "a", "b"));
		// The index holds the outside files' real oids: reading them would say "unchanged".
		plant(r, blobOid(r, join(out, "secret")), "l/secret");
		plant(r, blobOid(r, join(out, "deep", "c")), "a/b/deep/c");
		expect(Object.fromEntries(readWorkTree(r)?.unstaged ?? [])).toEqual({
			"l/secret": "D",
			"a/b/deep/c": "D",
		});
		// treeFingerprint gives the same answer: the outside content does not move it.
		const before = treeFingerprint(r);
		writeFileSync(join(out, "secret"), "changed outside\n");
		writeFileSync(join(out, "deep", "c"), "changed outside\n");
		expect(treeFingerprint(r)).toBe(before);
	});

	test("F8: an outside FIFO beyond a symlinked directory is never opened", () => {
		const r = freshRepo("beyond-fifo", "");
		const out = join(root, "outside-fifo");
		mkdirSync(out);
		expect(spawnSync("mkfifo", [join(out, "secret")]).status).toBe(0);
		symlinkSync(out, join(r, "l"));
		plant(r, blobOid(r, "a.txt"), "l/secret");
		// The writer's open returns only once something opens the read end.
		const opened = join(root, "OUTSIDE-OPENED");
		const writer = spawn("sh", ["-c", `exec 3>"${join(out, "secret")}"; touch "${opened}"`], {
			stdio: "ignore",
		});
		try {
			for (const [mod, entry] of [
				[DAEMON_GIT, "readWorkTree"],
				[COMMIT_GATE, "treeFingerprint"],
			]) {
				expect(watchdog(mod, entry, r, 0, 10_000).hung).toBe(false);
			}
			Bun.sleepSync(300);
			expect(existsSync(opened)).toBe(false);
		} finally {
			writer.kill("SIGKILL");
		}
	}, 30_000);

	test("F8: relative escapes and empty components are refused before any open", async () => {
		const { workTreeEntry } = await import("./harness/daemon-git");
		const r = freshRepo("escape", "");
		writeFileSync(join(root, "x"), "x\n");
		for (const p of ["../x", "a/../../x", "./a.txt", "a//b", ""])
			expect({ p, e: workTreeEntry(r, p, "sha1") }).toEqual({ p, e: null });
		expect(workTreeEntry(r, "a.txt", "sha1")?.oid).toBe(blobOid(r, "a.txt"));
	});

	test("commit-gate.ts reads no work-tree path except through the shared reader", () => {
		const src = readFileSync(COMMIT_GATE, "utf8");
		expect(src.match(/\b(statSync|lstatSync|readFileSync|openSync|readSync)\b/g) ?? []).toEqual([]);
	});
});

describe("#105: one call hashes at most HASH_BUDGET bytes", () => {
	// 8SO read 3 residual 6: 32 files just under the cap, sparse, planted with
	// update-index --cacheinfo, touched so the hash cache misses. At deed3be6 one call
	// hashes all 32 (about 8 GiB). Now it hashes two (512 MiB) and the rest read as changed.
	const N = 32;
	const BOUND_MS = 1500; // one call; deed3be6 takes ~2.8 s (readWorkTree) and ~5.6 s (fingerprint) here

	function plantMany(name: string): string {
		const r = freshRepo(name, "");
		const any = blobOid(r, join(r, "a.txt"));
		for (let i = 0; i < N; i++) {
			sparse(join(r, `h${i}`), HASH_CAP - 1);
			sh(r, "update-index", "--add", "--cacheinfo", `100644,${any},h${i}`);
		}
		return r;
	}
	const touchAll = (r: string, k: number, prefix = "h", n = N) => {
		for (let i = 0; i < n; i++) utimesSync(join(r, `${prefix}${i}`), 1_900_000_000 + k, 1_900_000_000 + k);
	};

	test("readWorkTree on N files just under the cap is bounded and reports the unhashed as modified", () => {
		const r = plantMany("budget-rwt");
		touchAll(r, 1);
		const t = performance.now();
		const wt = readWorkTree(r);
		const ms = performance.now() - t;
		expect(ms).toBeLessThan(BOUND_MS);
		// the planted oid is a.txt's, so a hashed file also reads M: none may read clean
		for (let i = 0; i < N; i++) expect(wt?.unstaged.get(`h${i}`)).toBe("M");
	});

	test("treeFingerprint on N files just under the cap is bounded and moves with the unhashed files", () => {
		const r = plantMany("budget-fp");
		touchAll(r, 1);
		let t = performance.now();
		const a = treeFingerprint(r);
		const ms = performance.now() - t;
		expect(ms).toBeLessThan(BOUND_MS);
		expect(a).toBeTruthy();
		// a file the budget skipped is fingerprinted by its stat, so a touch changes it
		touchAll(r, 2);
		t = performance.now();
		const b = treeFingerprint(r);
		expect(performance.now() - t).toBeLessThan(BOUND_MS);
		expect(b).not.toBe(a);
	}, 30_000);

	test("a file the budget did not reach never reads clean, even when its content matches the index", () => {
		const r = freshRepo("budget-clean", "");
		for (let i = 0; i < 3; i++) {
			sparse(join(r, `z${i}`), HASH_CAP - 16);
			sh(r, "update-index", "--add", "--cacheinfo", `100644,${blobOid(r, join(r, `z${i}`))},z${i}`);
		}
		touchAll(r, 3, "z", 3);
		const wt = readWorkTree(r);
		// 3 x ~256 MiB > 512 MiB: the first two hash and match, the third is over budget
		expect([0, 1, 2].map((i) => wt?.unstaged.get(`z${i}`) ?? "clean")).toEqual(["clean", "clean", "M"]);
		// the first two are cached now and spend no budget: the next call hashes the third
		expect(readWorkTree(r)?.unstaged.get("z2") ?? "clean").toBe("clean");
	}, 30_000);
});

describe("#106: the uncached inside check comes before the hash cache and the cap return (8SO read 3 R3-1)", () => {
	// Each call of readWorkTree starts with a fresh directory cache, so the swap cannot be
	// staged between two calls. These tests hand workTreeEntry the stale per-pass cache a
	// racing swap leaves behind: `l` was a directory when the pass cached it, and is a
	// symlink to an outside directory now.
	function swapped(name: string) {
		const r = freshRepo(name, "");
		const out = join(root, `${name}-outside`);
		mkdirSync(out, { recursive: true });
		mkdirSync(join(r, "l"));
		return { r, out, stale: () => new Map([[`${r}/l`, true]]) };
	}
	const swapDirForLink = (r: string, out: string) => {
		renameSync(join(r, "l"), join(r, "l.real"));
		symlinkSync(out, join(r, "l"));
	};

	test("a cached outside oid is never returned for a path whose leading directory is now a symlink", () => {
		const { r, out, stale } = swapped("recheck-cache");
		writeFileSync(join(r, "l", "secret"), "s\n");
		// A hard link makes the outside file the same inode, size and times as the inside one,
		// so its stat signature matches the cached entry: the state one race win leaves.
		linkSync(join(r, "l", "secret"), join(out, "secret"));
		expect(workTreeEntry(r, "l/secret", "sha1")?.oid).toBeTruthy(); // hashed and cached
		swapDirForLink(r, out);
		expect(workTreeEntry(r, "l/secret", "sha1", stale())).toBeNull();
		// and through the reader: the swapped path reads deleted, not clean, not cached
		plant(r, blobOid(r, join(out, "secret")), "l/secret");
		expect(readWorkTree(r)?.unstaged.get("l/secret")).toBe("D");
	});

	test("a file over the cap beyond a swapped directory reads as absent, not as modified", () => {
		const { r, out, stale } = swapped("recheck-cap");
		sparse(join(out, "big"), HASH_CAP + 1);
		swapDirForLink(r, out);
		expect(workTreeEntry(r, "l/big", "sha1", stale())).toBeNull();
	});
});
