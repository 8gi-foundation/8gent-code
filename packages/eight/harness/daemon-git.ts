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
import { existsSync, lstatSync, readFileSync, readlinkSync } from "node:fs";
import * as path from "node:path";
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
		const r = spawnSync("git", [...DAEMON_GIT_CONFIG, "--version"], {
			encoding: "utf8",
			timeout: 3000,
			env: daemonGitEnv(source),
			stdio: ["ignore", "pipe", "ignore"],
		});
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
	const r = spawnSync("git", [...DAEMON_GIT_CONFIG, ...args], {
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

// Hash per file, reused while size, mtime, ctime and inode hold.
const hashCache = new Map<string, { sig: string; oid: string }>();

function workTreeOid(abs: string, algo: string): { mode: string; oid: string } | null {
	let st: ReturnType<typeof lstatSync>;
	try {
		st = lstatSync(abs);
	} catch {
		return null;
	}
	let mode: string;
	if (st.isSymbolicLink()) mode = "120000";
	else if (st.isFile())
		mode = st.mode & 0o100 ? "100755" : "100644"; // as git: owner x bit
	else return null;
	const sig = `${algo}:${st.size}:${st.mtimeMs}:${st.ctimeMs}:${st.ino}:${mode}`;
	const hit = hashCache.get(abs);
	if (hit?.sig === sig) return { mode, oid: hit.oid };
	const body = mode === "120000" ? Buffer.from(readlinkSync(abs)) : readFileSync(abs);
	const oid = createHash(algo === "sha256" ? "sha256" : "sha1")
		.update(`blob ${body.length}\0`)
		.update(body)
		.digest("hex");
	if (hashCache.size > 200_000) hashCache.clear();
	hashCache.set(abs, { sig, oid });
	return { mode, oid };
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
 * reads as modified, because the daemon does not apply the conversion.
 */
export function readWorkTree(
	cwd: string,
	opts: { collapseUntracked?: boolean } = {},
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
		const wt = workTreeOid(path.join(top, p), algo);
		if (!wt) unstaged.set(p, "D");
		else if (wt.oid !== oid || wt.mode !== mode) unstaged.set(p, "M");
	}
	for (const p of head.keys()) if (!seen.has(p)) staged.set(p, "D");

	const untrackedArgs = ["ls-files", "-z", "-o", "--exclude-standard"];
	if (opts.collapseUntracked) untrackedArgs.push("--directory", "--no-empty-directory");
	const untracked = gitOk(top, untrackedArgs, source).split("\0").filter(Boolean);

	return { top, staged, unstaged, untracked };
}
