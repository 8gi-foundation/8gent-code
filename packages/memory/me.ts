/**
 * ME profile folder (#4708, slice 1).
 *
 * `~/.8gent/me/` (override: EIGHT_ME_DIR) holds one fact per markdown file plus
 * `ME.md`, the index. The folder is the truth: plain files the person owns,
 * readable and editable by hand. Behind EIGHT_ME=1, default off.
 *
 * Fact file shape:
 *   ---
 *   name: repo-truth
 *   description: which repo is the source of truth
 *   metadata:
 *     type: user          (user | feedback | project | reference)
 *   ---
 *   body text
 *
 * Index line shape (ME.md): `- [Title](file.md) - hook`
 *
 * Founder's map (8gi-ops#419): type `term` is a business word, the body its
 * definition, with optional `synonyms`, `lives_in` (where its number lives),
 * `built_from` and `source` lines. The 8gent writes only to `proposed/`, which
 * loadMe never reads; `/me confirm` moves a proposal into the map and appends
 * the prior text to `history.jsonl`; `/me undo` restores it.
 *
 * Deterministic: matching is token overlap, ordering is score then name.
 * No embeddings, no network, no second store.
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { estimateTokens } from "./types.js";

type Env = Record<string, string | undefined>;

export const ME_TYPES = ["user", "feedback", "project", "reference", "term"] as const;
export type MeType = (typeof ME_TYPES)[number];

export interface MeFact {
	name: string;
	description: string;
	type: MeType;
	body: string;
	/** File name inside the folder, e.g. `repo-truth.md`. */
	file: string;
	/** Term fields: other words for it, where its number lives, what it is built from, who said it. */
	synonyms?: string;
	lives_in?: string;
	built_from?: string;
	source?: string;
}

const TERM_FIELDS = ["synonyms", "lives_in", "built_from", "source"] as const;
export const PROPOSED_DIR = "proposed";
const HISTORY_FILE = "history.jsonl";

export interface Me {
	dir: string;
	index: string;
	facts: MeFact[];
}

const INDEX_FILE = "ME.md";
const CLAUDE_INDEX_FILE = "MEMORY.md";

export function meEnabled(env: Env = process.env): boolean {
	return env.EIGHT_ME === "1";
}

export function meDir(env: Env = process.env): string {
	// A relative EIGHT_ME_DIR is under home, as path-guard resolves it, so the guard and the
	// loader always name the same folder (8SO F5 on #83).
	return env.EIGHT_ME_DIR
		? path.resolve(os.homedir(), env.EIGHT_ME_DIR)
		: path.join(os.homedir(), ".8gent", "me");
}

