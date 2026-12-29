/**
 * Tool calls in a conversation that stays on this computer (#201): a voice note, a Table channel
 * without the operator's consent, or synced notes it has read (#224). ImportedNotesGate.mustStay.
 *
 * A tool listed here works on this computer only. Every other call could carry the person's words
 * out, so a person says yes to that exact call first, in every mode, Infinite included. Nobody to
 * ask means no. A new tool, an MCP tool and a plug's tool ask until they are listed.
 *
 * A tool that starts a program the project can choose is not listed: write_file can plant one. That
 * is why git_add and the lsp_* tools ask. git status and git diff run when the repository names no
 * program (eight/harness/held-git.ts), and git_branch is asked about when it names one that checks
 * signatures. git_log starts none whatever it names: its switches leave signatures unread.
 */

import { shownName } from "../core/shown-name";
import { opensNetworkSocket } from "./command-policy";
import { privateFilesUnder } from "./held-marks";
import { getPermissionManager } from "./index";

const LOCAL_TOOLS: ReadonlySet<string> = new Set([
	"read_file",
	"write_file",
	"edit_file",
	"delete_file",
	"list_files",
	"search_files",
	"get_outline",
	"get_symbol",
	"search_symbols",
	"get_project_outline",
	"locate",
	"update_plan",
	"git_log",
	"git_branch",
	"read_image",
	"read_pdf",
	"read_pdf_page",
	"search_pdf",
	"read_notebook",
	"notebook_edit_cell",
	"notebook_insert_cell",
	"notebook_delete_cell",
	"make_docx",
	"make_xlsx",
	"make_pptx",
	"film_craft",
	"use_skill",
	"deck_theme",
	"suggest_design",
	"query_design_system",
	"self_inspect",
	"self_tune",
	"self_append_context",
	"remember", // refused on its own in these conversations (rememberRefusal)
	"recall",
	"speak", // on-device voices only
	"write_notes",
	"read_terminal",
	"list_terminals",
	"check_agent",
	"list_agents",
	"background_status",
	"background_output",
	"background_wait",
	// Each item is asked about on its own.
	"batch",
	"run_batch",
]);

/** The exact call, as the person is shown it. Also the key that ties a yes to it. */
export function heldCallText(toolName: string, args: Record<string, unknown>): string {
	if (toolName === "web_search") return `web_search ${String(args.query)}`;
	if (toolName === "web_fetch") return `web_fetch ${String(args.url)}`;
	if (toolName === "mcp_call_tool")
		return `mcp_call_tool ${String(args.server)}/${String(args.tool)} ${json(args.args)}`;
	if (toolName === "run_command") return String(args.command);
	return `${toolName} ${json(args)}`;
}

function json(value: unknown): string {
	try {
		return JSON.stringify(value ?? {}) ?? "{}";
	} catch {
		return "[arguments that cannot be shown]";
	}
}

/** The command a call hands to a shell, or null when it is not a shell call. */
function shellText(toolName: string, args: Record<string, unknown>): string | null {
	if (toolName === "run_command" || toolName === "background_start") return String(args.command);
	if (toolName === "spawn_agent" && args.runtime === "shell") return String(args.task);
	return null;
}

/** Read-only here: no program a file can choose, no request to a server on this computer, no file written. */
const READ_HERE = { readHere: true } as const;

/** True when this call, made in `cwd`, works on this computer only. Anything unsure is false. */
export async function staysOnThisComputer(
	toolName: string,
	args: Record<string, unknown>,
	cwd: string = process.cwd(),
): Promise<boolean> {
	if (LOCAL_TOOLS.has(toolName)) return true;
	// With EIGHT_MCP_LEAN the list starts the servers first.
	if (toolName === "mcp_list_tools") return process.env.EIGHT_MCP_LEAN !== "1";
	const { heldGitIsSafe } = await import("../eight/harness/held-git");
	if (heldGitIsSafe(toolName, args, cwd)) return true;
	// An 8gent helper is held like its parent, and its own calls are asked about there.
	if (toolName === "spawn_agent") {
		if (args.runtime === undefined || args.runtime === "8gent") return true;
	}
	const command = shellText(toolName, args);
	if (command === null) return false;
	if (opensNetworkSocket(command)) return false;
	try {
		const { readOnlyAllowlist } = await import("../decide/allowlist");
		return readOnlyAllowlist(command, READ_HERE).verdict === "pass-without-model";
	} catch {
		return false;
	}
}

/** A commit carries files into git's history, which every later chat can read (#227). */
function commitWarning(toolName: string, args: Record<string, unknown>, cwd: string): string {
	const command = shellText(toolName, args) ?? "";
	if (toolName !== "git_commit" && !/\bgit\b[\s\S]*\bcommit\b/.test(command)) return "";
	const names = privateFilesUnder(cwd);
	const which = names.length
		? ` Private files in this project: ${names
				.slice(0, 5)
				.map((n) => `"${shownName(n)}"`)
				.join(", ")}${names.length > 5 ? ` and ${names.length - 5} more` : ""}.`
		: "";
	return ` It also makes a commit. If a file this chat wrote is in it, any chat can read that file from git's history from then on, whatever its model.${which}`;
}

/** Ask a person about this exact call. Null when they said yes, else what the model is told. */
export async function askHeldCall(
	toolName: string,
	args: Record<string, unknown>,
	cwd: string = process.cwd(),
): Promise<string | null> {
	const text = heldCallText(toolName, args);
	const yes = await getPermissionManager().askThisCall(
		"This can leave your computer",
		`This conversation holds a voice note, channel text or synced notes that stay on this computer. This call could send its words out.${commitWarning(toolName, args, cwd)}`,
		// A command is shown as it runs. Any other call is names and addresses, on one line.
		shellText(toolName, args) === null ? shownName(text) : text,
	);
	return yes ? null : heldCallUnasked(toolName);
}

/** What the model is told about a call nobody said yes to. */
export function heldCallUnasked(toolName: string): string {
	return `[PERMISSION DENIED] ${toolName} was not run: this conversation holds a voice note, channel text or synced notes that stay on this computer, and nobody said yes to this call. Nothing was sent. Do not retry it or try another way out; answer from what is on this computer.`;
}
