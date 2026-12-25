/**
 * Files written in a conversation that stays on this computer (#206). They may hold the words of a
 * voice note, a synced note or a private channel, so the hold goes with the file, not only with
 * the chat that wrote it.
 *
 * Every write such a chat makes with a file tool leaves a mark here, in 8gent's own protected
 * folder, never in the file. For any other chat a marked file is closed like a saved chat: the
 * file tools refuse it, and commands and git cannot read it (savedChatFiles in the sandbox). A
 * tool call that names one opens it:
 *
 * - the chat's model runs on this computer: the chat is held too, from then on;
 * - it does not: the person is asked once, about this file and this chat. A new write asks again.
 *
 * A command cannot rename or move a marked file, or a folder above one, in the same line that reads
 * it: the sandbox pins them (heldFiles in run-command-sandbox.ts).
 */

import { AsyncLocalStorage } from "node:async_hooks";
import * as path from "node:path";
import { isPathWithin } from "../core/path-within";
import { shownName } from "../core/shown-name";
import type { NoteReader } from "../memory/synced-note";
import {
	type Finds,
	type Mark,
	type Written,
	allMarks,
	isMarked,
	lookFor,
	markBeforeWrite,
	namesOf,
	noFinds,
	noteReplaced,
	settle,
} from "./held-marks";
import { realpathLoose, runCommandSandboxStatus } from "./run-command-sandbox";
import { resolveSafe } from "./src/workspace-boundary";

/** The private files, and every name of each. */
interface Names {
	marks: Mark[];
	names: string[][];
}

/** The tool call in flight: what it marked, where it runs, and what was looked up for it. */
interface Call {
	marked: Written[];
	root: string;
	/** What was found a moment ago, for the program that starts now. See lookNow. */
	look?: Finds;
	/** What the last program of this call was started with. */
	used?: Names;
	/** The private files that were left out, one by one. */
	left: Set<string>;
}

const _reader = new AsyncLocalStorage<NoteReader | undefined>();
const _call = new AsyncLocalStorage<Call>();
/** What the person agreed to send in each chat: path to mark. */
const agreed = new WeakMap<NoteReader, Map<string, string>>();

/** Run a turn, or a tool call, as this chat. */
export function runAsHeldReader<T>(reader: NoteReader | undefined, fn: () => T): T {
	return _reader.run(reader ?? _reader.getStore(), fn);
}

function withheldMarks(): Mark[] {
	const reader = _reader.getStore();
	if (reader?.staysHere) return [];
	const yes = reader && agreed.get(reader);
	return allMarks().filter((m) => yes?.get(m.path) !== m.at);
}

/** The marked files the chat in flight may not read, by every name. Outside a chat: all of them. */
export function withheldFiles(): string[] {
	const call = _call.getStore();
	const marks = withheldMarks();
	const names = namesOf(marks, call?.root, call ? (call.look ?? keep(call, noFinds())) : noFinds());
	if (call) call.used = { marks, names };
	return names.flat();
}

/**
 * What was found holds only for the program that starts in this same step. It is gone as soon as
 * anything waits, a card, a hook or a timer: a private file can come back meanwhile. A program that
 * starts later looks again, so an old answer cannot reach the sandbox.
 */
function keep(call: Call, look: Finds): Finds {
	call.look = look;
	setImmediate(() => {
		if (call.look === look) call.look = undefined;
	});
	return look;
}

/**
 * Await this last, right before a program starts: after every card and hook, with nothing that waits
 * in between. Without it the sandbox looks by itself, which holds up the other chats.
 */
export async function lookNow(): Promise<void> {
	const call = _call.getStore();
	const marks = call ? withheldMarks() : [];
	if (!call || !marks.length) return;
	const look = noFinds();
	await lookFor(marks, call.root, look);
	keep(call, look);
}

/** May 8gent hand this file to the chat in flight, when nobody was asked about it? */
export const isWithheld = (file: string): boolean => withheldCheck()(file);
/** The same for many files. It looks at each file itself, so nothing has to be searched for. */
export function withheldCheck(): (file: string) => boolean {
	const marks = withheldMarks();
	const left = _call.getStore()?.left;
	return (file) => {
		const real = marks.length ? realpathLoose(file) : "";
		const is = marks.some((m) => isMarked(m, real));
		if (is) left?.add(real);
		return is;
	};
}

/**
 * Called by every file tool before it writes `named`. In a chat that stays here the mark comes
 * first: if it cannot be saved, this throws and nothing is written.
 */
export function markIfHeld(named: string, workingDirectory: string): void {
	if (!_reader.getStore()?.mustStay) return;
	const written = markBeforeWrite(resolveSafe(named, workingDirectory));
	_call.getStore()?.marked.push(written);
}

/** The paths a call names in its arguments: `path`, `filePath`, `html`, `file.ts::symbol`. */
function namedPaths(args: Record<string, unknown>, workingDirectory: string): string[] {
	return Object.values(args)
		.filter((v): v is string => typeof v === "string" && v.length > 0 && v.length < 4096)
		.filter((v) => !/[\n\0]/.test(v))
		.flatMap((v) => [v, v.split("::")[0] as string])
		.map((v) => resolveSafe(v.trim(), workingDirectory));
}

