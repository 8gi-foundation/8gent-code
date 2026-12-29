/**
 * What a line typed into an open terminal session must pass (term_send, write_terminal).
 *
 * In a session that runs a shell, a finished line is a command: it meets the policy and the System
 * One check that term_spawn's own command met. In any other program it may be an answer or an edit,
 * so only a path outside the project is held back.
 * Where the OS sandbox is on, the session runs inside it.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { isPathWithin } from "../core/path-within";
import { commandArgvs } from "../permissions/always-blocked";
import { literalPaths } from "../permissions/read-boundary";
import { policyScratchDir } from "../permissions/session-scratch.js";
import { shellPolicyRefusal } from "../permissions/shell-start-gate";
import { checkCommandBoundary, resolveSafe } from "../permissions/src/workspace-boundary";

/** A shell, or a program that opens one. */
const OPENS_SHELL =
	/^-?(?:(?:ba|z|da|a|k|mk|c|tc|fi)?sh|pwsh|powershell|cmd|nu|script|screen|tmux|su|exec|explore|shell|develop|nix-shell)$/;

/** Does this session's command start a shell? A word that cannot be read here counts as one. */
export function runsShell(command: string): boolean {
	return command
		.split(/[\s'"=;&|()]+/)
		.some((w) => w.includes("$") || OPENS_SHELL.test(path.basename(w).replace(/\.exe$/i, "")));
}

/** An answer to a question, not a command. */
const ANSWER = /^(?:y|n|yes|no|q|\d{1,6})$/i;
export const isAnswer = (text: string): boolean => ANSWER.test(text.trim());

const MAX_FOLDERS = 64;
/** The folders a session's shell may be in, after the `cd`s typed into it. Kept until it ends. */
const folders = new Map<string, Set<string>>();
export const forgetFolders = (session: string): void => void folders.delete(session);

const project = () => process.env.EIGHT_WORKSPACE_ROOT || null;
const quoted = (p: string) => `'${p.replaceAll("'", "'\\''")}'`;

/** The folder words of every `cd` and `pushd` in the text; a bare `cd` is the home folder. */
function cdTargets(text: string): string[] {
	const out: string[] = [];
	for (const argv of commandArgvs(text)) {
		const at = argv.findIndex((w) => w !== "builtin" && w !== "command");
		const verb = argv[at];
		const to = argv.slice(at + 1).find((w) => !/^-[LPe@n]+$/.test(w) && w !== "--");
		if (verb === "cd") out.push(to ?? "~");
		else if (verb === "pushd" && to) out.push(to);
	}
	return out;
}

/**
 * The policy's answer for finished text typed into a shell, or null. It is judged from the project
 * folder, and from each folder a typed `cd` may have moved the shell to: a path that leaves the
 * project from any of them is refused.
 */
export async function typedCommandRefusal(
	session: string,
	text: string,
	cwd: string,
): Promise<string | null> {
	const ruled = await shellPolicyRefusal(text, cwd, undefined, true);
	if (ruled) return ruled;
	const root = project();
	if (!root) return null;
	const seen = folders.get(session) ?? new Set([cwd]);
	for (const dir of seen) {
		if (dir === cwd) continue;
		const moved = await shellPolicyRefusal(`cd ${quoted(dir)} && ${text}`, cwd, undefined, true);
		if (moved) return moved;
	}
	for (const to of cdTargets(text)) {
		if (to === "-") continue; // the folder before, which is one of these
		const home = process.env.HOME ?? "";
		const word = to.replace(/^~(?=\/|$)/, home);
		for (const dir of [...seen]) {
			const at = resolveSafe(word, dir);
			if (/[$`*?[{~]/.test(word) || !isPathWithin(at, resolveSafe(root, root), process.platform))
				return `[BLOCKED] cd ${to} leaves the project folder (${root}), or cannot be read as one folder inside it. The session stays where it is. Name a folder inside the project.`;
			seen.add(at);
		}
	}
	if (seen.size > MAX_FOLDERS) for (const d of seen) if (!fs.existsSync(d)) seen.delete(d);
	if (seen.size > MAX_FOLDERS)
		return "[BLOCKED] This session has moved through too many folders to check where the next line lands. End it with term_kill and start a new one.";
	folders.set(session, seen);
	return null;
}

/** A word such as `/help` or `/pattern`: a path only when its first folder exists. */
const looksReal = (p: string) =>
	!p.startsWith("/") || fs.existsSync(`/${p.split("/").filter(Boolean)[0] ?? ""}`);

/** The refusal when text for a program that is no shell names a path outside the project. */
export function outsidePathRefusal(text: string, cwd: string): string | null {
	const root = project();
	if (!root) return null;
	const scratch = policyScratchDir();
	const kept = [root, ...(scratch ? [scratch] : [])];
	const named = checkCommandBoundary(text, root, scratch ? [scratch] : [])
		.violations.filter((v) => v.resolved !== "<unresolved>")
		.map((v) => v.raw);
	const home = process.env.HOME ?? "";
	for (const p of literalPaths(text)) {
		const at = resolveSafe(p.replace(/^~(?=\/)/, home), cwd);
		if (at === "/dev/null") continue;
		if (!kept.some((k) => isPathWithin(at, resolveSafe(k, k), process.platform))) named.push(p);
	}
	const outside = named.find(looksReal);
	return outside
		? `[BLOCKED] The text names a path outside the project folder (${root}): ${outside}. Nothing was sent. Do not retry it another way; use a path inside the project.`
		: null;
}