/** Parse one fact file. Returns null when the frontmatter shape is missing. */
export function parseFact(file: string, text: string): MeFact | null {
	const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(text);
	if (!m) return null;
	let name = "";
	let description = "";
	let type = "";
	const extra: Partial<Record<(typeof TERM_FIELDS)[number], string>> = {};
	for (const raw of m[1].split(/\r?\n/)) {
		const kv = /^\s*([A-Za-z_]+):\s*(.*)$/.exec(raw);
		if (!kv) continue;
		const value = kv[2].trim().replace(/^["'](.*)["']$/, "$1");
		if (kv[1] === "name") name = value;
		else if (kv[1] === "description") description = value;
		else if (kv[1] === "type") type = value;
		else if ((TERM_FIELDS as readonly string[]).includes(kv[1]) && value)
			extra[kv[1] as (typeof TERM_FIELDS)[number]] = value;
	}
	if (!name || !(ME_TYPES as readonly string[]).includes(type)) return null;
	return { name, description, type: type as MeType, body: m[2].trim(), file, ...extra };
}

/** Regular files only: lstat, so a symlink is never followed. */
function readIfFile(p: string): string | null {
	try {
		return fs.lstatSync(p).isFile() ? fs.readFileSync(p, "utf8") : null;
	} catch {
		return null;
	}
}

/** Load the folder. A missing folder is an empty profile, never an error. */
export function loadMe(dir: string): Me {
	const index = readIfFile(path.join(dir, INDEX_FILE)) ?? "";
	const facts: MeFact[] = [];
	let entries: string[] = [];
	try {
		entries = fs.readdirSync(dir).sort();
	} catch {
		return { dir, index, facts };
	}
	for (const f of entries) {
		if (!f.endsWith(".md") || f === INDEX_FILE || f === CLAUDE_INDEX_FILE) continue;
		const text = readIfFile(path.join(dir, f));
		if (text === null) continue;
		const fact = parseFact(f, text);
		if (fact) facts.push(fact);
	}
	facts.sort((a, b) => a.name.localeCompare(b.name));
	return { dir, index, facts };
}

const STOP = new Set([
	"the",
	"and",
	"for",
	"are",
	"but",
	"not",
	"you",
	"your",
	"with",
	"this",
	"that",
	"from",
	"have",
	"what",
	"which",
	"when",
	"where",
	"how",
	"why",
	"can",
	"could",
	"would",
	"should",
	"about",
	"into",
	"just",
	"its",
	"was",
	"were",
	"will",
	"all",
]);

function tokens(text: string): Set<string> {
	const out = new Set<string>();
	for (const w of text.toLowerCase().split(/[^a-z0-9]+/)) {
		// A trailing s is dropped on both sides, so "clients" finds a term that says "client".
		if (w.length >= 3 && !STOP.has(w)) out.add(w.length > 3 ? w.replace(/s$/, "") : w);
	}
	return out;
}

/** Number of distinct query words found in the fact's name, description, body or synonyms. */
export function scoreFact(fact: MeFact, query: Set<string>): number {
	const have = tokens(`${fact.name} ${fact.description} ${fact.body} ${fact.synonyms ?? ""}`);
	let n = 0;
	for (const q of query) if (have.has(q)) n++;
	return n;
}

/**
 * The ME.md index verbatim, then the bodies of facts matching the query,
 * best score first (ties by name), trimmed to maxTokens.
 */
export function buildMeContext(me: Me, query?: string, maxTokens = 1500): string {
	const parts: string[] = [];
	if (me.index.trim()) parts.push(me.index.trim());
	const q = tokens(query ?? "");
	if (q.size > 0) {
		const ranked = me.facts
			.map((f) => ({ f, s: scoreFact(f, q) }))
			.filter((x) => x.s > 0)
			.sort((a, b) => b.s - a.s || a.f.name.localeCompare(b.f.name));
		for (const { f } of ranked) parts.push(renderFact(f));
	}
	const out = parts.join("\n\n");
	if (estimateTokens(out) <= maxTokens) return out;
	return out.slice(0, Math.max(0, maxTokens * 4));
}

/** A term shows its other words and pointers; history never reaches the prompt. */
function renderFact(f: MeFact): string {
	if (f.type !== "term") return `### ${f.name}\n${f.body}`;
	const lines = [`### ${f.name}${f.synonyms ? ` (also: ${f.synonyms})` : ""}`, f.body];
	if (f.lives_in) lines.push(`Lives in: ${f.lives_in}`);
	if (f.built_from) lines.push(`Built from: ${f.built_from}`);
	return lines.join("\n");
}

/** The `## ME` block for one turn, or null when the flag is off or the folder is empty. */
export function meBlockForTurn(query: string, env: Env = process.env): string | null {
	if (!meEnabled(env)) return null;
	const body = buildMeContext(loadMe(meDir(env)), query);
	return body ? `## ME\n${body}` : null;
}

export function slugify(text: string): string {
	const s = text
		.toLowerCase()
		.split(/[^a-z0-9]+/)
		.filter(Boolean)
		.slice(0, 6)
		.join("-")
		.slice(0, 48)
		.replace(/-+$/, "");
	return s || "note";
}

function oneLine(s: string): string {
	return s.replace(/\s+/g, " ").trim();
}

function appendIndexLine(dir: string, line: string): void {
	const p = path.join(dir, INDEX_FILE);
	if (fs.lstatSync(p, { throwIfNoEntry: false })?.isSymbolicLink()) {
		throw new Error(
			`${INDEX_FILE} is a link to a file somewhere else, so 8gent did not change it.`,
		);
	}
	const cur = readIfFile(p) ?? "";
	const sep = cur === "" || cur.endsWith("\n") ? "" : "\n";
	fs.writeFileSync(p, `${cur}${sep}${line}\n`);
}

/** Write `<slug>.md` with type user and append its index line. Never overwrites. */
export function addFact(dir: string, text: string): MeFact {
	const clean = oneLine(text);
	if (!clean) throw new Error("Nothing to add.");
	fs.mkdirSync(dir, { recursive: true });
	const base = slugify(clean);
	let name = base;
	for (let i = 2; fs.existsSync(path.join(dir, `${name}.md`)); i++) name = `${base}-${i}`;
	const description = clean.length > 80 ? `${clean.slice(0, 77)}...` : clean;
	const file = `${name}.md`;
	fs.writeFileSync(
		path.join(dir, file),
		`---\nname: ${name}\ndescription: ${description}\nmetadata:\n  type: user\n---\n${clean}\n`,
		{ flag: "wx" },
	);
	appendIndexLine(dir, `- [${name}](${file}) - ${description}`);
	return { name, description, type: "user", body: clean, file };
}

/** Remove one fact file and its index line. Returns false when no such fact. */
export function forgetFact(dir: string, name: string): boolean {
	const fact = loadMe(dir).facts.find((f) => f.name === name || f.file === name);
	if (!fact) return false;
	fs.rmSync(path.join(dir, fact.file));
	const p = path.join(dir, INDEX_FILE);
	const cur = readIfFile(p);
	if (cur !== null) {
		const kept = cur.split("\n").filter((l) => !l.includes(`](${fact.file})`));
		fs.writeFileSync(p, kept.join("\n"));
	}
	return true;
}

export interface ImportResult {
	imported: number;
	skipped: number;
	ignored: number;
	index: "copied" | "kept" | "none";
}

/** Create-only write: false when anything (even a dangling symlink) is already there. */
function writeNew(target: string, text: string): boolean {
	try {
		fs.writeFileSync(target, text, { flag: "wx" });
		return true;
	} catch (e) {
		if ((e as NodeJS.ErrnoException).code === "EEXIST") return false;
		throw e;
	}
}

/**
 * Copy fact files with the frontmatter shape from `src` into `dest`, skipping
 * names that already exist. MEMORY.md becomes ME.md when ME.md is absent.
 */
export function importMe(src: string, dest: string): ImportResult {
	const res: ImportResult = { imported: 0, skipped: 0, ignored: 0, index: "none" };
	fs.mkdirSync(dest, { recursive: true });
	for (const f of fs.readdirSync(src).sort()) {
		if (!f.endsWith(".md")) continue;
		const text = readIfFile(path.join(src, f));
		if (text === null) continue;
		if (f === CLAUDE_INDEX_FILE || f === INDEX_FILE) {
			const target = path.join(dest, INDEX_FILE);
			res.index = writeNew(target, text) ? "copied" : "kept";
			continue;
		}
		if (!parseFact(f, text)) {
			res.ignored++;
			continue;
		}
		const target = path.join(dest, f);
		if (writeNew(target, text)) res.imported++;
		else res.skipped++;
	}
	return res;
}

export interface TermInput {
	name: string;
	definition: string;
	synonyms?: string;
	lives_in?: string;
	built_from?: string;
	source?: string;
}

/** A term name is its slug, so it can never name a path outside the folder. */
function termName(name: string): string {
	const slug = slugify(name);
	if (slug !== name.trim().toLowerCase()) throw new Error(`Not a term name: ${name}`);
	return slug;
}

/** Refuse to write through a symlink, as the index writer does. */
function refuseLink(p: string): void {
	if (fs.lstatSync(p, { throwIfNoEntry: false })?.isSymbolicLink()) {
		throw new Error(
			`${path.basename(p)} is a link to a file somewhere else, so 8gent did not change it.`,
		);
	}
}

function writeRegular(p: string, text: string): void {
	refuseLink(p);
	fs.writeFileSync(p, text);
}

/** The one shape a term file has: every field one line, description derived from the definition. */
function serialiseTerm(t: TermInput): string {
	const name = termName(t.name);
	const def = oneLine(t.definition);
	if (!def) throw new Error("A term needs a definition.");
	const extra = TERM_FIELDS.filter((k) => t[k]?.trim()).map(
		(k) => `${k}: ${oneLine(t[k] ?? "")}\n`,
	);
	const desc = def.length > 80 ? `${def.slice(0, 77)}...` : def;
	return `---\nname: ${name}\ndescription: ${desc}\nmetadata:\n  type: term\n${extra.join("")}---\n${def}\n`;
}

/** The 8gent's only write: `proposed/<name>.md`. Answers never read it. */
export function proposeTerm(dir: string, t: TermInput): string {
	const name = termName(t.name);
	const text = serialiseTerm(t);
	const pdir = path.join(dir, PROPOSED_DIR);
	fs.mkdirSync(pdir, { recursive: true });
	const file = path.join(pdir, `${name}.md`);
	writeRegular(file, text);
	return file;
}

/** Any control (Cc) or format (Cf) character except newline and tab. */
const HIDDEN_CHARS = /(?![\n\t])[\p{Cc}\p{Cf}]/u;

/**
 * What `/me confirm` would write for a proposal, rebuilt from its parsed term fields, or null
 * when it is not a term named for its file. A file in proposed/ can be hand-written with any
 * text (8SO F2 on #83), so nothing is copied raw: the founder confirms exactly what they saw.
 * Throws, naming the term, when the file holds hidden characters (8SO N1 on #83).
 */
export function committedTerm(dir: string, name: string): { text: string; fact: MeFact } | null {
	const n = termName(name);
	const raw = readIfFile(path.join(dir, PROPOSED_DIR, `${n}.md`));
	// Control and format characters (ESC[8m conceal, U+202E right-to-left, zero-width) can hide
	// or reorder words on screen, so the founder would confirm text they never saw (8SO N1 on #83).
	// The whole file is checked before parsing, so the preview and the commit share one checked value.
	if (raw !== null && HIDDEN_CHARS.test(raw)) {
		throw new Error(
			`Refused: ${n} has hidden characters that can hide or reorder words on screen, so you could not see all of it. Ask for ${n} to be proposed again in plain text.`,
		);
	}
	const f = raw === null ? null : parseFact(`${n}.md`, raw);
	if (!f || f.type !== "term" || f.name !== n || !oneLine(f.body)) return null;
	const text = serialiseTerm({
		name: n,
		definition: f.body,
		synonyms: f.synonyms,
		lives_in: f.lives_in,
		built_from: f.built_from,
		source: f.source,
	});
	const fact = parseFact(`${n}.md`, text);
	return fact ? { text, fact } : null;
}

/**
 * The founder's view of a proposal: exactly the lines an answer will read once it is
 * confirmed, plus its source. Null when /me confirm would refuse it.
 */
export function proposalPreview(dir: string, name: string): string | null {
	let c: ReturnType<typeof committedTerm>;
	try {
		c = committedTerm(dir, name);
	} catch {
		return null;
	}
	if (!c) return null;
	const shown = renderFact(c.fact);
	return c.fact.source ? `${shown}\nSource: ${c.fact.source}` : shown;
}

/** Control and format characters made visible, so a file name or message cannot hide or reorder words. */
export function visibleText(s: string): string {
	return s.replace(new RegExp(HIDDEN_CHARS.source, "gu"), (c) => {
		const hex = (c.codePointAt(0) ?? 0).toString(16).toUpperCase().padStart(4, "0");
		return `\\u{${hex}}`;
	});
}

/**
 * One proposal as the founder reads it in the TUI: the preview without the markdown heading
 * marks (a screen reader reads "###" aloud), or the one reason /me confirm would refuse it and
 * the next step (8DO H5, read 2 on #83). The file name is shown escaped: it is not yet checked.
 */
export function proposalLine(dir: string, name: string): string {
	const shown = proposalPreview(dir, name);
	if (shown !== null) return shown.replace(/^### /, "");
	const term = visibleText(name);
	let hidden = false;
	try {
		const raw = readIfFile(path.join(dir, PROPOSED_DIR, `${termName(name)}.md`));
		hidden = raw !== null && HIDDEN_CHARS.test(raw);
	} catch {
		// Not a term name: the file is named in a way no term has.
	}
	return hidden
		? `Refused: ${term} has hidden characters that can hide or reorder words on screen. Ask for ${term} to be proposed again in plain text.`
		: `Refused: ${term} is not written as a term. Ask for ${term} to be proposed again as a term.`;
}

/** The reply for an error thrown by a /me command: a refusal says Refused, anything else says it could not run. */
export function meErrorReply(e: unknown): string {
	const msg = visibleText(e instanceof Error ? e.message : String(e));
	return /^(Refused:|Not a term name)/.test(msg)
		? `Refused: ${msg.replace(/^Refused:\s*/, "")}`
		: `Could not run /me: ${msg}`;
}

/**
 * The /me command as the TUI runs it: one call, every reply through `say`. Any error a branch
 * throws becomes a reply (Refused: or Could not run /me:), so the founder always hears back.
 */
export function runMeCommand(
	args: string[],
	say: (message: string) => void,
	env: Env = process.env,
): void {
	try {
		if (!meEnabled(env)) {
			say("/me is off. Start 8gent with EIGHT_ME=1 to use your profile folder.");
			return;
		}
		const dir = meDir(env);
		const sub = args[0];
		if (sub === "add") {
			const text = args.slice(1).join(" ");
			if (!text.trim()) return say("Usage: /me add <text>");
			const f = addFact(dir, text);
			say(`Added ${f.name} to ${dir}`);
		} else if (sub === "forget") {
			const name = args[1];
			if (!name) return say("Usage: /me forget <name>");
			say(forgetFact(dir, name) ? `Forgot ${name}.` : `No fact named ${name} in ${dir}.`);
		} else if (sub === "confirm" || sub === "undo") {
			const name = args[1];
			if (!name) return say(`Usage: /me ${sub} <term>`);
			if (sub === "confirm") {
				say(
					confirmTerm(dir, name)
						? `Confirmed ${name}. Undo with /me undo ${name}.`
						: `No proposal named ${name}. Run /me to see what is waiting.`,
				);
			} else {
				say(undoReply(name, undoTerm(dir, name)));
			}
		} else {
			const facts = loadMe(dir).facts;
			const proposals = listProposals(dir);
			if (proposals.length > 0) {
				// Every line an answer will read once confirmed, not just the definition (8SO F2 on #83).
				say(
					`Proposed, waiting for /me confirm <term>:\n${proposals
						.map((f) => proposalLine(dir, f.file.replace(/\.md$/, "")))
						.join("\n\n")}`,
				);
			}
			say(
				facts.length === 0
					? `Nothing in ${dir} yet. Try /me add <text>, or 8gent me import <dir>.`
					: `${facts.length} facts in ${dir}\n${facts
							.map((f) => `${f.name} (${f.type}): ${f.description}`)
							.join("\n")}`,
			);
		}
	} catch (e) {
		say(meErrorReply(e));
	}
}

/** The reply for /me undo, saying which of the two things happened. */
export function undoReply(name: string, result: "restored" | "removed" | false): string {
	if (result === "restored") return `Restored ${name} to its earlier wording.`;
	if (result === "removed") return `Removed ${name}: it was new.`;
	return `Nothing to undo for ${name}. Run /me to see what is waiting.`;
}

export function listProposals(dir: string): MeFact[] {
	return loadMe(path.join(dir, PROPOSED_DIR)).facts;
}

/** Founder's confirm: the proposal becomes `<name>.md`; the prior text goes to history. */
export function confirmTerm(dir: string, name: string): boolean {
	const n = termName(name);
	const src = path.join(dir, PROPOSED_DIR, `${n}.md`);
	const committed = committedTerm(dir, n);
	if (!committed) return false;
	const target = path.join(dir, `${n}.md`);
	const hp = path.join(dir, HISTORY_FILE);
	refuseLink(target);
	refuseLink(hp);
	const line = JSON.stringify({
		term: n,
		at: new Date().toISOString(),
		before: readIfFile(target),
	});
	fs.appendFileSync(hp, `${line}\n`);
	fs.writeFileSync(target, committed.text);
	fs.rmSync(src);
	return true;
}

/**
 * Restore the text a term had before its last confirm (none: the term goes).
 * Says which happened: "restored", "removed" (it was new), or false when there is nothing to undo.
 */
export function undoTerm(dir: string, name: string): "restored" | "removed" | false {
	const n = termName(name);
	const hp = path.join(dir, HISTORY_FILE);
	const lines = (readIfFile(hp) ?? "").split("\n").filter(Boolean);
	// One unreadable line does not take undo away for every term (8SO F3 on #83).
	const entry = (l: string): { term: string; before: string | null } | null => {
		try {
			const v = JSON.parse(l);
			const ok =
				v && typeof v.term === "string" && (v.before === null || typeof v.before === "string");
			return ok ? v : null;
		} catch {
			return null;
		}
	};
	let i = lines.length - 1;
	while (i >= 0 && entry(lines[i])?.term !== n) i--;
	if (i < 0) return false;
	const before = entry(lines[i])?.before ?? null;
	const target = path.join(dir, `${n}.md`);
	if (before === null) fs.rmSync(target, { force: true });
	else writeRegular(target, before);
	lines.splice(i, 1);
	writeRegular(hp, lines.map((l) => `${l}\n`).join(""));
	return before === null ? "removed" : "restored";
}
