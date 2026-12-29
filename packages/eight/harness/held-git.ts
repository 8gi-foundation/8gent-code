/**
 * git status and git diff in a conversation that stays on this computer (#201). The model can write
 * the repository's settings, and a program they name would run with the network open. So here git
 * runs only when the repository names no program (planToolGit, as if there were no sandbox);
 * anything else is asked about like any other call.
 *
 * It is started synchronously on purpose: the settings are read just before git starts, and with
 * the event loop held no file tool of 8gent's can change them in between. The commands that run
 * without a question write no file either (READ_HERE in held-call.ts).
 */

import { spawnSync } from "node:child_process";
import { ownFile } from "../../core/outside-project";
import { type NoteReader, mustStay } from "../../memory/synced-note";
import { heldCallText, heldCallUnasked } from "../../permissions/held-call";
import { lookNow } from "../../permissions/held-files";
import {
	RunCommandSandboxRequired,
	wrapRunCommandArgv,
} from "../../permissions/run-command-sandbox";
import { type ToolGitPlan, planToolGit } from "./tool-git";

const TIMEOUT_MS = 10_000;
const READS =
	/^git (status|diff)((?: (?:-s|-b|-sb|--short|--branch|--porcelain|--staged|--cached|--stat|--name-only|--name-status))*)$/;

/** The plain git status or diff this call asks for, or null. */
function readArgs(toolName: string, args: Record<string, unknown>): string[] | null {
	if (toolName === "git_status") return ["status"];
	if (toolName === "git_diff") return args.staged ? ["diff", "--staged"] : ["diff"];
	const plain = toolName === "run_command" && READS.exec(String(args.command).trim());
	return plain ? plain[0].split(" ").slice(1) : null;
}

const strictPlan = (args: string[], cwd: string): ToolGitPlan =>
	planToolGit(args, cwd, process.env, false);

/** True when this call is a git status or diff that starts no program the repository names. */
export function heldGitIsSafe(
	toolName: string,
	args: Record<string, unknown>,
	cwd: string,
): boolean {
	const git = readArgs(toolName, args);
	return git !== null && !("refusal" in strictPlan(git, cwd));
}

/** Await before heldGit, which holds the event loop: the search for a missing private file does not. */
export async function lookForHeldGit(
	notes: NoteReader | undefined,
	toolName: string,
	args: Record<string, unknown>,
): Promise<void> {
	if (mustStay(notes) && readArgs(toolName, args)) await lookNow();
}

/**
 * The answer to a held conversation's git status or diff. Null when the call is another one, the
 * conversation is not held, or a person just said yes to it: then it runs the ordinary way.
 */
export function heldGit(
	notes: NoteReader | undefined,
	toolName: string,
	args: Record<string, unknown>,
	cwd: string,
): string | null {
	const git = mustStay(notes) ? readArgs(toolName, args) : null;
	if (!git || notes?.takeYes?.(heldCallText(toolName, args))) return null;
	const plan = strictPlan(git, cwd);
	if ("refusal" in plan) return heldCallUnasked(toolName);
	let argv: string[];
	try {
		argv = wrapRunCommandArgv(ownFile("git", cwd), plan.args);
	} catch (err) {
		if (err instanceof RunCommandSandboxRequired) return err.message;
		throw err;
	}
	const r = spawnSync(argv[0] as string, argv.slice(1), {
		cwd,
		env: plan.env,
		encoding: "utf8",
		timeout: TIMEOUT_MS,
		killSignal: "SIGKILL",
		maxBuffer: 4 * 1024 * 1024,
		stdio: ["ignore", "pipe", "pipe"],
	});
	const code = (r.error as NodeJS.ErrnoException | undefined)?.code;
	if (code === "ENOBUFS") return `${r.stdout}\n[cut off: the output is over 4 MB]`;
	if (code === "ETIMEDOUT") return `TIMEOUT after ${TIMEOUT_MS / 1000}s: git ${git[0]}`;
	if (r.error) return `Error: ${r.error.message}`;
	return r.status === 0 ? r.stdout.trim() : `Error (exit ${r.status}): ${r.stderr.trim()}`;
}
