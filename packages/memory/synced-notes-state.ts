/**
 * What this computer remembers about `8gent memory sync` itself, beside the store (#148): when
 * notes were first copied here, and whether an erase still has to finish. No note text.
 */

import { Database } from "bun:sqlite";
import * as fs from "node:fs";
import * as path from "node:path";
import { defaultDbPath } from "./serve.js";
import { SYNCED_NOTE } from "./synced-note.js";

export interface SyncedNotesState {
	/** Milliseconds: no note was here before this. */
	since: number;
	/** Rows were deleted but the file was not yet rewritten without their text. */
	eraseUnfinished?: boolean;
}

const stateFile = (dbPath: string) => path.join(path.dirname(dbPath), "synced-notes.json");

/** Null: no note was ever synced here. Anything unreadable counts as "always was". */
export function readSyncedNotesState(dbPath = defaultDbPath()): SyncedNotesState | null {
	try {
		const s = JSON.parse(fs.readFileSync(stateFile(dbPath), "utf-8")) as SyncedNotesState;
		return Number.isFinite(s?.since) ? s : { since: 0 };
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code !== "ENOENT") return { since: 0 };
	}
	if (!fs.existsSync(dbPath)) return null;
	// Notes copied by the first build of sync, which kept no state file.
	try {
		const db = new Database(dbPath, { readonly: true });
		try {
			const row = db
				.query("SELECT MIN(created_at) AS since FROM memories WHERE source = ?")
				.get(SYNCED_NOTE) as { since: number | null };
			return row.since === null ? null : { since: row.since };
		} finally {
			db.close();
		}
	} catch (err) {
		return /no such table/.test(String(err)) ? null : { since: 0 };
	}
}

export function writeSyncedNotesState(dbPath: string, state: SyncedNotesState): void {
	fs.writeFileSync(stateFile(dbPath), JSON.stringify(state), { mode: 0o600 });
}

/**
 * For a saved conversation that does not say whether it read a note: it could have only if notes
 * were on this computer when it was last active. An unknown time counts as "yes".
 */
export function couldHaveReadSyncedNotes(lastActive?: number): boolean {
	const state = readSyncedNotesState();
	return state !== null && !(Number.isFinite(lastActive) && (lastActive as number) < state.since);
}
