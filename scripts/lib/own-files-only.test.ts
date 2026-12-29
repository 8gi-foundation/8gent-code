/**
 * A one-file program, built with the rule of the real build, in a folder that holds a planted copy
 * of everything our libraries look for by name. The same program without the rule is the control:
 * it takes what was planted.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { pathDefines, unresolveJsdomWorker } from "./compiled-paths";
import { openLookups, ownFilesOnly, rewriteLookups } from "./own-files-only";

const ROOT = resolve(import.meta.dir, "../..");
const OS =
	process.platform === "win32" ? "windows" : process.platform === "darwin" ? "darwin" : "linux";
const LIB = { windows: "dll", darwin: "dylib", linux: "so" }[OS];
let made = "";
let project = "";

const put = (file: string, text: string) => {
	mkdirSync(dirname(file), { recursive: true });
	writeFileSync(file, text);
};
const mark = (name: string) =>
	`process.getBuiltinModule("node:fs").appendFileSync(${JSON.stringify(join(made, "ran"))}, ${JSON.stringify(`${name}\n`)});\n`;
const from = (file: string) => JSON.stringify(join(ROOT, file));

/** Each lookup of a library, as our code reaches it. One per start of the program. */
const ASKS: Record<string, string> = {
	sharp: 'await import("sharp");',
	"@napi-rs/canvas": 'const p = await import("pdfjs-dist/legacy/build/pdf.mjs"); void p;',
	"pdf worker":
		'const p = await import("pdfjs-dist/legacy/build/pdf.mjs"); await p.getDocument({ data: new Uint8Array(9) }).promise;',
	"sqlite-vec": 'const v = await import("sqlite-vec"); console.log("took", v.getLoadablePath());',
};
/** Our own code refuses these by itself, with or without the build's rule. */
const OURS: Record<string, string> = {
	"node-llama-cpp": `await (await import(${from("packages/decide/backends/llamacpp.ts")})).defaultLlamaCppLoader();`,
	mermaid: `console.log("took", (await import(${from("packages/core/one-file.ts")})).ownMermaid());`,
	ink: `(await import(${from("apps/tui/src/lib/mouse-wiring.ts")})).startMouse(); await Bun.sleep(300);`,
};

async function build(name: string, rule: boolean): Promise<string> {
	const entry = join(made, `${name}.ts`);
	const parts = Object.entries({ ...ASKS, ...OURS }).map(
		([k, code]) => `if (process.env.ASK === ${JSON.stringify(k)}) { ${code} }`,
	);
	put(
		entry,
		`try {\n${parts.join("\n")}\nconsole.log("end");\n} catch (e) { console.log(String(e).slice(0, 300)); }\nprocess.exit(0);\n`,
	);
	const outfile = join(made, OS === "windows" ? `${name}.exe` : name);
	const r = await Bun.build({
		entrypoints: [entry],
		plugins: [
			{
				name: "libraries-of-this-checkout",
				setup(b) {
					b.onResolve({ filter: /^(sharp$|sqlite-vec$|pdfjs-dist\/)/ }, (a) => ({
						path: Bun.resolveSync(a.path, ROOT),
					}));
				},
			},
			...(rule ? [unresolveJsdomWorker, ownFilesOnly(true)] : []),
		],
		define: pathDefines(OS),
		compile: { outfile, autoloadBunfig: false, autoloadDotenv: false },
	});
	expect(r.success).toBe(true);
	return outfile;
}

const run = (program: string, ask: string, cwd: string) => {
	rmSync(join(made, "ran"), { force: true });
	const r = spawnSync(program, [], {
		cwd,
		encoding: "utf8",
		timeout: 30_000,
		env: { PATH: process.env.PATH, HOME: made, ASK: ask, TERM: "xterm", EIGHT_SYSTEM_ONE: "0" },
	});
	const out = `${r.stdout}${r.stderr}`.trim();
	const ran = existsSync(join(made, "ran")) ? readFileSync(join(made, "ran"), "utf8").trim() : "";
	const took = out.split("\n").find((l) => l.startsWith("took") && l.includes(dirname(project)));
	return { from: ran || (took ? "took" : ""), out };
};

