/**
 * Git calls the daemon makes on its own in a workspace the model can write to. Repository
 * config, $GIT_DIR/info/attributes and the object store are model-writable (`git config`
 * and files through run_command), so these calls must not let any of them run a program,
 * and must not hand git the daemon's environment (#93).
 *
 * The daemon never runs `git status` or `git diff`. Both select filter and diff drivers
 * from attributes, and git has no switch that turns every driver off: blanking the drivers
 * found in config races a config swap, and GIT_ATTR_SOURCE leaves $GIT_DIR/info/attributes
 * in force (both checked on git 2.54). readWorkTree reads the index and HEAD with
 * ls-files and ls-tree, which never convert content, and compares hashes itself.
 *
 * What is left, and how each is closed:
 *   core.fsmonitor                     -c core.fsmonitor=false
 *   hooks                              -c core.hooksPath=/dev/null (ls-files and ls-tree
 *                                        do not write the index anyway)
 *   core.pager, pager.<cmd>            -c core.pager=cat (stdout is a pipe, so none starts)
 *   log.showSignature -> gpg.program   -c log.showSignature=false
 *   lazy fetch from a promisor remote  GIT_NO_LAZY_FETCH=1, git 2.44 or newer (older git is
 *     (runs remote.<n>.uploadpack,       refused, and the caller fails closed), plus
 *     core.sshCommand, credential        GIT_ALLOW_PROTOCOL="" so no transport is allowed
 *     helpers, protocol.ext)
 * Command-line -c beats every config file, includes and includeIf included.
 */

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	constants,
	closeSync,
	existsSync,
	fstatSync,
	lstatSync,
	openSync,
	readSync,
	readlinkSync,
} from "node:fs";
import * as path from "node:path";
import { ownProgram } from "../../core/outside-project";
import { buildChildEnv } from "./child-env";

type Env = Record<string, string | undefined>;

/** Prefix for every daemon-side git argv, before the subcommand. */
export const DAEMON_GIT_CONFIG: readonly string[] = [
	"-c",
	"core.fsmonitor=false",
	"-c",
	"core.hooksPath=/dev/null",
	"-c",
	"core.pager=cat",
	"-c",
	"log.showSignature=false",
];

/** A daemon-side git call could not be prepared safely. Callers fail closed on it. */
export class DaemonGitError extends Error {}

/**
 * Environment for daemon-side git: the child-env allowlist, never the per-session
 * EIGHT_SHELL_ENV_PASS names (the daemon's own git needs no credential), never SSH_AUTH_SOCK,
 * no lazy fetch and no transport.
 */
export function daemonGitEnv(source: Env = process.env): NodeJS.ProcessEnv {
	const env = buildChildEnv({ ...source, EIGHT_SHELL_ENV_PASS: undefined });
	for (const k of Object.keys(env)) if (k.toUpperCase() === "SSH_AUTH_SOCK") delete env[k];
	env.GIT_TERMINAL_PROMPT = "0";
	env.GIT_OPTIONAL_LOCKS = "0";
	env.GIT_NO_LAZY_FETCH = "1";
	env.GIT_ALLOW_PROTOCOL = "";
	return env as NodeJS.ProcessEnv;
}

const MIN_GIT = [2, 44] as const; // GIT_NO_LAZY_FETCH
const versionOk = new Map<string, true | string>();

/**
 * Throws DaemonGitError unless the git on PATH honours GIT_NO_LAZY_FETCH. Read once per PATH.
 * `git --version` reads no repository and runs nothing.
 */
export function assertDaemonGit(source: Env = process.env): void {
	const key = source.PATH ?? "";
	let ok = versionOk.get(key);
	if (ok === undefined) {
		const r = spawnSync(
			ownProgram("git", undefined, source.PATH),
			[...DAEMON_GIT_CONFIG, "--version"],
			{
				encoding: "utf8",
				timeout: 3000,
				env: daemonGitEnv(source),
				stdio: ["ignore", "pipe", "ignore"],
			},
		);
		const m = /(\d+)\.(\d+)/.exec(r.stdout ?? "");
		if (r.error || r.status !== 0 || !m) ok = "git did not report its version";
		else {
			const [maj, min] = [Number(m[1]), Number(m[2])];
			ok =
				maj > MIN_GIT[0] || (maj === MIN_GIT[0] && min >= MIN_GIT[1])
					? true
					: `git ${maj}.${min} is older than ${MIN_GIT.join(".")} and cannot turn off lazy fetch`;
		}
		versionOk.set(key, ok);
	}
	if (ok !== true) throw new DaemonGitError(ok);
}

