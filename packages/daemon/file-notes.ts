/**
 * Cross-session file notes (#79). Two sessions in one folder: when one writes a
 * file another has read, the reader gets a short note at the start of its next
 * turn naming the writer and the lines added and removed. Notes only: the note
 * never carries file text, and nothing here blocks or slows the writer.
 */

import { constants, closeSync, fstatSync, openSync, readSync } from "node:fs";
import { resolve } from "node:path";

const READ_TOOLS: ReadonlySet<string> = new Set(["read_file"]);
const WRITE_TOOLS: ReadonlySet<string> = new Set(["write_file", "edit_file"]);
/** Larger files are noted without line counts, so a snapshot stays cheap on the daemon thread. */
export const SNAPSHOT_MAX_BYTES = 1024 * 1024;
/** Paths listed in one note; the rest are counted, so a mass edit cannot flood a turn. */
export const NOTE_MAX_PATHS = 20;

/** How every note starts. */
export const FILE_NOTE_PREFIX = "[file note]";

/**
 * A user message with its leading file note removed, keeping what the person typed (#143: a
 * phone is never shown Mac paths or other sessions' ids). A note ends at the first blank line,
 * which `take` guarantees by keeping every path on one line. Null when nothing but the note was there.
 */
export function stripFileNote(content: string): string | null {
	if (!content.startsWith(FILE_NOTE_PREFIX)) return content;
	const end = content.indexOf("\n\n");
	if (end < 0) return null;
	return content.slice(end + 2) || null;
}

interface Change {
	by: Set<string>;
	added: number;
	removed: number;
	/** False once any write to this path could not be counted. */
	counted: boolean;
}

/**
 * A file's lines, or null when they are not counted. Opened without following a
 * final symlink and without blocking (a FIFO returns at once), then only a
 * regular file under the cap is read, by fd, so a swap after the check is not read.
 */
function linesOf(path: string): string[] | null {
	let fd: number;
	try {
		fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
	} catch (err) {
		// A new file counts from empty; a symlink or unreadable path is not counted.
		return (err as NodeJS.ErrnoException).code === "ENOENT" ? [] : null;
	}
	try {
		const st = fstatSync(fd);
		if (!st.isFile() || st.size > SNAPSHOT_MAX_BYTES) return null;
		const buf = Buffer.alloc(st.size + 1);
		const n = readSync(fd, buf, 0, buf.length, 0);
		return n > st.size ? null : buf.toString("utf8", 0, n).split("\n"); // grew while read: not counted
	} catch {
		return null;
	} finally {
		closeSync(fd);
	}
}

/** Lines added and removed, compared as multisets (order-blind, cheap, no text kept). */
export function lineDelta(before: string[], after: string[]): { added: number; removed: number } {
	const left = new Map<string, number>();
	for (const l of before) left.set(l, (left.get(l) ?? 0) + 1);
	let added = 0;
	for (const l of after) {
		const n = left.get(l) ?? 0;
		if (n > 0) left.set(l, n - 1);
		else added++;
	}
	let removed = 0;
	for (const n of left.values()) removed += n;
	return { added, removed };
}

export class FileNotes {
	/** Absolute path to the sessions that have read (or written) it. */
	private readers = new Map<string, Set<string>>();
	/** A file's lines just before a watched write in flight (null: not counted), by session and tool call. Never sent. */
	private before = new Map<string, string[] | null>();
	/** Notes waiting for each session's next turn: path to change. */
	private pending = new Map<string, Map<string, Change>>();

	private pathOf(cwd: string, args: Record<string, unknown> | undefined): string | null {
		const p = args?.path;
		return typeof p === "string" && p ? resolve(cwd, p) : null;
	}

	/** True when another session has read this path, so a snapshot is worth taking. */
	private watched(path: string, sessionId: string): boolean {
		for (const id of this.readers.get(path) ?? []) if (id !== sessionId) return true;
		return false;
	}

	toolStart(
		sessionId: string,
		cwd: string,
		tool: string,
		args: Record<string, unknown>,
		callId: string,
	): void {
		if (!WRITE_TOOLS.has(tool)) return;
		const path = this.pathOf(cwd, args);
		if (path && this.watched(path, sessionId))
			this.before.set(`${sessionId}\0${callId}`, linesOf(path));
	}

	toolEnd(
		sessionId: string,
		cwd: string,
		tool: string,
		args: Record<string, unknown>,
		callId: string,
		ok: boolean,
	): void {
		const path = this.pathOf(cwd, args);
		const key = `${sessionId}\0${callId}`;
		const watched = this.before.has(key);
		const before = this.before.get(key) ?? null;
		this.before.delete(key);
		if (!path || !ok || !(READ_TOOLS.has(tool) || WRITE_TOOLS.has(tool))) return;
		const readers = this.readers.get(path) ?? new Set<string>();
		if (WRITE_TOOLS.has(tool) && watched) {
			const after = before ? linesOf(path) : null;
			const delta = before && after ? lineDelta(before, after) : null;
			for (const reader of readers) {
				if (reader === sessionId) continue;
				const notes = this.pending.get(reader) ?? new Map<string, Change>();
				const c = notes.get(path) ?? { by: new Set<string>(), added: 0, removed: 0, counted: true };
				c.by.add(sessionId);
				if (delta) {
					c.added += delta.added;
					c.removed += delta.removed;
				} else c.counted = false;
				notes.set(path, c);
				this.pending.set(reader, notes);
			}
		}
		// The writer has seen its own change, so later writes by others concern it too.
		readers.add(sessionId);
		this.readers.set(path, readers);
	}

	/** The note for a session's next turn, once, or null when nothing changed. */
	take(sessionId: string): string | null {
		const notes = this.pending.get(sessionId);
		this.pending.delete(sessionId);
		if (!notes?.size) return null;
		const lines = [...notes]
			.slice(0, NOTE_MAX_PATHS)
			.map(
				([path, c]) =>
					`- ${path.replace(/[\r\n]+/g, " ")}: changed by session ${[...c.by].join(", ")} (${c.counted ? `+${c.added} -${c.removed} lines` : "line counts not taken"})`,
			);
		if (notes.size > NOTE_MAX_PATHS) lines.push(`- and ${notes.size - NOTE_MAX_PATHS} more files`);
		return `${FILE_NOTE_PREFIX} Files you read were changed by another session since. Re-read before relying on them:\n${lines.join("\n")}`;
	}

	/** Drop pre-write snapshots a session still holds (a tool aborted before its end event). */
	endTurn(sessionId: string): void {
		for (const key of this.before.keys())
			if (key.startsWith(`${sessionId}\0`)) this.before.delete(key);
	}

	/** Drop everything held for a session that ended. */
	forget(sessionId: string): void {
		this.pending.delete(sessionId);
		for (const [path, ids] of this.readers) {
			ids.delete(sessionId);
			if (!ids.size) this.readers.delete(path);
		}
		this.endTurn(sessionId);
	}
}
