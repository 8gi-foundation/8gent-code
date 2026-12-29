/**
 * The marks behind held-files.ts: which files hold words from a chat that stays on this computer.
 *
 * A mark knows the file by its path and by the file itself (inode, disk and time of birth), and
 * either is enough. The path covers a file that is replaced: an editor's save, a git checkout. The
 * file covers a move, a renamed folder and a second name. A number that a later file got again has
 * another time of birth, so that file is not held. No mark is dropped because its path is gone:
 * only a person can retire one (private-files-command.ts, #227).
 */

import { execFile, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { ownProgram } from "../core/outside-project";
import { isPathWithin } from "../core/path-within";
import { trustedSecurityValue } from "../core/security-env";
import { shownName } from "../core/shown-name";
import { writeFileAtomic } from "./atomic-write";
import { foldName } from "./data-root-files";
import { protectedDataRoots, realpathLoose } from "./run-command-sandbox";

/** One small file per mark, so two chats marking at once cannot lose one. */
const HELD_FILES_DIR = "held-files";

interface FileId {
	ino: string;
	dev: string;
	/** Time of birth in ns, "" where the disk does not keep it. */
	birth: string;
}

export interface Mark {
	/** The real path it was written at. */
	path: string;
	/** Changes with every held write, so an earlier yes does not cover new words. */
	at: string;
	/** Every file that was at that path since. */
	ids?: FileId[];
}

/** How long a call waits for the search for a private file that is not where it was. */
const WAIT_MS = 20_000;
/** The same for a person's own command, which waits for nothing else. */
const LONG_WAIT_MS = 600_000;

/** What one tool call knows of the files it had to look for. */
export interface Finds {
	/** Inode to paths. */
	at: Map<string, string[]>;
	/** Why the search has no answer. */
	why?: string;
}
export const noFinds = (): Finds => ({ at: new Map() });

export const samePath = (a: string, b: string) =>
	isPathWithin(a, b, process.platform) && isPathWithin(b, a, process.platform);

const stat = (file: string) => {
	try {
		return fs.statSync(file, { throwIfNoEntry: false, bigint: true });
	} catch {
		return undefined;
	}
};

function fileId(file: string): { id: FileId; links: bigint } | undefined {
	const st = stat(file);
	if (!st?.isFile()) return undefined;
	const birth = st.birthtimeNs > 0n ? String(st.birthtimeNs) : "";
	return { id: { ino: String(st.ino), dev: String(st.dev), birth }, links: st.nlink };
}

/**
 * A disk can come back under another number after a restart, so a time of birth decides where there
 * is one. macOS lets a program change that time but does not give an inode number out twice.
 */
function sameFile(a: FileId, b: FileId): boolean {
	if (a.ino !== b.ino) return false;
	if (a.birth && b.birth && a.birth === b.birth) return true;
	return a.dev === b.dev && (process.platform === "darwin" || !a.birth || !b.birth);
}

/** What a file is now, to tell a write that happened from one that did not. */
export function look(file: string): string {
	const st = stat(file);
	return st ? `${st.ino} ${st.size} ${st.mtimeNs} ${st.ctimeNs}` : "";
}

const markFile = (root: string, real: string): string => {
	const key = process.platform === "linux" ? real : foldName(real);
	const name = createHash("sha256").update(key).digest("hex").slice(0, 32);
	return path.join(root, HELD_FILES_DIR, `${name}.json`);
};

const ownRoot = (): string => {
	const own = trustedSecurityValue("EIGHT_DATA_DIR");
	return own && path.isAbsolute(own) ? own : (protectedDataRoots()[0] as string);
};

function save(mark: Mark): void {
	const file = markFile(ownRoot(), mark.path);
	fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
	writeFileAtomic(file, JSON.stringify(mark));
}

function read(file: string): Mark | undefined {
	try {
		return JSON.parse(fs.readFileSync(file, "utf8")) as Mark;
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined;
		throw err; // which files are private is not known, so nothing is read
	}
}

export function allMarks(): Mark[] {
	return protectedDataRoots().flatMap((root) => {
		const dir = path.join(root, HELD_FILES_DIR);
		let names: string[];
		try {
			names = fs.readdirSync(dir);
		} catch (err) {
			if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
			throw err;
		}
		return names
			.filter((n) => n.endsWith(".json"))
			.map((n) => read(path.join(dir, n)))
			.filter((m): m is Mark => !!m);
	});
}

/** The marked files in this folder, as a person reads them. For a question, not for a check. */
export function privateFilesUnder(folder: string): string[] {
	const root = realpathLoose(folder);
	return allMarks()
		.map((m) => m.path)
		.filter((f) => isPathWithin(f, root, process.platform) && !!stat(f))
		.map((f) => path.relative(root, f))
		.sort();
}

/** One held write: the mark it left, and the file as it was before. */
export interface Written {
	mark: Mark;
	fresh: boolean;
	before: string;
	/** The file before, when no other name led to it. */
	alone?: FileId;
}

/**
 * Mark `real` before a write. A file with a second name gets a copy of its own first, so the new
 * words are not in the file the other name leads to.
 */
export function markBeforeWrite(real: string): Written {
	const old = read(markFile(ownRoot(), real));
	const was = fileId(real);
	const mark: Mark = {
		path: real,
		at: `${new Date().toISOString()} ${process.hrtime.bigint()}`,
		ids: old?.ids ?? [],
	};
	save(mark);
	if (was && was.links > 1n) {
		const own = path.join(path.dirname(real), `.${path.basename(real)}.${process.pid}.tmp`);
		try {
			fs.copyFileSync(real, own, fs.constants.COPYFILE_EXCL);
			fs.renameSync(own, real);
		} catch (err) {
			fs.rmSync(own, { force: true });
			throw err;
		}
	}
	const alone = was && was.links === 1n ? was.id : undefined;
	return { mark, fresh: !old, before: look(real), alone };
}

/**
 * After the call: note which file is there now, or take a new mark off a file the call did not
 * change. Another chat may have marked the file since; that mark is not ours to take off.
 */
export function settle({ mark, fresh, before, alone }: Written): void {
	const file = markFile(ownRoot(), mark.path);
	const now = read(file);
	if (!now) return;
	if (look(mark.path) === before) {
		if (fresh && now.at === mark.at) fs.rmSync(file, { force: true });
		return;
	}
	const is = fileId(mark.path);
	// The write put a new file in place of the only name of the old one: that one is gone.
	const gone = (id: FileId) => !!alone && !!is && !sameFile(alone, is.id) && sameFile(id, alone);
	const ids = (now.ids ?? []).filter((id) => !gone(id));
	if (is && !ids.some((id) => sameFile(id, is.id))) ids.push(is.id);
	save({ ...now, ids });
}

/** True when `file` is there and is the marked one, by its path or by the file itself. */
export function isMarked(mark: Mark, file: string): boolean {
	const is = fileId(file);
	if (!is) return false;
	return samePath(mark.path, file) || (mark.ids ?? []).some((id) => sameFile(id, is.id));
}

/** A file that took the place of a marked one is known from now on, wherever it goes. */
export function noteReplaced(marks: readonly Mark[]): void {
	strayIds(marks);
}

/** Per mark, the files it knows that are not at its path, or that have a second name. */
function strayIds(marks: readonly Mark[]): FileId[][] {
	return marks.map((mark) => {
		const is = fileId(mark.path);
		const ids = mark.ids ?? [];
		if (is && !ids.some((id) => sameFile(id, is.id))) {
			ids.push(is.id); // replaced outside 8gent: from now on this file is known too
			try {
				save({ ...mark, ids });
			} catch {} // the path still holds
		}
		return ids.filter((id) => !(is && is.links === 1n && sameFile(id, is.id)));
	});
}

/**
 * Every path a marked file has now: its own, and where it went or got a second name, as far as it
 * is under `root`. Commands and search are kept out by path, so they need these.
 */
export function namesOf(
	marks: readonly Mark[],
	root: string | undefined,
	finds: Finds,
): string[][] {
	const lost = strayIds(marks);
	find(lost.flat(), root, finds);
	return marks.map((mark, i) => {
		const names = fileId(mark.path) ? [mark.path] : [];
		for (const id of lost[i] as FileId[])
			for (const at of finds.at.get(id.ino) ?? [])
				if (!names.some((n) => samePath(n, at)) && isMarked(mark, at)) names.push(at);
		return names;
	});
}

/**
 * For a call that will need namesOf: search first, without holding up any other chat. Only what the
 * search found goes in `finds`. What macOS knows without one is asked again when it is used.
 */
export async function lookFor(
	marks: readonly Mark[],
	root: string,
	finds: Finds,
	waitMs: number = testing.waitMs ?? WAIT_MS,
): Promise<void> {
	const inos = toFind(strayIds(marks).flat(), noFinds());
	if (!inos.length) return;
	let timer: ReturnType<typeof setTimeout> | undefined;
	const late = new Promise<Answer>((resolve) => {
		timer = setTimeout(() => resolve({ why: tooLong(waitMs) }), waitMs);
	});
	note(inos, await Promise.race([search(inos, root, waitMs), late]), finds);
	clearTimeout(timer);
}

const tooLong = (ms: number) => `took longer than ${Math.round(ms / 1000)} seconds`;

/** Fill in what is known without a search. The numbers of the rest come back. */
function toFind(ids: readonly FileId[], finds: Finds): string[] {
	const rest = new Set<string>();
	for (const id of ids) {
		if (finds.at.has(id.ino)) continue;
		const at = byNumber(id);
		if (at) finds.at.set(id.ino, at);
		else rest.add(id.ino);
	}
	return process.platform === "win32" ? [] : [...rest];
}

function find(ids: readonly FileId[], root: string | undefined, finds: Finds): void {
	const inos = toFind(ids, finds);
	if (!inos.length || !root) return;
	// Nobody searched for this call. It searches here, which holds the other chats up meanwhile.
	if (!finds.why) note(inos, searchNow(inos, root), finds);
	if (!finds.why) return;
	// Which files are private here is not known, so the call stops.
	throw new Error(
		`8gent stopped this call. A private file was moved, replaced or deleted, and the search for it in "${shownName(root)}" ${finds.why}, so 8gent cannot tell which files here are private. Tell the person this. Commands in this project stop until one of these is done: put the file back where it was; or, if they deleted it, run \`8gent permissions private\` in "${shownName(root)}" in their own terminal; or open 8gent in a smaller project folder. You cannot do this for them.`,
	);
}

/** What a search printed, or why it has no answer. */
interface Answer {
	out?: string;
	why?: string;
}

function note(inos: readonly string[], { out = "", why }: Answer, finds: Finds): void {
	finds.why = why;
	if (why) return;
	for (const ino of inos) finds.at.set(ino, []);
	for (const at of out.split("\0").filter(Boolean)) finds.at.get(String(stat(at)?.ino))?.push(at);
}

/** Tests: another program than find, and a shorter wait. */
let testing: { tool?: string; waitMs?: number } = {};
export function _setSearchForTests(to: typeof testing = {}): void {
	testing = to;
}

const findTool = (): string =>
	testing.tool ?? ["/usr/bin/find", "/bin/find"].find((f) => fs.existsSync(f)) ?? ownProgram("find");
const findArgs = (inos: readonly string[], root: string): string[] => [
	root,
	"-xdev",
	"(",
	...inos.flatMap((ino) => ["-o", "-inum", ino]).slice(1),
	")",
	"-print0",
];
const MAX_OUT = 16 * 1024 * 1024;

function searchNow(inos: readonly string[], root: string): Answer {
	const limit = testing.waitMs ?? WAIT_MS;
	const r = spawnSync(findTool(), findArgs(inos, root), {
		encoding: "utf8",
		timeout: limit,
		maxBuffer: MAX_OUT,
	});
	// A folder that find may not open is closed to a command too, and makes it end with 1.
	// No answer at all is not safe.
	if (!r.error && r.status !== null) return { out: r.stdout };
	const code = (r.error as NodeJS.ErrnoException | undefined)?.code;
	return { why: code === "ETIMEDOUT" ? tooLong(limit) : `did not work (${code ?? r.signal})` };
}

/** The same, while other chats go on. */
function search(inos: readonly string[], root: string, limit: number): Promise<Answer> {
	return new Promise((resolve) => {
		const failed = (why: unknown) => resolve({ why: `did not work (${why})` });
		try {
			const child = execFile(
				findTool(),
				findArgs(inos, root),
				{ encoding: "utf8", timeout: limit, maxBuffer: MAX_OUT },
				(err, out) => {
					const e = err as (Error & { code?: unknown; killed?: boolean; signal?: string }) | null;
					if (!e || (typeof e.code === "number" && !e.killed && !e.signal)) resolve({ out });
					else if (e.killed) resolve({ why: tooLong(limit) });
					else failed(e.code ?? e.signal);
				},
			);
			// 8gent may end before the search does.
			child.unref();
			for (const s of [child.stdout, child.stderr]) (s as { unref?: () => void } | null)?.unref?.();
		} catch (err) {
			failed((err as NodeJS.ErrnoException).code);
		}
	});
}

/** A mark with a file that is not where it was. It can know more than one: a.md moved, then written again. */
export interface Stray {
	mark: Mark;
	/** Nothing is at its path now. */
	gone: boolean;
	/** The files that were not found, for a person to decide about. */
	lost: FileId[];
	/** Where the others are now. They stay private. */
	foundAt: string[];
}

/** 8gent looks for a file by its number, which it does not do on Windows. */
export const canLook = (): boolean => process.platform !== "win32";

/** The marks with a file that is not where it was. Looks under `root`, for as long as that takes. */
export async function strays(root: string): Promise<{ strays: Stray[]; why?: string }> {
	const away = allMarks()
		.map((mark) => ({
			mark,
			gone: !stat(mark.path),
			ids: (strayIds([mark])[0] ?? []).filter((id) => !isAt(id, mark.path)),
		}))
		.filter(({ gone, ids }) => gone || ids.length);
	const finds = noFinds();
	await lookFor(
		away.map((a) => a.mark),
		root,
		finds,
		LONG_WAIT_MS,
	);
	toFind(
		away.flatMap((a) => a.ids),
		finds,
	);
	return {
		why: finds.why,
		strays: away.map(({ mark, gone, ids }) => {
			const at = ids.map((id) => (finds.at.get(id.ino) ?? []).filter((f) => isAt(id, f)));
			return {
				mark,
				gone,
				lost: ids.filter((_, i) => !at[i]?.length),
				foundAt: [...new Set(at.flat())],
			};
		}),
	};
}

const isAt = (id: FileId, file: string): boolean => {
	const is = fileId(file);
	return !!is && sameFile(id, is.id);
};

/**
 * Drop what a mark knows about the files in `lost`. Only for a person's yes (#227). A file that was
 * found, or is at its path now, stays private. False when the mark or the path changed since the
 * question.
 */
export function retire({ mark, gone, lost }: Stray): boolean {
	let done = false;
	for (const root of protectedDataRoots()) {
		const file = markFile(root, mark.path);
		const now = read(file);
		if (!now) continue;
		if (now.at !== mark.at || gone !== !stat(mark.path)) return false;
		const ids = (now.ids ?? []).filter((id) => !lost.some((l) => sameFile(l, id)));
		if (gone && !ids.length) fs.rmSync(file, { force: true });
		else writeFileAtomic(file, JSON.stringify({ ...now, ids }));
		done = true;
	}
	return done;
}

/** macOS can open a file by its number. Undefined where that cannot answer for every name. */
function byNumber(id: FileId): string[] | undefined {
	if (process.platform !== "darwin") return undefined;
	const volume = `/.vol/${id.dev}`;
	if (!fs.existsSync(`${volume}/2`)) return undefined;
	try {
		const at = fs.realpathSync(`${volume}/${id.ino}`);
		return fileId(at)?.links === 1n ? [at] : undefined;
	} catch {
		return []; // no such file any more
	}
}