export interface DaemonGitResult {
	status: number | null;
	stdout: string;
}

/** Runs one daemon-side git call. Throws DaemonGitError when it cannot be run safely. */
export function daemonGit(
	cwd: string,
	args: readonly string[],
	source: Env = process.env,
	timeout = 5000,
): DaemonGitResult {
	assertDaemonGit(source);
	const r = spawnSync(ownProgram("git", cwd, source.PATH), [...DAEMON_GIT_CONFIG, ...args], {
		cwd,
		encoding: "utf8",
		timeout,
		maxBuffer: 64 * 1024 * 1024,
		env: daemonGitEnv(source),
		stdio: ["ignore", "pipe", "ignore"],
	});
	if (r.error) throw new DaemonGitError(`git ${args[0]} did not run (${r.error.message})`);
	return { status: r.status, stdout: r.stdout };
}

/** Like daemonGit, but a non-zero exit is an error too. */
function gitOk(cwd: string, args: readonly string[], source: Env): string {
	const r = daemonGit(cwd, args, source);
	if (r.status !== 0) throw new DaemonGitError(`git ${args[0]} exited ${r.status}`);
	return r.stdout;
}

function hasGitAbove(cwd: string): boolean {
	for (let d = path.resolve(cwd); ; d = path.dirname(d)) {
		if (existsSync(path.join(d, ".git"))) return true;
		if (path.dirname(d) === d) return false;
	}
}

export interface WorkTreeState {
	/** Repository top level; every path below is relative to it. */
	top: string;
	/** Index differs from HEAD: path to "A", "M" or "D". */
	staged: Map<string, string>;
	/** Work tree differs from the index (tracked files): path to "M" or "D". */
	unstaged: Map<string, string>;
	/** Untracked, not ignored. With collapseUntracked, a wholly untracked directory is "dir/". */
	untracked: string[];
}

/**
 * Reading a path the model can write (#93, 8SO read 2 F6 to F8). The open never blocks: a
 * FIFO, device or socket opens at once with O_NONBLOCK and fstat on that same fd refuses it,
 * so swapping a file for a FIFO after any check cannot hang the daemon's main thread. Content
 * is read in 1 MiB chunks from that fd, never whole.
 */
const OPEN_READ = constants.O_RDONLY | constants.O_NONBLOCK;
const CHUNK = 1024 * 1024;
const chunk = Buffer.allocUnsafe(CHUNK);

/** Above this a tracked file is not read: it counts as modified (fingerprint: its stat). */
export const HASH_CAP = 256 * 1024 * 1024;

/**
 * Bytes one readWorkTree or treeFingerprint call may hash (#105). HASH_CAP bounds one file;
 * this bounds the call, so many files just under the cap cannot hold the daemon for
 * minutes. 512 MiB is 2x the largest hashable file and about 0.5 s of sha1 at ~1 GB/s; a
 * normal repo's changed or first-seen content is far below it. Cached hits spend nothing.
 */
export const HASH_BUDGET = 512 * 1024 * 1024;

/** Bytes still hashable in one call; shared by every workTreeEntry of that call. */
export interface HashBudget {
	left: number;
}

/** Feeds exactly `size` bytes of fd to sink. false when the file shrank or grew meanwhile. */
function readExactly(fd: number, size: number, sink: (b: Buffer) => void): boolean {
	for (let left = size; left > 0; ) {
		const n = readSync(fd, chunk, 0, Math.min(CHUNK, left), null);
		if (n === 0) return false;
		sink(chunk.subarray(0, n));
		left -= n;
	}
	return readSync(fd, chunk, 0, 1, null) === 0;
}

