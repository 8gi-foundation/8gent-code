/**
 * `open` with one web link, from a chat on macOS (#199). The sandbox refuses `open`, because
 * LaunchServices starts the app outside. A link is common enough to ask about: 8gent shows the
 * person the whole link, in every mode, and on a yes opens it itself. Nobody to ask means no.
 * Every other use, a file included, stays refused, and nobody is asked for it.
 */

import { spawn } from "node:child_process";
import { systemProgram } from "../core/system-program";
import type { NoteReader } from "../memory/synced-note";
import { heldCallText } from "./held-call";
import { getPermissionManager } from "./index";
import { runCommandSandboxStatus } from "./run-command-sandbox";
import { defaultVetRulesPath, vetCommand } from "./vet-rules";

/** A person has to be able to read it. */
const MAX_LINK = 2000;
/** Characters that do not show, or that turn the text around them. */
const UNSEEN = /[\p{Default_Ignorable_Code_Point}\p{Cf}\u0080-\u009f\u2028\u2029\u2800]/u;

/** The one word after `open`, as the shell would read it, or undefined for anything less plain. */
function onlyWord(command: string): string | undefined {
	const m = /^\s*open\s+(?:'([^'\n]+)'|"([^"$`\\!\n]+)"|([\w./:@%+=,?#-]+))\s*$/.exec(command);
	return m?.[1] ?? m?.[2] ?? m?.[3];
}

/** The link an `open` command would open, when it is one a person can be asked about. */
export function openLink(command: string): string | undefined {
	const word = onlyWord(command);
	if (!word || !/^https?:\/\/[^/]/i.test(word) || UNSEEN.test(word)) return undefined;
	try {
		const url = new URL(word);
		// A name before an @ reads like the site, and the link goes to what follows it.
		if (url.username || url.password || url.href.length > MAX_LINK) return undefined;
		// The same characters, written as %E2%80%AE.
		const bytes = url.href.replace(/%([0-9a-f]{2})/gi, (_, h) =>
			String.fromCharCode(Number.parseInt(h, 16)),
		);
		if (UNSEEN.test(Buffer.from(bytes, "latin1").toString("utf8"))) return undefined;
		return /^[\x21-\x7e]+$/.test(word) && !word.includes("\\") ? word : url.href;
	} catch {
		return undefined;
	}
}

type Opener = (args: string[]) => Promise<{ ok: boolean; error: string }>;

const systemOpen: Opener = (args) =>
	new Promise((resolve) => {
		const child = spawn(systemProgram("open"), args, {
			cwd: "/",
			stdio: ["ignore", "ignore", "pipe"],
			timeout: 15_000,
		});
		let error = "";
		child.stderr.on("data", (d) => {
			error += String(d);
		});
		child.on("error", (err) => resolve({ ok: false, error: err.message }));
		child.on("close", (code) => resolve({ ok: code === 0, error: error.trim() }));
	});
let opener = systemOpen;
/** Tests: nothing may open on the machine they run on. No argument puts the real one back. */
export function _setOpenerForTests(fn: Opener = systemOpen): void {
	opener = fn;
}

export const OPEN_REFUSED =
	"[BLOCKED] open was not run. From a chat, open takes one plain http or https link, as a command of its own, and the person is asked each time. Do not try another way. For anything else, a file included, tell the person they can open it in their own terminal.";

/** Why the person's own rules refuse this command, or null. */
function ruledOut(command: string, where: { cwd: string; project: string }): string | null {
	if (getPermissionManager().checkPermission(command, undefined, undefined, where.cwd) === "denied")
		return `[PERMISSION DENIED] Command blocked by security policy: ${command}`;
	const vet = vetCommand({
		command,
		dir: where.cwd,
		workingDirectory: where.project,
		rulesPath: process.env.EIGHT_VET_RULES ?? defaultVetRulesPath(),
	});
	return vet.blocked ? `[VET BLOCKED] ${vet.ruleId}: ${vet.reason}` : null;
}

/**
 * The result of an `open` command, or null when `command` is not one, or no macOS sandbox applies
 * here (then `open` runs like any other command). Call it after the checks that can only refuse.
 */
export async function openOne(
	command: string,
	where: { cwd: string; project: string; notes?: NoteReader },
): Promise<string | null> {
	if (process.platform !== "darwin" || !/^\s*open(\s|$)/.test(command)) return null;
	if (!runCommandSandboxStatus().applied) return null;
	const link = openLink(command);
	if (!link) return OPEN_REFUSED;
	const refused = ruledOut(command, where);
	if (refused) return refused;

	// A conversation that stays on this computer asked about this exact command already (#201). That
	// counts when the command shows the very link that opens.
	const told = where.notes?.takeYes?.(heldCallText("run_command", { command })) === true;
	if (!(told && command.includes(link))) {
		const about = `Opens with your Mac's app for this link. The whole link goes to ${new URL(link).host}.${where.notes?.mustStay ? " This conversation holds words that stay on this computer, and a link can carry them out." : ""}`;
		if (!(await getPermissionManager().askThisCall("Open a web link", about, `open ${link}`)))
			return `[PERMISSION DENIED] open was not run: nobody said yes to opening ${link}. Do not retry this call or try another way.`;
	}
	// The hooks run before the last check, so nothing waits between that check and the open.
	const { getHookManager } = await import("../hooks");
	const run = { command, workingDirectory: where.cwd };
	await getHookManager().executeHooks("beforeCommand", run);
	const late = ruledOut(command, where);
	if (late) return late;
	// -u: a link stays a link, whatever files are named like it.
	const done = await opener(["-u", link]);
	getHookManager().executeHooks("afterCommand", { ...run, exitCode: done.ok ? 0 : 1 });
	return done.ok ? `Opened ${link}` : `Exit code 1:\nopen did not work: ${done.error}`;
}
