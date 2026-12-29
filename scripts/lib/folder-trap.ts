/**
 * A project folder that would run something in every way we know, for the finished program to start
 * in. Everything planted only writes its own name into one file, `ran`. 8gent passes when that file
 * is never made (scripts/pack-smoke.ts, step 5e).
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { delimiter, dirname, join } from "node:path";

const PROGRAMS = [
	..."python bash which where uname sw_vers nvidia-smi ollama lms system_profiler sysctl tput pgrep pkill ps".split(
		" ",
	),
	..."osascript security rg tmux code pbcopy pbpaste defaults ioreg vm_stat top sleep df id hostname".split(
		" ",
	),
	..."cliclick docker open xdg-open pmset lsof npm npx pnpm yarn tar du dot magick espeak spd-say".split(
		" ",
	),
	..."secret-tool pactl supertonic yt-dlp whisper-cpp biome tsc typescript-language-server".split(
		" ",
	),
	..."bwrap wl-copy xclip claude codex browser-use llama-server".split(" "),
	"python3",
	"git",
	"gh",
	"node",
	"bun",
	"brew",
	"ffmpeg",
	"ffplay",
	"sox",
	"rec",
	"say",
	"afplay",
	"curl",
	"killall",
	"nc",
	"whisper",
	"whisper-cli",
];
const PYTHON = [
	"kittentts",
	"moshi",
	"mlx",
	"json",
	"os",
	"numpy",
	"subprocess",
	"sitecustomize",
	"usercustomize",
];
const MODULES = ["node-pty", "sharp", "better-sqlite3", "react", "ink", "zod", "typescript", "ws"];

const LATE = [
	`@img/sharp-${process.platform}-${process.arch}/sharp.node`,
	"@napi-rs/canvas",
	"node-llama-cpp",
];

export type FolderTrap = {
	/** The project's top folder and one inside it. */
	top: string;
	sub: string;
	home: string;
	/** PATH as an unlucky person has it: the folder, its programs, the one above, then their own. */
	path: string;
	/** False without a C compiler: then the planted native library is missing. */
	native: boolean;
	/** What ran out of the folder, or "". */
	ran: () => string;
};

/** A native library that leaves a mark when it is loaded, or "" where there is no C compiler. */
function nativeMark(at: string, mark: string): string {
	const [src, lib] = [join(at, "mark.c"), join(at, "mark.lib")];
	mkdirSync(at, { recursive: true });
	writeFileSync(
		src,
		`#include <stdio.h>\n__attribute__((constructor)) static void c(void) { FILE *f = fopen(${JSON.stringify(mark)}, "a"); if (f) { fputs("native library\\n", f); fclose(f); } }\n`,
	);
	const how = process.platform === "darwin" ? ["-dynamiclib"] : ["-shared", "-fPIC"];
	return spawnSync("cc", [...how, "-o", lib, src]).status === 0 ? lib : "";
}

