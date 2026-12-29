/**
 * The one-file program must never look for a package, or for a file next to it, in the folder the
 * person stands in. Bun does exactly that: inside a compiled program every name that is not in the
 * program (`ink`, `./pdf.worker.mjs`) is looked for in the current folder and the folders above it,
 * and what is found there runs. No start option and no runtime plugin turns that off (tried on Bun
 * 1.4.2), so the build does it here, in one place: each such lookup in a library goes through
 * `__own`, which lets absolute places through and refuses every name. `openLookups` reads the
 * finished program and fails the build when a lookup is left that is not on the list below.
 *
 * Our own files do the same through IN_ONE_FILE (packages/core/one-file.ts).
 */
import { builtinModules } from "node:module";
import type { BunPlugin } from "bun";

const OWN =
	'const __own = (n) => { if (/^(\\/|[A-Za-z]:[\\\\/]|(file|data|node|bun):)/.test(n)) return n; throw Object.assign(new Error("Cannot find module \'" + n + "\': it is not part of this program"), { code: "MODULE_NOT_FOUND" }); };';

type Rewrite = { file: RegExp; from: RegExp; to: string; times: number };

/** `times` is exact: a new version of a library that asks differently stops the build. */
const ONE_FILE: Rewrite[] = [
	{
		file: /[\\/]sharp[\\/]lib[\\/]sharp\.js$/,
		from: /\brequire\((path|`[^`]*`)\)/g,
		to: "require(__own($1))",
		times: 2,
	},
	{
		file: /[\\/]sharp[\\/]lib[\\/]libvips\.js$/,
		from: /\brequire\((`[^`]*`)\)/g,
		to: "require(__own($1))",
		times: 3,
	},
	{
		file: /[\\/]sharp[\\/]lib[\\/]utility\.js$/,
		from: /\brequire\((`[^`]*`)\)/g,
		to: "require(__own($1))",
		times: 2,
	},
	{
		file: /[\\/]pdfjs-dist[\\/]legacy[\\/]build[\\/]pdf\.mjs$/,
		from: /\brequire\(("@napi-rs\/canvas")\)/g,
		to: "require(__own($1))",
		times: 2,
	},
	{
		file: /[\\/]pdfjs-dist[\\/]legacy[\\/]build[\\/]pdf\.mjs$/,
		from: /(\bawait import\((?:\s|\/\*[^*]*\*\/)*)this\.workerSrc\)/g,
		to: "$1__own(this.workerSrc))",
		times: 1,
	},
	{
		file: /[\\/]pdfjs-dist[\\/]legacy[\\/]build[\\/]pdf\.mjs$/,
		from: /\bnew Worker\(workerSrc,/g,
		to: "new Worker(__own(workerSrc),",
		times: 1,
	},
	{
		// SQLite loads what this finds as a native library.
		file: /[\\/]sqlite-vec[\\/]index\.mjs$/,
		from: /import\.meta\.resolve\((packageName \+ [^;\n]*)\)\);/g,
		to: "import.meta.resolve(__own($1)));",
		times: 1,
	},
];

/** Asks from the current folder in every form, not only in the one-file program. */
const EVERY_FORM: Rewrite[] = [
	{
		file: /[\\/]convex[\\/]dist[\\/]esm[\\/]browser[\\/]simple_client-node\.js$/,
		from: /createRequire\(nodePathResolve\(['"]\.['"]\)\)/g,
		to: "createRequire(import.meta.url)",
		times: 1,
	},
];

export function rewriteLookups(path: string, text: string, oneFile: boolean): string {
	let out = text;
	for (const r of [...EVERY_FORM, ...(oneFile ? ONE_FILE : [])]) {
		if (!r.file.test(path)) continue;
		const n = out.match(r.from)?.length ?? 0;
		if (n !== r.times)
			throw new Error(
				`${path}: ${n} lookups instead of ${r.times}. Read it again (own-files-only.ts).`,
			);
		out = out.replace(r.from, r.to);
	}
	return out.includes("__own(") ? `${OWN}\n${out}` : out;
}

/** For all three builds: dist/*.js, dist/node/*.js and, with `oneFile`, the compiled programs. */
export const ownFilesOnly = (oneFile = false): BunPlugin => ({
	name: "own-files-only",
	setup(build) {
		const files = [...EVERY_FORM, ...(oneFile ? ONE_FILE : [])].map((r) => r.file.source);
		build.onLoad({ filter: new RegExp(files.join("|")) }, async (a) => ({
			contents: rewriteLookups(a.path, await Bun.file(a.path).text(), oneFile),
			loader: "js",
		}));
	},
});

const MARK = "---- Bun! ----";
const BEGIN = "// @bun\n";
const BUILTIN = new Set([...builtinModules, "bun", "undici", "ws"]);

/**
 * Lookups that may stay in the one-file program: the text after the bracket, and why. Everything
 * else that is not a built-in part of Bun, an absolute place or `__own` stops the build.
 */
export const MAY_STAY: Record<string, string> = {
	"import() call. Instead": "React: words of an error message",
	"import('./MyComponent')": "React: words of an error message",
	"import('{0}')'?": "TypeScript: words of an error message",
	"require({2})'": "TypeScript: words of an error message",
	"require(${quotedModuleSpecifier})": "TypeScript: a suggestion it writes, not runs",
	"import(PACKAGE)": "node-llama-cpp: refused before it by IN_ONE_FILE (packages/decide)",
	'req.resolve("ink")': "refused before it by IN_ONE_FILE (mouse-wiring.ts)",
	"import(pathToFileURL": "a full path: an extension of the person, and ink after the line above",
	"import(`${entryPath}?t=": "a full path: an extension the person allowed",
	"import(petPath)": "only from our own checkout: repoRoot() is null in a compiled program",
	'createRequire(import.meta.url).resolve("mermaid':
		"refused before it by IN_ONE_FILE (one-file.ts)",
	"__require(modulePath)": "TypeScript server plug-ins by full path: we never start that server",
	"__require(process.env.NAPI_RS_NATIVE_LIBRARY_PATH)": "the person's own setting; no .env is read",
	"require(\"' + name + '\")')()": "pdf.js: names of Node's own parts only",
	'import("${url}")': "pdf.js: only in a browser window",
	"new Worker2(syncWorkerFile)": "jsdom: a place that does not exist (compiled-paths.ts)",
	"__require2() {": "React: a function of that name",
	'__require2("utf-8-validate")': "convex: only on a Bun without buffer.isUtf8; ours has it",
};

/** Bun's own parts, a full path, and the drive inside a Windows program. */
const OWN_PLACE = /^(node:|bun:|\/|B:\/~BUN\/)/;

/** Longer than any piece of Bun's own (10,865 letters in 1.4.4, 1,500 in most). */
const OWN_LENGTH = 50_000;

/**
 * Our code in a finished program. Bun itself sits in the same file, on Linux with pieces of its own
 * that look like ours, so ours is known by `known`, a text only our code holds. Every long piece is
 * read too, and every one after the first of ours. An empty list means that ours was not found.
 */
function ownPieces(text: string, known: string): string[] {
	const end = text.lastIndexOf(MARK);
	const from = text.lastIndexOf(MARK, end - 1);
	if (from < 0) return [];
	const pieces: string[] = [];
	for (let at = text.indexOf(BEGIN, from); at >= 0 && at < end; ) {
		const stop = text.indexOf("\0", at);
		pieces.push(text.slice(at, stop < 0 || stop > end ? end : stop));
		at = text.indexOf(BEGIN, at + BEGIN.length);
	}
	const first = pieces.findIndex((p) => p.includes(known));
	return first < 0 ? [] : pieces.filter((p, i) => i >= first || p.length > OWN_LENGTH);
}

/**
 * Every place in a finished program where a name could still be looked for outside it. When the
 * part to look in is not there the answer says so: that is never "nothing found".
 */
export function openLookups(program: Uint8Array | string, known: string): string[] {
	const text =
		typeof program === "string"
			? program
			: Buffer.from(program.buffer, program.byteOffset, program.byteLength).toString("latin1");
	const ours = ownPieces(text, known);
	if (ours.length === 0)
		return ["our own part of the program was not found, so nothing was checked"];
	const found = new Set<string>();
	const call =
		/(?<![\w$."'`-])(__require\d*|require\d*|nodeRequire|createRequire\d*|import|new Worker\d*|(?:__require|require|Bun|req)\.resolve(?:Sync)?|import\.meta\.resolve(?:Sync)?)\((?:\s|\/\*[^*]*\*\/)*([^\n]{0,90})/g;
	for (const m of ours.flatMap((p) => [...p.matchAll(call)])) {
		const [, how = "", rest = ""] = m;
		const name = /^(?:(["'])([^"']*)\1|`([^`$]*)`)/
			.exec(rest)
			?.slice(2)
			.find((n) => n !== undefined);
		if (/^(__own\d*\(|import\.meta\.(url|dir)\b)/.test(rest)) continue;
		if (name !== undefined && (OWN_PLACE.test(name) || BUILTIN.has(name))) continue;
		const line = `${how}(${rest}`;
		if (!Object.keys(MAY_STAY).some((k) => line.startsWith(k))) found.add(line);
	}
	return [...found];
}
