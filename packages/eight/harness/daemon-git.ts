/**
 * Git calls the daemon makes on its own (status, diff, rev-parse, reflog) in a workspace
 * the model can write to. Repository config is model-writable (`git config` through
 * run_command), so these calls must not let config run a program, and must not hand git
 * the daemon's environment (#93).
 *
 * Config keys that run a program during status, diff, log, rev-parse, reflog or
 * merge-base, and how each is closed:
 *   core.fsmonitor                   -c core.fsmonitor=false
 *   hooks (post-index-change fires   -c core.hooksPath=/dev/null
 *     when status rewrites the index)
 *   diff.external                    -c diff.external=
 *   core.pager, pager.<cmd>          -c core.pager=cat (stdout is a pipe, so none starts anyway)
 *   log.showSignature -> gpg.program -c log.showSignature=false
 *   filter.<d>.clean/smudge/process  blanked per driver found in config (driverOverrides)
 *   diff.<d>.textconv/command        blanked per driver found in config (driverOverrides)
 *   a submodule's own config          --ignore-submodules=dirty on status and diff
 *     (status recurses into it)         (a flag, because submodule.<name>.ignore beats config)
 * Checked and not reachable from these commands: core.sshCommand, core.gitProxy,
 * credential.helper, core.askPass, core.editor, sequence.editor, merge.<d>.driver,
 * core.alternateRefsCommand, uploadpack.packObjectsHook, protocol.ext, aliases.
 * Command-line -c beats every config file, includes and includeIf included.
 */

import { spawnSync } from "node:child_process";
import { buildChildEnv } from "./child-env";

type Env = Record<string, string | undefined>;

/** Prefix for every daemon-side git argv, before the subcommand. */
export const DAEMON_GIT_CONFIG: readonly string[] = [
	"-c",
	"core.fsmonitor=false",
	"-c",
	"core.hooksPath=/dev/null",
	"-c",
	"diff.external=",
	"-c",
	"core.pager=cat",
	"-c",
	"log.showSignature=false",
];

/** Pass to status and diff: a submodule's work tree is not read, so its config never runs. */
export const NO_SUBMODULE_WORKTREE = "--ignore-submodules=dirty";

/**
 * Environment for daemon-side git: the child-env allowlist, never the per-session
 * EIGHT_SHELL_ENV_PASS names (the daemon's own git needs no credential), never SSH_AUTH_SOCK.
 */
export function daemonGitEnv(source: Env = process.env): NodeJS.ProcessEnv {
	const env = buildChildEnv({ ...source, EIGHT_SHELL_ENV_PASS: undefined });
	for (const k of Object.keys(env)) if (k.toUpperCase() === "SSH_AUTH_SOCK") delete env[k];
	env.GIT_TERMINAL_PROMPT = "0";
	return env as NodeJS.ProcessEnv;
}

const DRIVER_KEYS = "^(filter|diff)\\..+\\.(clean|smudge|process|textconv|command)$";

/**
 * `-c <key>=` for every filter or diff driver command in the repo's config, so a
 * .gitattributes line cannot route status or diff through one. Reading config runs nothing.
 * Throws when a key cannot be overridden safely ("=" in the name), so the caller fails closed.
 */
export function driverOverrides(cwd: string, source: Env = process.env): string[] {
	const r = spawnSync(
		"git",
		[...DAEMON_GIT_CONFIG, "config", "-z", "--name-only", "--get-regexp", DRIVER_KEYS],
		{
			cwd,
			encoding: "utf8",
			timeout: 3000,
			env: daemonGitEnv(source),
			stdio: ["ignore", "pipe", "ignore"],
		},
	);
	if (r.error) throw r.error;
	// 1 = no such key.
	if (r.status === 1) return [];
	if (r.status !== 0) throw new Error("git config read failed");
	const out: string[] = [];
	for (const key of r.stdout.split("\0").filter(Boolean)) {
		if (key.includes("=")) throw new Error("git config key cannot be overridden");
		out.push("-c", `${key}=`);
	}
	return out;
}

/** Full argv after "git" for a call that reads work-tree content (status, diff). */
export function daemonGitArgv(
	cwd: string,
	args: readonly string[],
	source: Env = process.env,
): string[] {
	return [...DAEMON_GIT_CONFIG, ...driverOverrides(cwd, source), ...args];
}
