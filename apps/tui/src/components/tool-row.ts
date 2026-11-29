/**
 * One compact row per tool call.
 *
 * The raw output dump is the noise: a tool call's result can be thousands of lines, and
 * the things worth seeing - did it work, on what, where, how long - are buried in it. So
 * the TUI shows a row.
 *
 * The gate is a TEST: the row must fit in 40 columns with a long path and a long error,
 * and it must never grow with the size of the error. A row that cannot fit in 40 columns
 * is not a compact row.
 *
 * Long paths are shortened from the LEFT, so the leaf - the part that identifies the file
 * - always survives. Truncating the tail would leave "…/some/other/file.ts" for every
 * call, which tells you nothing.
 */

export interface ToolRow {
	/** The tool that ran: read, run_command, edit, ... */
	tool: string;
	/** What it acted on: a path, a command, a pattern. */
	target: string;
	/** Where it ran: the working directory. */
	dir: string;
	/** Whether it worked. */
	ok: boolean;
	/** How long it took, in milliseconds. */
	ms: number;
	/** The failure message, when there was one. It is NOT shown in the row - a row that
	 *  grows with the error is not compact. The error is shown on demand. */
	error?: string;
}

/** The design gate: the row fits in this many columns. */
export const TOOL_ROW_WIDTH = 40;

const TOOL_MAX = 12;

/** Shorten from the left, keeping the tail - the part that identifies the thing. */
export function shortenForRow(text: string, max: number): string {
	if (max <= 0) return "";
	if (text.length <= max) return text;
	if (max === 1) return "…";
	return "…" + text.slice(text.length - (max - 1));
}

/** How long the call took, in the unit a person reads. */
export function formatDuration(ms: number): string {
	if (!Number.isFinite(ms) || ms < 0) return "?";
	if (ms < 1000) return `${Math.round(ms)}ms`;
	return `${(ms / 1000).toFixed(1)}s`;
}

export function formatToolRow(row: ToolRow): string {
	const tool = shortenForRow(row.tool, TOOL_MAX);
	const status = row.ok ? "ok" : "err";
	const time = formatDuration(row.ms);
	const head = `${tool} ${status} ${time} `;

	// Whatever is left goes to the target and then the directory. The target gets the
	// larger share because it says WHAT happened; the directory says where.
	const room = Math.max(0, TOOL_ROW_WIDTH - head.length - 1);
	const target = shortenForRow(row.target, Math.floor(room * 0.6));
	const dirRoom = Math.max(0, room - target.length - 1);
	const dir = shortenForRow(row.dir, dirRoom);

	return `${head}${target} ${dir}`.trimEnd();
}
