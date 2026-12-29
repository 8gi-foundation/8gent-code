/**
 * For a git read 8gent makes by itself, outside the command sandbox, in a repository the model
 * can write to. Reading is not harmless there: git starts core.fsmonitor on `ls-files` and
 * gpg.program on `log`, and in a partial clone it fetches a missing object through whatever
 * address the repository names. With these, git starts no program and answers only from what is
 * on this computer.
 */

import { type SpawnSyncReturns, spawnSync } from "node:child_process";
import { resolveHome } from "./home";
import { outsideEnv, ownProgram } from "./outside-project";

/** Goes before the subcommand. */
export const GIT_READ_CONFIG: readonly string[] = [
	"-c",
	"core.fsmonitor=false",
	"-c",
	"core.hooksPath=/dev/null",
	"-c",
	"log.showSignature=false",
];

/** Goes over the environment. The empty protocol list also holds a git too old for the first one. */
export const GIT_READ_ENV = {
	GIT_NO_LAZY_FETCH: "1",
	GIT_ALLOW_PROTOCOL: "",
	GIT_OPTIONAL_LOCKS: "0",
	// Its messages are matched below.
	LC_ALL: "C",
} as const;

/** True when git lacked an object and answered without it: `ls-files` still exits 0 then. */
export const gitReadIncomplete = (stderr: string | null | undefined): boolean =>
	/^error: (could not|unable to) read/im.test(stderr ?? "");

/**
 * One such read, started without a shell. Not for `status`, for `diff` against the work tree or
 * for a command that writes: those can start a filter the repository names, and no switch turns
 * that off. Use readWorkTree (eight/harness/daemon-git.ts) or planToolGit (tool-git.ts) there.
 * Nor for reading the three settings above: it would answer with the switches.
 */
export function gitRead(
	dir: string,
	args: readonly string[],
	timeout = 2000,
): SpawnSyncReturns<string> {
	return spawnSync(ownProgram("git", dir), [...GIT_READ_CONFIG, "-C", dir, ...args], {
		encoding: "utf8",
		timeout,
		maxBuffer: 64 * 1024 * 1024,
		windowsHide: true,
		stdio: ["ignore", "pipe", "pipe"],
		env: { ...outsideEnv(dir), ...GIT_READ_ENV },
	});
}

/**
 * The password git keeps for an https host, or "". Asked from the home folder: a credential helper
 * is a program, and the one that answers has to be the person's own, not one a project names.
 */
export function savedGitPassword(host: string, home = resolveHome()): string {
	if (!/^[\w.:[\]-]+$/.test(host)) return "";
	const env: NodeJS.ProcessEnv = { ...outsideEnv(), GIT_TERMINAL_PROMPT: "0" };
	for (const k of ["GIT_DIR", "GIT_WORK_TREE", "GIT_COMMON_DIR"]) delete env[k];
	const r = spawnSync(ownProgram("git"), [...GIT_READ_CONFIG, "credential", "fill"], {
		cwd: home,
		encoding: "utf8",
		timeout: 3000,
		windowsHide: true,
		input: `protocol=https\nhost=${host}\n\n`,
		stdio: ["pipe", "pipe", "ignore"],
		env,
	});
	const line = (r.stdout ?? "").split("\n").find((l) => l.startsWith("password="));
	return line ? line.slice("password=".length).trim() : "";
}
