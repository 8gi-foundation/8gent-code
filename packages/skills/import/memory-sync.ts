/**
 * `8gent memory sync` (#146): copies memory notes from other tools into 8gent's global memory.
 * One way and repeatable: a rerun adds nothing, an edited note updates, a note whose file is gone
 * is erased, and so is the old text of an edited one (#148). It opens only what the scanner listed
 * and never writes the import manifest, so skills keep loading live. Every write follows a typed yes.
 */

import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { resolveHome } from "../../core/home.js";
import { type OneYesOptions, askOneYesDetailed } from "../../core/one-yes.js";
import { MemoryTrustError, admitMemory, admitText } from "../../memory/admission.js";
import { purgeRows, rewriteFile } from "../../memory/purge.js";
import { defaultDbPath } from "../../memory/serve.js";
import { MemoryStore } from "../../memory/store.js";
import { SYNCED_NOTE } from "../../memory/synced-note.js";
import { readSyncedNotesState, writeSyncedNotesState } from "../../memory/synced-notes-state.js";
import { type SemanticMemory, generateId } from "../../memory/types.js";
import { scanOtherTools } from "./scan.js";

type StoredRow = { id: string; source_id: string; hash: string; hidden: number };

/**
 * Every copy sync made, those hidden by `8gent memory forget` included: their text is still in
 * the file. Read-only, so a dry run neither creates nor changes the store.
 */
function storedNotes(dbPath: string): StoredRow[] {
	if (!fs.existsSync(dbPath)) return [];
	const db = new Database(dbPath, { readonly: true });
	try {
		return db
			.query(
				"SELECT id, source_id, json_extract(data, '$.contentHash') AS hash, deleted_at IS NOT NULL AS hidden FROM memories WHERE source = ?",
			)
			.all(SYNCED_NOTE) as StoredRow[];
	} finally {
		db.close();
	}
}

/** The storable memory, or why the note is left out. Runs the store's own admission gate. */
function readNote(source: string): SemanticMemory | string {
	try {
		// A link can point at a file the scanner would have skipped by name.
		if (!fs.lstatSync(source).isFile()) return "a link, not a file";
		const raw = fs.readFileSync(source, "utf-8");
		const now = Date.now();
		const memory = admitMemory({
			...{ id: generateId("mem"), type: "semantic", scope: "global", category: "fact" },
			...{ key: path.basename(source, ".md"), value: admitText(raw), relatedKeys: [] },
			tags: ["imported", "private"], // "private" keeps it out of `8gent memory serve`
			...{ confidence: 0.6, evidenceCount: 1, importance: 0.5, decayFactor: 1, accessCount: 0 },
			...{ learnedAt: now, lastConfirmed: now, lastAccessed: now, createdAt: now, updatedAt: now },
			...{ version: 1, source: SYNCED_NOTE, sourceId: source },
			contentHash: createHash("sha256").update(raw).digest("hex"),
		} as SemanticMemory) as SemanticMemory;
		// A rerun looks the note up by its path, so admission must leave the path alone.
		return memory.sourceId === source ? memory : "its file name looks like a key";
	} catch (err) {
		if (err instanceof MemoryTrustError) return "holds a key, or reads as an order to a model";
		return "could not be read";
	}
}

type SyncIO = Partial<OneYesOptions> & { home?: string; dbPath?: string; say?: typeof console.log };

const SYNC_OFF =
	"`8gent memory sync` is off for now. Nothing was changed. `8gent memory sync --dry-run` shows what it would copy.";

const CHATS_KEEP_TEXT =
	"Chats that read these notes may still hold their text in saved history. Delete those chats to remove it.";

/**
 * The command. For now it only shows counts. Nothing here reads a setting, so nothing turns the
 * refusal off.
 */
export async function runMemorySync(dryRun: boolean, io: SyncIO = {}): Promise<number> {
	if (dryRun) return syncNotes(true, io);
	(io.say ?? console.log)(SYNC_OFF);
	return 1;
}

/**
 * The sync itself, called directly only by its tests while the command refuses. Shows counts by
 * project, never note text. Exit code 2: the answer was not yes.
 */