/**
 * A regular file's content, at most `cap` bytes; null for anything else, a larger file, or a
 * file that changed while read. Follows symlinks; never blocks on a FIFO or device.
 */
export function readRegularFile(abs: string, cap: number): Buffer | null {
	let fd: number;
	try {
		fd = openSync(abs, OPEN_READ);
	} catch {
		return null;
	}
	try {
		const st = fstatSync(fd);
		if (!st.isFile() || st.size > cap) return null;
		const parts: Buffer[] = [];
		return readExactly(fd, st.size, (b) => parts.push(Buffer.from(b)))
			? Buffer.concat(parts)
			: null;
	} catch {
		return null;
	} finally {
		closeSync(fd);
	}
}

/**
 * True when rel names something inside top: no empty, "." or ".." component, and every
 * leading component a real directory, not a symlink (git does not follow those either).
 * `dirs` caches the lstat of each directory for one pass over the index.
 */
function insideTop(top: string, rel: string, dirs?: Map<string, boolean>): boolean {
	const parts = rel.split("/");
	if (parts.some((c) => c === "" || c === "." || c === "..")) return false;
	let dir = top;
	for (const c of parts.slice(0, -1)) {
		dir = `${dir}/${c}`;
		let ok = dirs?.get(dir);
		if (ok === undefined) {
			try {
				ok = lstatSync(dir).isDirectory();
			} catch {
				ok = false;
			}
			dirs?.set(dir, ok);
		}
		if (!ok) return false;
	}
	return true;
}

/**
 * One work-tree path as git would store it: mode and blob oid. oid is null for a file over
 * HASH_CAP or one that changed while read (both read as modified); `sig` is its stat. null
 * when it is absent, not a regular file or symlink, or beyond a symlinked directory.
 */
export interface WorkTreeEntry {
	mode: string;
	oid: string | null;
	sig: string;
}

// Hash per algorithm and file, reused while device, inode, size, mtime and ctime hold.
const hashCache = new Map<string, { sig: string; oid: string }>();

export function workTreeEntry(
	top: string,
	rel: string,
	algo: string,
	dirs?: Map<string, boolean>,
	budget?: HashBudget,
): WorkTreeEntry | null {
	if (!insideTop(top, rel, dirs)) return null;
	const abs = `${top}/${rel}`;
	const hash = () => createHash(algo === "sha256" ? "sha256" : "sha1");
	let fd: number;
	try {
		fd = openSync(abs, OPEN_READ | constants.O_NOFOLLOW);
	} catch (e) {
		if ((e as NodeJS.ErrnoException).code !== "ELOOP") return null;
		// The last component is a symlink: git stores its target, so hash that.
		try {
			const st = lstatSync(abs);
			if (!st.isSymbolicLink()) return null;
			const target = Buffer.from(readlinkSync(abs));
			const oid = hash().update(`blob ${target.length}\0`).update(target).digest("hex");
			return { mode: "120000", oid, sig: `link:${st.dev}:${st.ino}:${st.ctimeMs}` };
		} catch {
			return null;
		}
	}
	try {
		const st = fstatSync(fd);
		if (!st.isFile()) return null;
		// Again, uncached, before anything is returned or read: a directory swapped for a
		// symlink since the first check must not get a cached oid, a cap verdict or a read of
		// an outside file (#106, 8SO read 3 R3-1).
		if (!insideTop(top, rel)) return null;
		const mode = st.mode & 0o100 ? "100755" : "100644"; // as git: owner x bit
		const sig = `${st.dev}:${st.ino}:${st.size}:${st.mtimeMs}:${st.ctimeMs}:${mode}`;
		const key = `${algo}\0${abs}`;
		const hit = hashCache.get(key);
		if (hit?.sig === sig) return { mode, oid: hit.oid, sig };
		if (st.size > HASH_CAP) return { mode, oid: null, sig };
		if (budget) {
			// Out of budget: not hashed, so it reads as modified, never as clean (#105).
			if (st.size > budget.left) {
				budget.left = 0;
				return { mode, oid: null, sig };
			}
			budget.left -= st.size;
		}
		const h = hash().update(`blob ${st.size}\0`);
		if (!readExactly(fd, st.size, (b) => h.update(b))) return { mode, oid: null, sig };
		const oid = h.digest("hex");
		if (hashCache.size > 200_000) hashCache.clear();
		hashCache.set(key, { sig, oid });
		return { mode, oid, sig };
	} catch {
		return null;
	} finally {
		closeSync(fd);
	}
}