/** The question names what the call does. A yes also opens the file to this chat, so it says that. */
function askedAbout(toolName: string): { title: string; question: string } {
	if (toolName === "delete_file")
		return { title: "Delete a private file", question: "Let it delete this file?" };
	if (/^(write_file|make_(docx|xlsx|pptx))$/.test(toolName))
		return {
			title: "Overwrite a private file",
			question: "Let it overwrite this file? This chat can then read it too.",
		};
	if (/edit|insert|delete/.test(toolName))
		return {
			title: "Change a private file",
			question: "Let it change this file, and send it what is in it?",
		};
	return { title: "Send a private file", question: "Send it this file?" };
}

/** Null when this chat may have the file from now on, else what the model is told. */
async function open(m: Mark, file: string, toolName: string): Promise<string | null> {
	const reader = _reader.getStore();
	if (reader?.holdHere?.()) return null;
	const { getPermissionManager } = await import("./index");
	const { title, question } = askedAbout(toolName);
	const yes = await getPermissionManager().askThisCall(
		title,
		`${shownName(file)} was written in a conversation that stays on this computer, so it may hold words from a voice note or a private note. This chat's model${reader?.sendsTo ? `, ${reader.sendsTo()},` : ""} does not run on this computer. ${question}`,
		`${toolName} ${shownName(file)}`,
	);
	if (!yes)
		return `[BLOCKED] ${toolName} did not run: ${file} was written in a conversation that stays on this computer, and nobody agreed to this. Do not retry, and do not read it another way.`;
	if (reader) {
		const all = agreed.get(reader) ?? new Map<string, string>();
		agreed.set(reader, all.set(m.path, m.at));
	}
	return null;
}

/** These answer from an index or a language server, which hold every file's names. */
const ANSWERS_FOR_MANY = /^(search_symbols|get_project_outline|locate|lsp_.*)$/;
/** These hand back what a command printed. */
const FROM_A_COMMAND = /^(run_command|background_output|background_wait|git_.*)$/;

/**
 * bwrap covers a private file with an empty one, so a command that reads it gets no error to tell
 * by. There every command's result names the files it could not read, tried or not.
 */
function readsAsEmpty(toolName: string): boolean {
	if (!FROM_A_COMMAND.test(toolName)) return false;
	const status = runCommandSandboxStatus();
	return status.applied && status.mechanism === "bwrap";
}

const LEFT_OUT = "were written in a conversation that stays on this computer and were left out";
const ASK_FOR_ONE = "read_file asks the person about one.";
function listed(files: readonly string[], root: string, more: readonly string[] = []): string {
	const names = files.slice(0, 5).map((f) => path.relative(root, f));
	if (files.length > 5) names.push(`${files.length - 5} more`);
	return [...names, ...more].join(", ");
}

/** Run a tool call with both halves of the rule: what it reads is asked about, what it writes is marked. */
export async function withHeldFiles<T>(
	toolName: string,
	args: Record<string, unknown>,
	workingDirectory: string,
	reader: NoteReader | undefined,
	run: () => T | Promise<T>,
): Promise<T | string> {
	const root = realpathLoose(workingDirectory);
	const call: Call = { marked: [], root, left: new Set() };
	return runAsHeldReader(reader, async () => {
		const closed = withheldMarks();
		if (closed.length) {
			noteReplaced(closed);
			const named = namedPaths(args, workingDirectory);
			for (const m of closed) {
				const file = named.find((n) => isMarked(m, n));
				const refusal = file && (await open(m, file, toolName));
				if (refusal) return refusal;
			}
		}
		let out: T;
		try {
			out = await _call.run(call, async () => run());
		} finally {
			for (const w of call.marked) settle(w);
		}
		if (!closed.length || typeof out !== "string") return out;
		if (toolName === "search_files" && call.left.size)
			return `${out}\n[private files: ${listed([...call.left], root)} ${LEFT_OUT}. ${ASK_FOR_ONE}]`;
		const empty = readsAsEmpty(toolName);
		const many = ANSWERS_FOR_MANY.test(toolName);
		const missed =
			(!!call.used || FROM_A_COMMAND.test(toolName)) &&
			/operation not permitted|permission denied/i.test(out);
		if (!many && !empty && !missed) return out;
		let seen = many ? undefined : call.used;
		if (!seen) {
			const now = withheldMarks();
			const look = noFinds();
			await lookFor(now, root, look);
			if (look.why && !many) return out; // Below is only a remark. An answer for many stops.
			seen = { marks: now, names: namesOf(now, root, look) };
		}
		const { marks, names: all } = seen;
		const command = String(args.command ?? "");
		const inside = (f: string) => isPathWithin(f, root, process.platform);
		const left = all.flatMap((names, i) =>
			names.filter(inside).map((file) => ({ mark: marks[i] as Mark, file })),
		);
		if (many) {
			for (const { mark, file } of left)
				if (out.includes(path.relative(root, file))) {
					const refusal = await open(mark, file, toolName);
					if (refusal) return refusal;
				}
			return out;
		}
		// The model may not know where a private file in another project is, so it is not named. A
		// command that holds its path is refused before it runs.
		const beside = all.flat().some((f) => !inside(f) && command.includes(path.basename(f)));
		const list = listed(
			left.map((l) => l.file),
			root,
			beside ? ["a private file outside this project"] : [],
		);
		if (!list) return out;
		const why = empty
			? "were written in a conversation that stays on this computer. A command here cannot read them: they look empty to it, and they are not"
			: LEFT_OUT;
		return `${out}\n[private files: ${list} ${why}. ${ASK_FOR_ONE}]`;
	});
}
