/**
 * Every check a command passes before a shell runs it in the background: background_start and
 * spawn_agent's "shell" runtime. The answer is the one run_command gives for the same command, in the
 * caller's permission mode or, with none bound, the process's: with nobody there, what needs a yes is
 * not run. It judges only; the caller starts the command, under the same OS sandbox.
 *
 * run_command has more on top that only applies to it: a leading `cd`, a read-only chain, `open`.
 */

import { ToolG8 } from "./toolg8";

export type ShellStart = { refusal: string } | { refusal?: undefined; approved: boolean };

/**
 * The policy run_command is under (#3760): the workspace boundary, the push and secret rules, and the
 * check of each part of the line. Null when it may go on.
 */
export async function shellPolicyRefusal(
	command: string,
	cwd: string,
	agentId = "primary",
	terminal = false,
): Promise<string | null> {
	const { readPrefixesFor } = await import("../eight/read-chain");
	const { blockedToolMessage } = await import("./write-content-gate");
	const prefixes = readPrefixesFor(command);
	const policy = ToolG8.instance().gate(agentId, "run_command", {
		command,
		cwd,
		...(prefixes ? { allowedAbsolutePrefixes: prefixes } : {}),
	});
	if (!policy.allowed)
		return blockedToolMessage("run_command", false, undefined, policy.reason, policy.alternative);
	// A git in the line may start programs or hooks of this project: the question run_command has.
	const { typedGitRefusal } = await import("../eight/harness/tool-git");
	return typedGitRefusal(command, cwd, { terminal });
}

export async function shellStartGate(
	command: string,
	cwd: string,
	/** The name on the card. */
	card: string,
	agentId?: string,
): Promise<ShellStart> {
	// The same sanitizer as run_command, before anything asks a person (#3763).
	const { sanitizeShellCommand } = await import("./shell-sanitizer");
	const validation = sanitizeShellCommand(command);
	if (!validation.safe) return { refusal: `[BLOCKED] ${validation.reason}. Command: ${command}` };
	const { preSpawnRefusal } = await import("./pre-spawn-backstops");
	const backstop = preSpawnRefusal(command, cwd);
	if (backstop) return { refusal: backstop };
	// Judge git state against the directory the command runs in (#3748).
	const { withCommandDir } = await import("./command-policy");
	return withCommandDir(cwd, async () => {
		const { currentPermissionMode, planModeRefusal } = await import("./permission-mode");
		const mode = currentPermissionMode();
		if (mode === "plan") {
			const refusal = await planModeRefusal("run_command", { command });
			if (refusal) return { refusal };
		}
		const ruled = await shellPolicyRefusal(command, cwd, agentId);
		if (ruled) return { refusal: ruled };
		const asked = await commandYes(command, cwd, card);
		if (asked.refusal !== undefined) return asked;
		// The person's own rules file blocks even an approved command, as in run_command.
		const { defaultVetRulesPath, vetCommand } = await import("./vet-rules");
		const vet = vetCommand({
			command,
			dir: cwd,
			workingDirectory: cwd,
			rulesPath: process.env.EIGHT_VET_RULES ?? defaultVetRulesPath(),
		});
		if (vet.blocked) return { refusal: `[VET BLOCKED] ${vet.ruleId}: ${vet.reason}` };
		return asked;
	});
}

/**
 * The person's part of the check: what sends (send-gate.ts), the command policy, System One and the
 * one card. git_push and the gh tools ask here too, about the same command in words.
 */
export async function commandYes(command: string, cwd: string, card: string): Promise<ShellStart> {
	const { withCommandDir, commandDir } = await import("./command-policy");
	if (commandDir() !== cwd) return withCommandDir(cwd, () => commandYes(command, cwd, card));
	const { currentPermissionMode, guardedSkipsCard, systemOneEnvFor } = await import(
		"./permission-mode"
	);
	const mode = currentPermissionMode();
	const { commandSendStop } = await import("./send-gate");
	const stopped = commandSendStop(command);
	if (stopped) return { refusal: stopped };
	const { getPermissionManager, isCommandDangerous } = await import("./index");
	const pm = getPermissionManager();
	const check = pm.checkPermission(command, undefined, undefined, cwd);
	if (check === "denied")
		return { refusal: `[PERMISSION DENIED] Command blocked by security policy: ${command}` };
	const { systemOneGate } = await import("./system-one-gate");
	// The gate reads its flags (EIGHT_SYSTEM_ONE, judge settings) from this process, as run_command
	// does. A `$VAR` is still judged as the shell will see it: the boundary reads judgedShellEnv().
	const systemOne = await systemOneGate(command, systemOneEnvFor(mode), cwd);
	if (!systemOne.run) return { refusal: systemOne.message as string };
	const dangerous = isCommandDangerous(command);
	if (
		check === "ask" &&
		systemOne.humanApproved !== true &&
		!guardedSkipsCard(mode, systemOne, dangerous)
	) {
		const allowed = await pm.requestPermission(
			card,
			dangerous
				? "This command may modify system files or cause data loss."
				: "8gent wants to run a shell command in the background.",
			command,
			{ cwd },
		);
		if (!allowed) return { refusal: `[PERMISSION DENIED] User declined to execute: ${command}` };
	}
	return { approved: systemOne.humanApproved === true };
}
