/**
 * What every tool that works the person's desktop passes before it acts: one check for both tool
 * paths. Plan mode means no. Then the `desktop_use` policy, then the person, with the whole call on
 * the card. Nobody there means no, and Infinite does not lift it: the desktop reaches every app the
 * person has open.
 *
 * A picture of the screen, the text on the clipboard and the names of the open windows may hold
 * anything. When the model does not run on this computer they would leave, so the person is asked and
 * the card says where they go. With a model on this computer they are taken as before.
 *
 * run_computer_task and desktop_act get no card of their own; each act inside them comes back through this check, or through desktop_act's own.
 */

import { askOnTerminal, inertLiteral, redactDesktopArgs } from "../computer/desktop-approval";
import { DESKTOP_POLICY_ACTION, desktopPolicyContext } from "../computer/desktop-policy";
import { forcedUnattended } from "../core/one-yes";
import type { NoteReader } from "../memory/synced-note";
import { SOMEWHERE } from "./imported-notes";
import { currentPermissionMode, planModeRefusal } from "./permission-mode";
import { ToolG8 } from "./toolg8";
import { hasTuiApprovalHandler, requestTuiApproval } from "./tui-approval-channel";
import type { PolicyActionType } from "./types";
import { blockedToolMessage } from "./write-content-gate";

/**
 * Closes a refusal given because nobody is present to approve (#326). The refusal stands;
 * this only says what to do next, so the turn does not end on a question no one will read.
 */
export const UNATTENDED_CARRY_ON =
	"Carry on with the steps that do not need this command, and do not get its effect another way. Do not ask the person, no one is here; in your final reply state what was not done and what was not verified.";

type Args = Record<string, unknown>;

export function isDesktopTool(toolName: string): boolean {
	return (
		toolName.startsWith("desktop_") ||
		toolName.startsWith("eyes_") ||
		toolName === "run_computer_task" ||
		// Leaving struggle mode only stops what the other handeyes_ tools started.
		(toolName.startsWith("handeyes_") && toolName !== "handeyes_exit_struggle_mode")
	);
}

/** Can anybody answer a card in this session? */
export function someoneToAsk(): boolean {
	return (
		hasTuiApprovalHandler() ||
		(process.stdin.isTTY === true && !process.env.EIGHT_HEADLESS && !forcedUnattended())
	);
}

const noOne = (toolName: string) =>
	`[BLOCKED] ${toolName} needs the person's approval and there is no one to ask in this session. Nothing was done. Do not retry this call. ${UNATTENDED_CARRY_ON}`;

/** What the person's desktop gives the model, by policy action. */
const LOOKS: Record<string, string> = {
	screenshot: "This picture of your screen leaves your computer",
	clipboard_get: "The text on your clipboard leaves your computer",
	window_list: "The names of your open windows leave your computer",
};

/** Where this session's words go, when not to a model on this computer. Unknown counts as gone. */
export const leavesTo = (notes: NoteReader | undefined): string | null =>
	notes?.leavesTo ? notes.leavesTo() : SOMEWHERE;

/** Null when this desktop call may run, else the refusal for the model. */
export async function desktopGate(
	toolName: string,
	args: Args,
	opts: {
		agentId?: string;
		cwd?: string;
		/** Names the model the result goes to when it is not on this computer; null when it is. */
		leavesTo?: () => string | null;
		/** The conversation that gets what this call sees. */
		notes?: NoteReader;
	} = {},
): Promise<string | null> {
	if (currentPermissionMode() === "plan") {
		const refusal = await planModeRefusal(toolName, args);
		if (refusal) return refusal;
	}
	const context = desktopPolicyContext(toolName, args);
	const policy = ToolG8.instance().gate(
		opts.agentId ?? "primary",
		DESKTOP_POLICY_ACTION as PolicyActionType,
		{ ...context, path: args.path as string, cwd: opts.cwd },
	);
	if (!policy.allowed && !policy.requiresApproval)
		return blockedToolMessage(toolName, false, undefined, policy.reason, policy.alternative);
	if (!policy.allowed) return askDesktop(toolName, args, policy.reason);
	// 8gent's own list of programs, and a dry run, touch nothing of the person's.
	const untouched =
		context.action === "safe_list" ||
		(context.action === "act_resolve" && !!process.env.EIGHT_DESKTOP_ACT_DRY);
	if (!untouched && !someoneToAsk()) return noOne(toolName);
	const look = LOOKS[context.action as string];
	if (!look) return null;
	const to = (opts.leavesTo ?? (() => SOMEWHERE))();
	const refusal =
		to === null ? null : await askDesktop(toolName, args, `${look}: it goes to ${to}.`);
	if (!refusal) opts.notes?.tookDesktop?.();
	return refusal;
}

/**
 * Ask the person about one desktop act. Null for yes, else the refusal. `details` may be logged, so
 * typed text is only its length there; the card shows the call in full (8SO, #4057).
 */
export async function askDesktop(
	toolName: string,
	args: Args,
	reason: string | undefined,
	shown: { action?: string; card?: string; details?: string } = {},
): Promise<string | null> {
	const why = reason ?? "This desktop action needs your approval.";
	const details =
		shown.details ?? `${why} Tool: ${toolName} ${JSON.stringify(redactDesktopArgs(args))}`;
	const card = shown.card ?? `${toolName} ${inertLiteral(args)}\n${why}`;
	if (!someoneToAsk()) return noOne(toolName);
	const approved = hasTuiApprovalHandler()
		? // `full`: the card is laid out whole or answered "unfit", never cut.
			(await requestTuiApproval({
				action: shown.action ?? "Desktop control",
				details,
				command: card,
				full: true,
			})) === true
		: await askOnTerminal(card);
	if (approved) return null;
	return `[PERMISSION DENIED] The person declined ${toolName}. Nothing was done. Do not retry this call.`;
}
