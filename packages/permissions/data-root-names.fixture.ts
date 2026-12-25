/**
 * Test helpers for data-root-files.test.ts: the names the shipped source uses directly under a
 * `.8gent` folder, and the names in the table of docs/security/run-command-sandbox.md.
 *
 * The scan reads join(..., ".8gent", <name>), join(<something called data dir>, <name>),
 * getDataSubDir(<name>) and "<...>.8gent/<name>", in script files and in Swift, shell and Python.
 * <name> may be text, a constant of the file or an imported one, or a loop over a written-out list.
 * Anything else is returned as unresolved, and the test fails on it: a name the scan cannot read is
 * not one it may pass over. A folder handed on under another name (`root`, `dir`) is not seen.
 */

import { readFileSync } from "node:fs";
import * as path from "node:path";
import { Glob } from "bun";

const REPO = path.resolve(import.meta.dir, "..", "..");
const NOT_SHIPPED =
	/\.test\.|__tests__|\.probe\.|fixture|node_modules|\/evals?\/|\/scripts\/|testkit/;
const SCRIPT = /\.(?:ts|tsx|js|mjs|cjs)$/;
const SOURCES = "**/*.{ts,tsx,js,mjs,cjs,swift,sh,bash,zsh,py,rb,go,rs,c,m,mm,kt,java,ps1}";
const ROOT_WORD = String.raw`(?:\w+\.)*\w*(?:data_?(?:dir|root)|eight_?(?:gent_?)?dir|dot_?8|(?<!a)gent_?dir|config_?dir)\w*`;
/** A name in quotes, or the variable, property, spread or call that stands in its place. */
const ARG = String.raw`\s*,\s*("[^"\n]*"|'[^'\n]*'|\x60[^\x60\n]*\x60|(?:\.{3})?[A-Za-z_][\w.]*(?:\([^()\n]*\))?)`;
/** The start of a name in a path written out: plain, or ${x}, $x and \(x) put together. */
const TAIL = String.raw`/((?:[\w.@-]|\$\{?\w+\}?|\\\(\w+\))+)`;
const DOT = String.raw`["'\x60/]\.8gent["'\x60]`;

const all = (code: string, re: string, flags = "g") =>
	[...code.matchAll(new RegExp(re, flags))].map((m) => m[1]);

/** The names a variable can stand for in this file, or null when that cannot be read. */
function valuesOf(id: string, code: string, exported: ReadonlyMap<string, string>) {
	const written = String.raw`["'\x60]([^"'\x60$\n]+)["'\x60]`;
	const constant = all(code, String.raw`\b(?:const|let|var)\s+${id}\b[^=\n]*=\s*${written}`);
	if (constant.length) return constant;
	const list = String.raw`\[([^\[\]]*)\]`;
	const loop = [
		...all(code, String.raw`\b(?:const|let)\s+${id}\s+of\s+${list}`),
		...all(code, String.raw`${list}(?:\s*as const\))?\s*\.\w+\(\s*\(?${id}\b`),
	];
	if (loop.length) return loop.flatMap((l) => all(l, written));
	const imported = new RegExp(String.raw`import\s*\{[^}]*\b${id}\b[^}]*\}`).test(code);
	const value = imported ? exported.get(id) : undefined;
	return value === undefined ? null : [value];
}

export interface DataRootUses {
	names: string[];
	/** What stood in the place of a name and could not be read. */
	unresolved: string[];
}