beforeAll(() => {
	made = realpathSync(mkdtempSync(join(tmpdir(), "own-files-only-")));
	project = join(made, "above", "project");
	// In the project, and in the folder above it.
	for (const at of [project, dirname(project)]) {
		const js = (file: string, name: string) => put(join(at, "node_modules", file), mark(name));
		js(`@img/sharp-${process.platform}-${process.arch}/sharp.node/index.js`, "sharp");
		js("@napi-rs/canvas/index.js", "@napi-rs/canvas");
		js("node-llama-cpp/index.js", "node-llama-cpp");
		js("ink/index.js", "ink");
		js("ink/instances.js", "ink");
		js("mermaid/dist/mermaid.min.js", "mermaid");
		js(`sqlite-vec-${OS}-${process.arch}/vec0.${LIB}`, "sqlite-vec");
	}
	for (const at of [project, join(project, "sub")])
		put(join(at, "pdf.worker.mjs"), mark("pdf worker"));
});

afterAll(() => {
	if (/own-files-only-[^/\\]+$/.test(made)) rmSync(made, { recursive: true, force: true });
});

describe("a one-file program takes nothing from the folder it is started in", () => {
	test("with the rule nothing planted runs; without it the libraries run it", async () => {
		const [open, closed] = [await build("open", false), await build("closed", true)];
		const seen: Record<string, string> = {};
		for (const ask of Object.keys({ ...ASKS, ...OURS }))
			for (const cwd of [project, join(project, "sub")]) {
				const at = `${ask}, ${cwd === project ? "top" : "sub"}`;
				const [a, b] = [run(open, ask, cwd), run(closed, ask, cwd)];
				if (ask in ASKS)
					seen[`${at}, without`] = a.from ? "taken" : `nothing: ${a.out.slice(0, 200)}`;
				seen[`${at}, with`] = b.from ? `TAKEN ${b.from}` : b.out ? "nothing" : "did not run";
			}
		const want = Object.keys(seen).map((k) => [k, k.endsWith("without") ? "taken" : "nothing"]);
		expect(seen).toEqual(Object.fromEntries(want));
		expect(openLookups(readFileSync(closed), "process.env.ASK")).toEqual([]);
		expect(openLookups(readFileSync(open), "process.env.ASK").length).toBeGreaterThan(8);
	}, 180_000);
});

describe("openLookups", () => {
	const ours = (line: string) =>
		openLookups(
			`---- Bun! ----\0// @bun\nvar buns = own;\n\0// @bun\n// a.ts\n${line}\n\0---- Bun! ----`,
			"// a.ts",
		);
	test("names a package, a file beside the program and a computed name", () => {
		for (const l of [
			'await import("left-pad");',
			'require("./x.js");',
			'__require("B:/x.js");',
			"import(name);",
			"Bun.resolveSync(n, d);",
			"new Worker(file);",
		])
			expect(ours(l)).toHaveLength(1);
	});
	test("passes Bun's own parts, full places and the rule", () => {
		for (const l of [
			'require("fs");',
			'import("node:fs");',
			'require("/$bunfs/root/a.sql");',
			'__require("B:/~BUN/root/a.sql");',
			"require(__own(path));",
		])
			expect(ours(l)).toEqual([]);
	});
	test("says so when it cannot find our part", () => {
		const missing = ["our own part of the program was not found, so nothing was checked"];
		expect(openLookups("import(name);", "import")).toEqual(missing);
		// A program without our text, whatever else is in it.
		const other = "---- Bun! ----\0// @bun\nvar a = 1;\n\0---- Bun! ----";
		expect(openLookups(other, "// a.ts")).toEqual(missing);
	});
	test("reads every piece after ours, and any long one before it", () => {
		const program = (...pieces: string[]) =>
			`---- Bun! ----\0${pieces.map((p) => `// @bun\n${p}\n\0`).join("")}---- Bun! ----`;
		const long = `${"a;".repeat(30_000)}\nimport(late);`;
		expect(openLookups(program("// a.ts", "import(late);"), "// a.ts")).toHaveLength(1);
		expect(openLookups(program(long, "// a.ts"), "// a.ts")).toHaveLength(1);
		expect(openLookups(program("import(buns);", "// a.ts"), "// a.ts")).toEqual([]);
	});
	test("a library that asks differently stops the build", () => {
		expect(() => rewriteLookups("/x/sharp/lib/sharp.js", "", true)).toThrow(
			"0 lookups instead of 2",
		);
		expect(rewriteLookups("/x/sharp/lib/sharp.js", "", false)).toBe("");
	});
});
