/**
 * What every file tool passes before it writes (#210, #212): one check for both tool paths, on
 * where the write lands once links and letter case are resolved.
 *
 * - 8gent's own files (data-root-files.ts, the sandbox's list): refused.
 * - Anything inside a `.git` folder: the person is asked, with the path. A file there can name a
 *   program that git starts later. Nobody there means no.
 *
 * What a held chat writes is marked, and what it wrote is asked about before another chat reads it:
 * held-files.ts (#206).
 *
 * safePath and validatePath hold the same two rules underneath, so a new tool that is missing
 * from TARGETS is refused, not let through.
 */

import { AsyncLocalStorage } from "node:async_hooks";
import * as os from "node:os";
import * as path from "node:path";
import { shownName } from "../core/shown-name";
import { filmCraftWriteTargets } from "../core/write-targets";
import type { NoteReader } from "../memory/synced-note";
import { foldName } from "./data-root-files";
import { markIfHeld, withHeldFiles } from "./held-files";
import { askPerson } from "./mcp-gate";
import { validatePath } from "./path-guard";
import { resolveSafe } from "./src/workspace-boundary";
import { blockedToolMessage } from "./write-content-gate";

type Args = Record<string, unknown>;

/** Where each file tool writes. No tool moves, copies or deletes a file; one that did lists both ends. */
const TARGETS: Readonly<Record<string, (args: Args) => unknown[]>> = {
	write_file: (a) => [a.path],
	edit_file: (a) => [a.path],
	delete_file: (a) => [a.path],
	notebook_edit_cell: (a) => [a.path],
	notebook_insert_cell: (a) => [a.path],
	notebook_delete_cell: (a) => [a.path],
	browser_screenshot: (a) => [a.path],
	// Saved from where 8gent was started, not from the workspace.
	desktop_screenshot: (a) => [typeof a.path === "string" ? path.resolve(a.path) : undefined],
	speak: (a) => [a.out],
	render_video_deck: (a) => [a.out],
	make_docx: (a) => [a.out],
	make_xlsx: (a) => [a.out],
	make_pptx: (a) => [a.out],
	deck_theme: (a) => [a.action === "list" ? undefined : a.deck],
	film_craft: filmCraftWriteTargets,
};

/** The files these calls may write inside a .git folder: the person said yes to each. */
const saidYes = new AsyncLocalStorage<ReadonlySet<string>>();

function landsAt(named: string, workingDirectory: string): string {
	const p =
		named === "~" || named.startsWith("~/") ? path.join(os.homedir(), named.slice(1)) : named;
	return resolveSafe(p, workingDirectory);
}

/** True when a real path is a `.git` (a folder, or the file a worktree has) or lies inside one. */
function inGitFolder(real: string): boolean {
	return real.split(path.sep).some((part) => foldName(part) === ".git");
}

/**
 * What every file tool's write path passes last. Throws unless a write that lands inside a .git
 * folder was agreed to, and marks the file when the chat is held (#206). For safePath.
 */
export function assertWriteAgreed(named: string, workingDirectory: string): void {
	const real = landsAt(named, workingDirectory);
	if (inGitFolder(real) && !saidYes.getStore()?.has(real))
		throw new Error(`Path blocked: "${named}" is inside a .git folder, and nobody agreed to it.`);
	markIfHeld(named, workingDirectory);
}

/**
 * Run a tool call, or return why not. `run` is what the tool does; it is called once at most.
 * Text that is refused reads like every other blocked write.
 */
export async function withFileToolGate<T>(
	toolName: string,
	args: Args,
	workingDirectory: string,
	run: () => T | Promise<T>,
	notes?: NoteReader,
): Promise<T | string> {
	return withHeldFiles(toolName, args, workingDirectory, notes, () =>
		writeGate(toolName, args, workingDirectory, run),
	);
}

async function writeGate<T>(
	toolName: string,
	args: Args,
	workingDirectory: string,
	run: () => T | Promise<T>,
): Promise<T | string> {
	const targets = Object.hasOwn(TARGETS, toolName) ? TARGETS[toolName](args) : [];
	const agreed = new Set(saidYes.getStore());
	for (const named of targets) {
		if (typeof named !== "string" || !named.trim()) continue;
		const real = landsAt(named.trim(), workingDirectory);
		const guard = validatePath(real, workingDirectory, {}, "write");
		if (!guard.ok) return blockedToolMessage(toolName, true, named, `[path-guard] ${guard.reason}`);
		if (!inGitFolder(real) || agreed.has(real)) continue;
		const refusal = await askPerson(
			{
				action: "Write inside .git",
				command: `${toolName} ${shownName(real)}`,
				full: true,
				details: `${toolName} wants to write ${shownName(real)}. A file in a .git folder can make git start a program.`,
			},
			`[BLOCKED] ${toolName} did not run: ${real} is inside a .git folder, which needs the person's yes, and there is no one to ask. Nothing was written. Do not retry.`,
			`[PERMISSION DENIED] The person declined the write to ${real}. Nothing was written. Do not retry.`,
			`[BLOCKED] ${toolName} did not run: the card must show the whole path ${real} and it does not fit on this screen. Nothing was written.`,
		);
		if (refusal) return refusal;
		agreed.add(real);
	}
	return agreed.size ? saidYes.run(agreed, run) : run();
}