/** Every `name` used as `<data root>/name` in one source text. */
export function dataRootUsesIn(
	source: string,
	exported: ReadonlyMap<string, string> = new Map(),
	isScript = true,
): DataRootUses {
	const code = isScript
		? source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "")
		: source.replace(/^\s*(?:\/\/|#).*$/gm, "");
	const ends = String.raw`[^;\n]{0,200}?["'\x60/]\.8gent["'\x60]?\s*\)*\s*(?:;|$)`;
	const vars = [
		...all(code, String.raw`\b(?:const|let)\s+(\w+)\b[^=\n]*=[^;]{0,200}?${DOT}\s*\)*\s*;`),
		...(isScript ? [] : all(code, String.raw`\b(?:self\.)?(\w+)\s*(?::[^=\n]*)?=${ends}`, "gm")),
	];
	const root = String.raw`(?:${[ROOT_WORD, ...vars].join("|")})(?:\([^()]*\))?`;
	const found = [
		...all(code, DOT + ARG),
		// join(join(home, ".8gent"), name): the folder made in place.
		...all(code, String.raw`\bjoin\([^;\n]*${DOT}\s*\)${ARG}`),
		...all(code, String.raw`\b(?:join|resolve)\(\s*${root}${ARG}`, "gi"),
		...all(code, String.raw`\bgetDataSubDir\((?=\s*[^)\s.])()`).map(() => ""),
		...all(code, String.raw`\bgetDataSubDir\(\s*(["'][^"'\n]*["']|\w+)`),
		...all(code, String.raw`(?<!\\)\.8gent${TAIL}`).map((n) => `"${n}"`),
		...all(code, String.raw`(?:\$\{|\\\()${root}[})]${TAIL}`, "gi").map((n) => `"${n}"`),
		...vars.flatMap((v) => all(code, String.raw`\$${v}\b${TAIL}`)).map((n) => `"${n}"`),
	].filter(Boolean);
	const names: string[] = [];
	const unresolved: string[] = [];
	for (const arg of found) {
		const text = /^["'\x60]/.test(arg) ? [arg.slice(1, -1)] : valuesOf(arg, code, exported);
		if (!text) unresolved.push(arg);
		for (const one of text ?? []) {
			// A sentence that ends in "~/.8gent/mcp.json." names mcp.json.
			const name = one.split("/")[0].replace(/\.$/, "");
			if (/[$\\]/.test(name)) unresolved.push(name);
			else if (name && !/[*<{ ]/.test(name)) names.push(name);
		}
	}
	return { names: [...new Set(names)], unresolved: [...new Set(unresolved)] };
}

/** What the shipped files use: name -> the files, and what could not be read as "file: text". */
export function dataRootUsesInTree(repo = REPO): {
	names: Map<string, string[]>;
	unresolved: string[];
} {
	const files: [string, string][] = [];
	for (const top of ["packages", "apps", "bin"])
		for (const f of new Glob(SOURCES).scanSync({ cwd: path.join(repo, top) })) {
			const rel = `${top}/${f}`;
			if (NOT_SHIPPED.test(rel) || rel.endsWith("permissions/data-root-files.ts")) continue;
			files.push([rel, readFileSync(path.join(repo, rel), "utf8")]);
		}
	const exported = new Map<string, string>();
	for (const [, source] of files)
		for (const m of source.matchAll(/^export const (\w+)\b[^=\n]*=\s*["'`]([^"'`$\n]+)["'`]/gm))
			exported.set(m[1], m[2]);
	const names = new Map<string, string[]>();
	const unresolved: string[] = [];
	for (const [rel, source] of files) {
		const uses = dataRootUsesIn(source, exported, SCRIPT.test(rel));
		for (const n of uses.names) names.set(n, [...(names.get(n) ?? []), rel]);
		unresolved.push(...uses.unresolved.map((u) => `${rel}: ${u}`));
	}
	return { names, unresolved: unresolved.sort() };
}

/** The rows of the table: name -> [kind of trust, what 8gent does with it]. */
export function documentedNames(repo = REPO): Map<string, [string, string]> {
	const doc = readFileSync(path.join(repo, "docs/security/run-command-sandbox.md"), "utf8");
	const rows = doc.matchAll(/^\| `([^`]+)` \| ([a-z]+) \| (.+) \|$/gm);
	return new Map([...rows].map((m) => [m[1].replace(/\/$/, ""), [m[2], m[3]]]));
}
