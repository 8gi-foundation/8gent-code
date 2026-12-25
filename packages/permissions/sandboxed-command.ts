/**
 * The one way a shell command from model text is prepared for its shell (#160).
 *
 * run_command, background_start, spawn_agent's shell runtime and term_spawn all start what this
 * returns, so the kernel rules and their refusals are the same for each. The checks on the text
 * (sanitizer, backstops, cards) belong to the caller and run before this. Await lookNow() last.
 */

import { osReadSpec } from "./read-boundary";
import { osReadRefusal, runCommandSandboxRefusal, wrapRunCommand } from "./run-command-sandbox";

export type SandboxedCommand = { refusal: string } | { refusal?: undefined; command: string };

/**
 * `command` as a shell line that runs under the OS sandbox, or why it must not run. Where no
 * sandbox can be applied the line comes back unchanged and that is reported, or it is refused
 * when the person made the sandbox required. `approved`: a person said yes to this command on a
 * card, so the outside paths it names may be read.
 */
export function sandboxedCommand(
	command: string,
	opts: { cwd: string; project?: string; approved?: boolean },
): SandboxedCommand {
	const refusal = runCommandSandboxRefusal() ?? osReadRefusal();
	if (refusal) return { refusal };
	return { command: wrapRunCommand(command, osReadSpec(command, opts), opts) };
}