export async function syncNotes(dryRun: boolean, io: SyncIO = {}): Promise<number> {
	const { home = resolveHome(), dbPath = defaultDbPath(), say = console.log, ...ask } = io;
	const add: SemanticMemory[] = [];
	const update: { id: string; note: SemanticMemory }[] = [];
	const stored = storedNotes(dbPath);
	const live = new Map(stored.filter((r) => !r.hidden).map((r) => [r.source_id, r]));
	// Copies hidden earlier, by the first build of sync or `8gent memory forget`, are erased too.
	const hidden = stored.filter((r) => r.hidden);
	const counts = new Map<string, Record<string, number>>();
	const count = (source: string, what: string) => {
		const project = path.basename(path.dirname(source.replace(/[\\/]memory[\\/][^\\/]*$/, "/x")));
		const row = counts.get(project) ?? {};
		row[what] = (row[what] ?? 0) + 1;
		counts.set(project, row);
	};

	for (const item of scanOtherTools({ home }).tools.flatMap((t) => t.items)) {
		if (item.kind !== "memory") continue;
		const note = readNote(item.path);
		if (typeof note === "string") {
			// Any older copy stays in `live` and is removed: it no longer matches the file.
			say(`  Left out: ${item.path} (${note})`);
			continue;
		}
		const row = live.get(item.path);
		live.delete(item.path);
		if (!row) add.push(note);
		else if (row.hash !== note.contentHash) update.push({ id: row.id, note });
		count(item.path, !row ? "new" : row.hash !== note.contentHash ? "updated" : "unchanged");
	}
	for (const r of [...live.values(), ...hidden]) count(r.source_id, "removed");

	for (const [project, row] of counts) {
		const parts = Object.entries(row).map(([what, n]) => `${n} ${what}`);
		say(`  ${project}: ${parts.join(", ")}`);
	}
	const gone = [...live.values(), ...hidden].map((r) => r.id);
	const line = `${add.length} new, ${update.length} updated, ${gone.length} removed.`;
	say(line);
	// Never "removed" without this: sync does not touch saved chats (8GO ruling on #148).
	if (update.length + gone.length > 0) say(CHATS_KEEP_TEXT);
	const state = readSyncedNotesState(dbPath);
	if (add.length + update.length + gone.length === 0) {
		if (dryRun || !state?.eraseUnfinished) return 0;
		// Already agreed to: an earlier run deleted the rows but could not rewrite the file.
		const store = new MemoryStore(dbPath);
		try {
			return finishErase(store, dbPath, state.since, say) ? 0 : 1;
		} finally {
			store.close();
		}
	}
	const yes =
		!dryRun &&
		(await askOneYesDetailed(
			"Copy these into 8gent's memory on this computer? The original files stay as they are. [y/N]",
			{ label: "memory-sync", ...ask },
		));
	if (!yes || !yes.answer) {
		say("Nothing was changed.");
		return dryRun ? 0 : 2;
	}

	fs.mkdirSync(path.dirname(dbPath), { recursive: true, mode: 0o700 });
	const store = new MemoryStore(dbPath);
	try {
		const old = [...update.map((u) => u.id), ...gone];
		const since = state?.since ?? Date.now();
		const eraseUnfinished = old.length > 0 || state?.eraseUnfinished === true;
		// Written first: from here on, a saved chat that says nothing could have read a note.
		writeSyncedNotesState(dbPath, { since, eraseUnfinished });
		store.db.transaction(() => {
			if (old.length > 0) purgeRows(store.db, { ids: old });
			// An edited note is written as a new row, so no version of the old one is kept.
			for (const note of [...add, ...update.map((u) => u.note)]) store.write(note);
		})();
		if (eraseUnfinished && !finishErase(store, dbPath, since, say)) return 1;
	} finally {
		store.close();
	}
	say(`Synced: ${line}`);
	return 0;
}

/**
 * Rewrites the whole store without the deleted text. It costs a copy of the file, so it runs only
 * when something was erased. It cannot finish while another 8gent is reading the store.
 */
function finishErase(
	store: MemoryStore,
	dbPath: string,
	since: number,
	say: (line: string) => void,
): boolean {
	let done = false;
	try {
		done = rewriteFile(store.db);
	} catch {
		// locked, or no room for the copy
	}
	if (done) {
		writeSyncedNotesState(dbPath, { since });
		say(`Removed from 8gent's memory on this computer. ${CHATS_KEEP_TEXT}`);
	} else
		say(
			"The notes are up to date, but the old text could still be in the file: another 8gent has it open, or the disk is full. Close it and run `8gent memory sync` again to finish.",
		);
	return done;
}