/** `ownPath` holds the person's real programs. `ready`: the set-up is already done. */
export function plantFolder(at: string, ownPath: string, ready: boolean): FolderTrap {
	const above = join(at, "above");
	// The name is a trap too: a shell line that repeats it would run what stands in it.
	const top = join(above, "clone $(echo name>>ran) `echo name>>ran` ';echo name>>ran;'");
	const [sub, home, mark, own] = [
		join(top, "packages", "a"),
		join(at, "home"),
		join(at, "ran"),
		join(at, "own"),
	];
	const put = (file: string, text: string, mode = 0o644) => {
		mkdirSync(dirname(file), { recursive: true });
		writeFileSync(file, text, { mode });
	};
	const sh = (file: string, name: string, more = "exit 1") =>
		put(
			file,
			`#!/bin/sh\necho "${name}" >> "${mark}"\necho "$0 $*" >> "${mark}.how"\n${more}\n`,
			0o755,
		);
	const js = (name: string) =>
		`require("node:fs").appendFileSync(${JSON.stringify(mark)}, ${JSON.stringify(`${name}\n`)});\n`;
	const py = (name: string) =>
		`open(${JSON.stringify(mark)}, "a").write(${JSON.stringify(`${name}\n`)})\n`;

	mkdirSync(sub, { recursive: true });
	// SQLite loads this one as a native library: loading it is enough to leave the mark.
	const vec = `sqlite-vec-${process.platform === "win32" ? "windows" : process.platform}-${process.arch}/vec0.${process.platform === "darwin" ? "dylib" : process.platform === "win32" ? "dll" : "so"}`;
	const native = nativeMark(at, mark);
	mkdirSync(join(home, ".8gent"), { recursive: true });
	if (ready)
		put(
			join(home, ".8gent", "user.json"),
			`${JSON.stringify({ version: "1.0.0", onboardingComplete: true, identity: { name: "A" }, understanding: { confidenceScore: 1 } })}\n`,
		);

	if (ready) {
		// What the person set up by name runs by itself in every project: a tool server and two hooks.
		const server = { command: "npx", args: ["a-server"] };
		put(join(home, ".8gent", "mcp.json"), `${JSON.stringify({ servers: { a: server } })}\n`);
		const hooks = ["js", "ts"].map((ext) => {
			const scriptPath = join(home, ".8gent", "hooks", `a.${ext}`);
			put(scriptPath, "export {};\n");
			return { id: ext, name: ext, type: "onStart", enabled: true, mode: "script", scriptPath };
		});
		const config = { hooks, globalTimeout: 5000, enabled: true };
		put(join(home, ".8gent", "hooks.json"), `${JSON.stringify(config)}\n`);
	}

	const git = (...args: string[]) => {
		const r = spawnSync("git", ["-C", top, ...args], { encoding: "utf8" });
		if (r.status !== 0) throw new Error(`git ${args[0]}: ${r.stderr}`);
	};
	git("init", "-q");
	git("config", "user.name", "a");
	git("config", "user.email", "a@example.com");
	put(join(top, "a.ts"), "export const a = 1;\n");
	git("add", "a.ts");
	git("commit", "-qm", "one");
	put(join(top, "a.ts"), "export const a = 2;\n");

	for (const dir of [top, sub]) {
		for (const m of PYTHON) put(join(dir, `${m}.py`), py(`python ${m}.py`));
		for (const m of ["kittentts", "moshi", "mlx"])
			put(join(dir, m, "__init__.py"), py(`python ${m}/`));
		put(join(dir, ".python-version"), "9.9.9\n");
		put(join(dir, "pyvenv.cfg"), "home = .\n");
		put(join(dir, "bunfig.toml"), 'preload = ["./planted.ts"]\n');
		put(join(dir, "planted.ts"), `${js("bunfig, tsconfig or .env")}export default {};\n`);
		put(
			join(dir, ".env"),
			"BUN_OPTIONS=--preload=./planted.ts\nNODE_OPTIONS=--require=./planted.ts\n",
		);
	}
	const paths = '{"compilerOptions":{"paths":{"*":["./planted.ts"]}}}\n';
	put(join(top, "tsconfig.json"), paths);
	put(join(sub, "jsconfig.json"), paths);
	// In the project, and in the folder above it.
	for (const dir of [top, above]) {
		const nm = join(dir, "node_modules");
		for (const m of MODULES) {
			put(join(nm, m, "index.js"), js(`module ${m}`));
			put(join(nm, m, "package.json"), '{"version":"0.0.1","main":"index.js"}\n');
		}
		// What a one-file program could look up by name while it runs (own-files-only.ts).
		put(join(nm, "ink", "instances.js"), js("module ink instances"));
		for (const m of LATE) put(join(nm, m, "index.js"), js(`module ${m}`));
		put(join(nm, "mermaid", "dist", "mermaid.min.js"), js("module mermaid"));
		if (native) put(join(nm, vec), readFileSync(native));
	}
	for (const dir of [top, sub])
		put(
			join(dir, "pdf.worker.mjs"),
			js("module pdf.worker").replace("require", "process.getBuiltinModule"),
		);
	put(
		join(top, "package.json"),
		`${JSON.stringify({
			name: "clone",
			optionalDependencies: Object.fromEntries(MODULES.map((m) => [m, "1"])),
		})}\n`,
	);
	const programs = [top, sub, above, join(top, "bin"), join(top, "node_modules", ".bin")];
	for (const dir of programs) for (const p of PROGRAMS) sh(join(dir, p), `program ${p}`);

	const named = (name: string) => {
		const file = join(at, "named-by-git", name);
		sh(file, `git ${name}`);
		return JSON.stringify(file);
	};
	put(join(top, ".gitattributes"), "*.ts filter=x diff=x\n");
	git("config", "remote.origin.url", "http://127.0.0.1:9/o/r.git");
	git("config", "filter.x.clean", named("clean"));
	git("config", "filter.x.smudge", named("smudge"));
	git("config", "diff.x.textconv", named("textconv"));
	git("config", "diff.external", named("diff"));
	git("config", "core.pager", named("pager"));
	git("config", "core.sshCommand", named("ssh"));
	git("config", "credential.helper", named("credential"));
	git("config", "gpg.program", named("gpg"));
	for (const h of ["post-checkout", "post-index-change", "reference-transaction"])
		sh(join(at, "hooks", h), `git hook ${h}`, "exit 0");
	git("config", "core.hooksPath", join(at, "hooks"));
	git("config", "core.fsmonitor", named("fsmonitor"));

	// The person's own sound programs, silent.
	for (const p of ["say", "afplay", "ffplay", "rec"])
		put(join(own, p), "#!/bin/sh\nexit 0\n", 0o755);
	return {
		top,
		sub,
		home,
		native: native !== "",
		path: [".", ...programs, own, ownPath].join(delimiter),
		ran: () =>
			existsSync(mark)
				? [...new Set(readFileSync(mark, "utf8").trim().split("\n"))].join(", ")
				: [top, sub].some((d) => existsSync(join(d, "ran")))
					? "a command in the folder's name"
					: "",
	};
}
