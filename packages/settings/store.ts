/**
 * 8gent Code - Settings Store
 *
 * Synchronous load/save for ~/.8gent/settings.json.
 *
 * - loadSettings(): deep-merges the user file with DEFAULT_SETTINGS so adding
 *   new fields stays backward compatible. Tolerates missing/corrupt files.
 * - saveSettings(): pretty-prints JSON, creates ~/.8gent/ on demand, never throws.
 *   Answers false when nothing was saved, and never replaces a file it cannot read.
 * - getSetting / setSetting: typed key-level helpers that round-trip through
 *   the file so concurrent processes see each other's changes.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { resolveHome } from "../core/home.js";
import { DEFAULT_SETTINGS } from "./defaults.js";
import {
	type IgnoredSetting,
	filterProjectSettings,
	getPath,
	readProjectSettingsFile,
	setPath,
} from "./project.js";
import type { Settings } from "./schema.js";

// Resolved on every call through resolveHome(), which honours EIGHT_HOME and
// $HOME. Bun fixes os.homedir() at process start, so it ignored the test
// preload's temp HOME and let tests touch the real settings file (#3391).
function settingsDir(): string {
	return path.join(resolveHome(), ".8gent");
}

function settingsFile(): string {
	return path.join(settingsDir(), "settings.json");
}

function ensureDir(): void {
	try {
		const dir = settingsDir();
		if (!fs.existsSync(dir)) {
			fs.mkdirSync(dir, { recursive: true });
		}
	} catch {
		// Best-effort. The write after this fails and answers false.
	}
}

/**
 * Recursively merge `user` over `defaults`, preserving the shape of `defaults`.
 * Arrays and primitives from `user` replace defaults wholesale. Plain objects
 * are merged key-by-key.
 */
function deepMerge<T>(defaults: T, user: unknown): T {
	if (user === null || user === undefined) return defaults;
	// A null default means "unset, any value". Consumers validate it (see retry.ts).
	if (defaults === null) return user as T;
	if (typeof defaults !== "object") {
		// Primitive or array — accept user value if its type matches the default.
		// Otherwise fall back to default to keep the shape valid.
		if (typeof user === typeof defaults) return user as T;
		return defaults;
	}
	if (Array.isArray(defaults)) {
		return Array.isArray(user) ? (user as T) : defaults;
	}
	const out: Record<string, unknown> = { ...(defaults as Record<string, unknown>) };
	if (typeof user === "object" && user !== null && !Array.isArray(user)) {
		const u = user as Record<string, unknown>;
		for (const key of Object.keys(out)) {
			if (key in u) {
				out[key] = deepMerge((defaults as Record<string, unknown>)[key], u[key]);
			}
		}
	}
	return out as T;
}

/**
 * Load ONLY the global file (~/.8gent/settings.json), deep-merged onto
 * DEFAULT_SETTINGS. Returns DEFAULT_SETTINGS if the file is missing,
 * unreadable, or corrupt. Writers start from this, never from loadSettings().
 */
export function loadGlobalSettings(): Settings {
	// The same reader every save starts from: were they to disagree about what can be
	// read, a save could write defaults over the person's own choices.
	const raw = readGlobalFile();
	if (!raw) return DEFAULT_SETTINGS;
	const merged = deepMerge(DEFAULT_SETTINGS, raw);
	// Force version to current - older files get implicitly upgraded.
	return { ...merged, version: DEFAULT_SETTINGS.version };
}

/** What the project file changed in the last load: the values to take back out on save. */
interface Overlay {
	path: string;
	projectValue: unknown;
	globalValue: unknown;
}
let lastOverlay: Overlay[] = [];

export interface SettingsReport {
	settings: Settings;
	/** The project file that was read, when there is one. */
	projectFile?: string;
	/** Keys the project file set that were applied (dotted paths). */
	applied: string[];
	/** Keys the project file set that are not allowed here, with the reason. */
	ignored: IgnoredSetting[];
}

/**
 * Global settings with <cwd>/.8gent/settings.json deep-merged over them, but
 * only through the allowlist in project.ts (a project file is repo content).
 * Also says what was applied and what was ignored.
 */
export function loadSettingsReport(cwd: string = process.cwd()): SettingsReport {
	const global = loadGlobalSettings();
	const read = readProjectSettingsFile(cwd, settingsFile());
	lastOverlay = [];
	if (!read) return { settings: global, applied: [], ignored: [] };
	if ("error" in read) {
		return {
			settings: global,
			projectFile: read.file,
			applied: [],
			ignored: [{ path: "(file)", reason: read.error }],
		};
	}
	const { accepted, ignored } = filterProjectSettings(read.parsed, global);
	const merged = structuredClone(global) as unknown as Record<string, unknown>;
	for (const [dotted, value] of Object.entries(accepted)) {
		lastOverlay.push({ path: dotted, projectValue: value, globalValue: getPath(global, dotted) });
		setPath(merged, dotted, value);
	}
	return {
		settings: merged as unknown as Settings,
		projectFile: read.file,
		applied: Object.keys(accepted),
		ignored,
	};
}

const reported = new Set<string>();

/** One stderr line per ignored key per project file per process. */
function reportIgnored(file: string, ignored: IgnoredSetting[]): void {
	for (const ig of ignored) {
		const key = `${file}\u0000${ig.path}`;
		if (reported.has(key)) continue;
		reported.add(key);
		try {
			process.stderr.write(`[settings] ignored ${ig.path} in ${file}: ${ig.reason}\n`);
		} catch {}
	}
}