/**
 * The work tree's state without running status or diff: index entries from ls-files, HEAD
 * from ls-tree, untracked from ls-files -o, and the daemon's own blob hash of each tracked
 * file. No content is converted, so no filter, textconv or diff driver can run.
 * null when cwd is not inside a work tree. Throws DaemonGitError on anything else, including
 * git failing where a .git exists above cwd (a broken or refused repository is not "no repo").
 *
 * Differences from status: renames show as a delete and an add; submodules (gitlinks) are
 * not inspected; a file whose checkout is converted (CRLF, ident, a filter such as LFS)
 * reads as modified, because the daemon does not apply the conversion; a file over
 * HASH_CAP reads as modified without being read; once a call has hashed HASH_BUDGET bytes
 * every further uncached file reads as modified without being read.
 */
export function readWorkTree(
	cwd: string,
	opts: { collapseUntracked?: boolean; budget?: HashBudget } = {},
	source: Env = process.env,
): WorkTreeState | null {
	const probe = daemonGit(cwd, ["rev-parse", "--show-toplevel", "--show-object-format"], source);
	if (probe.status !== 0) {
		if (hasGitAbove(cwd)) throw new DaemonGitError("git could not read this repository");
		return null;
	}
	const [top, algo] = probe.stdout.split("\n");
	if (!top || !algo) throw new DaemonGitError("git rev-parse gave no top level");

	const head = new Map<string, string>(); // path -> "mode oid"
	const tree = daemonGit(top, ["ls-tree", "-r", "-z", "--full-tree", "HEAD"], source);
	if (tree.status === 0) {
		for (const rec of tree.stdout.split("\0")) {
			const tab = rec.indexOf("\t");
			if (tab < 0) continue;
			const [mode, , oid] = rec.slice(0, tab).split(" ");
			head.set(rec.slice(tab + 1), `${mode} ${oid}`);
		}
	} else if (daemonGit(top, ["rev-parse", "-q", "--verify", "HEAD"], source).status !== 1) {
		// Exit 1 is an unborn HEAD (empty tree); anything else is an error.
		throw new DaemonGitError("git ls-tree HEAD failed");
	}

	const staged = new Map<string, string>();
	const unstaged = new Map<string, string>();
	const seen = new Set<string>();
	const dirs = new Map<string, boolean>();
	const budget = opts.budget ?? { left: HASH_BUDGET };
	const index = gitOk(
		top,
		["ls-files", "-z", "--format=%(objectmode) %(objectname) %(stage) %(path)"],
		source,
	);
	for (const rec of index.split("\0")) {
		if (!rec) continue;
		const [mode, oid, stage] = rec.split(" ", 3);
		const p = rec.slice(mode.length + oid.length + stage.length + 3);
		if (stage !== "0") {
			// Unmerged: changed on both sides, whatever the content.
			staged.set(p, "M");
			unstaged.set(p, "M");
			seen.add(p);
			continue;
		}
		seen.add(p);
		const h = head.get(p);
		if (h === undefined) staged.set(p, "A");
		else if (h !== `${mode} ${oid}`) staged.set(p, "M");
		if (mode === "160000") continue; // a submodule: not inspected
		const wt = workTreeEntry(top, p, algo, dirs, budget);
		if (!wt) unstaged.set(p, "D");
		else if (wt.oid !== oid || wt.mode !== mode) unstaged.set(p, "M");
	}
	for (const p of head.keys()) if (!seen.has(p)) staged.set(p, "D");

	const untrackedArgs = ["ls-files", "-z", "-o", "--exclude-standard"];
	if (opts.collapseUntracked) untrackedArgs.push("--directory", "--no-empty-directory");
	const untracked = gitOk(top, untrackedArgs, source).split("\0").filter(Boolean);

	return { top, staged, unstaged, untracked };
}