/**
 * The settings in force: global, with the allowlisted keys of
 * <cwd>/.8gent/settings.json over them. Anything else in the project file is
 * ignored and reported once on stderr. Never throws.
 */
export function loadSettings(cwd: string = process.cwd()): Settings {
	try {
		const r = loadSettingsReport(cwd);
		if (r.projectFile && r.ignored.length > 0) reportIgnored(r.projectFile, r.ignored);
		return r.settings;
	} catch {
		return DEFAULT_SETTINGS;
	}
}

/**
 * Persist settings to the GLOBAL file. Never throws; false when nothing was saved. A file
 * that cannot be read is never written over, and what this version does not know in it
 * (routing, postMessage, a later version's keys) stays as it is (8gent-code#295). A value
 * the project file supplied and the caller did not change is written back as the global
 * value, so opening /settings in a repo never copies that repo's overrides into the
 * user's own file.
 */
export function saveSettings(s: Settings): boolean {
	const raw = readGlobalFile();
	if (!raw) return false;
	let out = s;
	if (lastOverlay.length > 0) {
		const clone = structuredClone(s) as unknown as Record<string, unknown>;
		for (const o of lastOverlay) {
			if (JSON.stringify(getPath(s, o.path)) === JSON.stringify(o.projectValue)) {
				setPath(clone, o.path, o.globalValue);
			}
		}
		out = clone as unknown as Settings;
	}
	return writeGlobalFile(layerOver(DEFAULT_SETTINGS, raw, out) as Record<string, unknown>);
}

const isObject = (v: unknown): v is Record<string, unknown> =>
	typeof v === "object" && v !== null && !Array.isArray(v);

/** `next` over `raw`. Where the defaults hold an object, keys only `raw` has are kept. */
function layerOver(defaults: unknown, raw: unknown, next: unknown): unknown {
	if (!isObject(defaults) || !isObject(raw) || !isObject(next)) return next;
	const out: Record<string, unknown> = { ...raw };
	for (const key of Object.keys(next)) out[key] = layerOver(defaults[key], raw[key], next[key]);
	return out;
}

/**
 * Write the global file: through a link to the file behind it, with that file's own mode.
 * The half-saved file is made in 8gent's own folder, which a sandboxed command cannot write
 * to, and never beside a linked file, where one could plant or swap it.
 */
function writeGlobalFile(content: Record<string, unknown>): boolean {
	try {
		ensureDir();
		const file = settingsFile();
		const exists = fs.existsSync(file);
		const target = exists ? fs.realpathSync(file) : file;
		const mode = exists ? fs.statSync(target).mode & 0o777 : 0o600;
		const tmp = `${file}.${process.pid}.tmp`;
		// Never through something already under this name: it is removed, and the file made new.
		fs.rmSync(tmp, { force: true });
		fs.writeFileSync(tmp, `${JSON.stringify(content, null, 2)}\n`, { mode, flag: "wx" });
		try {
			fs.renameSync(tmp, target);
		} catch (e) {
			// The linked file is on another drive: copy over it, then remove ours.
			if ((e as NodeJS.ErrnoException)?.code !== "EXDEV") throw e;
			fs.copyFileSync(tmp, target);
			fs.rmSync(tmp, { force: true });
		}
		return true;
	} catch {
		return false;
	}
}

/** Read a single top-level key (project overrides applied). */
export function getSetting<K extends keyof Settings>(key: K): Settings[K] {
	return loadSettings()[key];
}

/**
 * The global file as the person has it: {} when there is none, null when it cannot be read.
 * A link whose file is away (a drive not connected) is not "none": it cannot be read.
 */
function readGlobalFile(): Record<string, unknown> | null {
	const file = settingsFile();
	try {
		// Windows Notepad puts a byte order mark in front.
		const raw = JSON.parse(fs.readFileSync(file, "utf-8").replace(/^\uFEFF/, "")) as unknown;
		return isObject(raw) ? raw : null;
	} catch (e) {
		const none = (e as NodeJS.ErrnoException)?.code === "ENOENT";
		return none && !fs.lstatSync(file, { throwIfNoEntry: false }) ? {} : null;
	}
}

/**
 * Save one value of the global file, by path, and leave everything else in it as it is,
 * also keys this version does not know. A file that cannot be read is never written over:
 * the answer is then false (8gent-code#293).
 */
export function setSettingAt(dotted: string, value: unknown): boolean {
	const raw = readGlobalFile();
	if (!raw) return false;
	setPath(raw, dotted, value);
	return writeGlobalFile(raw);
}

/** Update a single top-level key and persist it to the global file, unless that cannot be read. */
export function setSetting<K extends keyof Settings>(key: K, value: Settings[K]): boolean {
	return saveSettings({ ...loadGlobalSettings(), [key]: value });
}

/** False when there is a settings file and it cannot be read, so nothing will be saved in it. */
export function settingsFileIsReadable(): boolean {
	return readGlobalFile() !== null;
}

/**
 * Why the last save did not happen, for the person. It never advises removing the file:
 * without it the local-only choice is gone.
 */
export function settingsNotSavedLine(): string {
	return settingsFileIsReadable()
		? "~/.8gent/settings.json could not be saved. Your last change is not kept."
		: "~/.8gent/settings.json could not be read, so your choices are not saved. Fix the file, then start 8gent again.";
}

/** Absolute path to the settings file (for debugging / display). */
export function getSettingsFilePath(): string {
	return settingsFile();
}
