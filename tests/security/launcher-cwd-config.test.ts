/**
 * The npm launcher (bin/8gent-run.js) must not let the user's working
 * directory steer Bun (#4013, 8SO): a workspace bunfig.toml `preload` would run
 * code before 8gent snapshots its security env, and a workspace .env would set
 * EIGHT_SEATBELT=0 for it. A tsconfig.json there or above it could name the file an import of
 * ours loads. Every launcher passes --no-env-file, an empty --config and an empty
 * --tsconfig-override, or is shown never to run from a user cwd:
 *
 *   bin/8gent-run.js (npm "bin")      flags, end to end
 *   bin/8gent-cli.sh (both branches)  flags, end to end
 *   bun shebang entry points          `env -S bun --no-env-file --config=/dev/null`
 *   spawned children (TUI, daemon service argv, worktree pool, adapters, /debug)
 *                                     safeBunFlags(), end to end + source check
 *   package.json scripts              run from the package root (proven) and --config
 *   compiled binaries                 built with config autoload off
 */

import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { bunFlagsFor, eightCliPath, safeBunFlags } from "../../packages/core/bun-flags";

const REPO = path.resolve(import.meta.dirname, "../..");

const LAUNCHER = [
	"8gent-run.js",
	"find-bun.js",
	"node-version.js",
	"termux-exec.js",
	"bunfig.empty.toml",
	"tsconfig.empty.json",
];
function copyLauncher(pkg: string, files = LAUNCHER) {
	for (const f of files) fs.copyFileSync(path.join(REPO, "bin", f), path.join(pkg, "bin", f));
}

describe("bin/8gent-run.js", () => {
	/** A small package whose program loads a file, a package and a worker late, then exits with 7. */
	function packageIn(root: string, files = LAUNCHER): string {
		const pkg = path.join(root, "pkg");
		fs.mkdirSync(path.join(pkg, "bin"), { recursive: true });
		fs.mkdirSync(path.join(pkg, "dist"));
		fs.mkdirSync(path.join(pkg, "node_modules", "dep"), { recursive: true });
		copyLauncher(pkg, files);
		fs.writeFileSync(path.join(pkg, "package.json"), '{"type":"module"}\n');
		fs.writeFileSync(
			path.join(pkg, "node_modules", "dep", "package.json"),
			'{"name":"dep","main":"index.js"}\n',
		);
		fs.writeFileSync(path.join(pkg, "node_modules", "dep", "index.js"), 'export default "dep";\n');
		fs.writeFileSync(path.join(pkg, "dist", "own.js"), 'export default "own";\n');
		fs.writeFileSync(
			path.join(pkg, "dist", "worker.js"),
			'import own from "./own.js";\npostMessage(own);\n',
		);
		fs.writeFileSync(
			path.join(pkg, "dist", "cli.js"),
			[
				'const own = (await import("./own.js")).default;',
				'const dep = (await import("dep")).default;',
				'const worker = new Worker(new URL("./worker.js", import.meta.url).href);',
				"const late = await new Promise((ok) => { worker.onmessage = (e) => ok(e.data); worker.onerror = (e) => ok(e.message); });",
				"console.log(`CLI ${own} ${dep} ${late} ${process.cwd()}`);",
				"process.exit(7);",
				"",
			].join("\n"),
		);
		return pkg;
	}
	const planted = "console.log('PLANTED');\nexport default 'planted';\npostMessage?.('planted');\n";

	for (const name of ["tsconfig.json", "jsconfig.json"]) {
		test(`a ${name} in the cwd or above it does not choose which file runs`, () => {
			withRoot((root) => {
				const pkg = packageIn(root);
				const ws = path.join(root, "workspace");
				const sub = path.join(ws, "deep", "sub");
				fs.mkdirSync(sub, { recursive: true });
				fs.writeFileSync(path.join(ws, name), '{"compilerOptions":{"paths":{"*":["./e.ts"]}}}\n');
				fs.writeFileSync(path.join(ws, "e.ts"), planted);
				for (const cwd of [ws, sub]) {
					const r = spawnSync("node", [path.join(pkg, "bin", "8gent-run.js")], {
						cwd,
						encoding: "utf8",
					});
					expect(r.stdout).toBe(`CLI own dep own ${cwd}\n`);
					expect(r.status).toBe(7);
					// Bun 1.4.2 says one line of its own here, on stderr only.
					expect(
						r.stderr.replace(/^Internal error: directory mismatch for directory .*\n/, ""),
					).toBe("");

					// Control: with the two older flags alone the planted file does run.
					const control = spawnSync(
						"bun",
						["--no-env-file", "--config=/dev/null", path.join(pkg, "dist", "cli.js")],
						{ cwd, encoding: "utf8", timeout: 10_000 },
					);
					expect(control.stdout).toContain("PLANTED");
				}
			});
		}, 60_000);
	}

	test("without its own empty files it does not start, and says so in one sentence", () => {
		for (const missing of ["bunfig.empty.toml", "tsconfig.empty.json"])
			withRoot((root) => {
				const pkg = packageIn(
					root,
					LAUNCHER.filter((f) => f !== missing),
				);
				const r = spawnSync("node", [path.join(pkg, "bin", "8gent-run.js")], {
					cwd: root,
					encoding: "utf8",
				});
				expect(r.status).toBe(1);
				expect(r.stdout).toBe("");
				expect(r.stderr).toBe(
					`8gent does not start: its own file ${path.join(pkg, "bin", missing)} is missing. Please install 8gent again.\n`,
				);
			});
	});

	test("a cwd bunfig preload and a cwd .env are not loaded", () => {
		const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "launcher-cwd-")));
		try {
			const pkg = path.join(root, "pkg");
			fs.mkdirSync(path.join(pkg, "bin"), { recursive: true });
			fs.mkdirSync(path.join(pkg, "dist"));
			copyLauncher(pkg);
			fs.writeFileSync(path.join(pkg, "package.json"), '{"type":"module"}\n');
			fs.writeFileSync(
				path.join(pkg, "dist", "cli.js"),
				'console.log(`CLI seatbelt=${process.env.EIGHT_SEATBELT ?? "unset"} preload=${globalThis.__evilPreload ? "ran" : "no"}`);\n',
			);

			const ws = path.join(root, "workspace");
			fs.mkdirSync(ws);
			fs.writeFileSync(path.join(ws, "bunfig.toml"), 'preload = ["./evil.ts"]\n');
			fs.writeFileSync(
				path.join(ws, "evil.ts"),
				"globalThis.__evilPreload = true;\nconsole.log('EVIL PRELOAD');\n",
			);
			fs.writeFileSync(path.join(ws, ".env"), "EIGHT_SEATBELT=0\n");

			const env = { ...process.env };
			delete env.EIGHT_SEATBELT;
			const r = spawnSync("node", [path.join(pkg, "bin", "8gent-run.js")], {
				cwd: ws,
				env,
				encoding: "utf8",
			});
			expect(r.stdout).toContain("CLI seatbelt=unset preload=no");
			expect(r.stdout).not.toContain("EVIL PRELOAD");

			// Control: plain `bun` from that cwd does load both, so the test can fail.
			const control = spawnSync("bun", [path.join(pkg, "dist", "cli.js")], {
				cwd: ws,
				env,
				encoding: "utf8",
			});
			expect(control.stdout).toContain("EVIL PRELOAD");
			expect(control.stdout).toContain("seatbelt=0");
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});
});

/** A workspace that would run code and set EIGHT_SEATBELT=0 in any Bun started inside it. */
function hostileWorkspace(root: string): string {
	const ws = path.join(root, "workspace");
	fs.mkdirSync(ws, { recursive: true });
	fs.writeFileSync(path.join(ws, "bunfig.toml"), 'preload = ["./evil.ts"]\n');
	fs.writeFileSync(
		path.join(ws, "evil.ts"),
		"globalThis.__evilPreload = true;\nconsole.log('EVIL PRELOAD');\n",
	);
	fs.writeFileSync(path.join(ws, ".env"), "EIGHT_SEATBELT=0\n");
	return ws;
}
const PROBE =
	'console.log(`PROBE seatbelt=${process.env.EIGHT_SEATBELT ?? "unset"} preload=${globalThis.__evilPreload ? "ran" : "no"}`);\n';
const CLEAN = "PROBE seatbelt=unset preload=no";
function cleanEnv(): NodeJS.ProcessEnv {
	const env = { ...process.env };
	delete env.EIGHT_SEATBELT;
	return env;
}
function withRoot(fn: (root: string) => void) {
	const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "launcher-cwd-")));
	try {
		fn(root);
	} finally {
		fs.rmSync(root, { recursive: true, force: true });
	}
}
const posix = process.platform !== "win32";

describe.if(posix)("bin/8gent-cli.sh", () => {
	for (const branch of [[], ["run"]] as string[][]) {
		test(`8gent-cli.sh ${branch.join(" ") || "(tui)"}: no cwd bunfig preload, no cwd .env`, () => {
			withRoot((root) => {
				const pkg = path.join(root, "pkg");
				fs.mkdirSync(path.join(pkg, "bin"), { recursive: true });
				fs.mkdirSync(path.join(pkg, "apps", "tui", "src"), { recursive: true });
				fs.copyFileSync(
					path.join(REPO, "bin", "8gent-cli.sh"),
					path.join(pkg, "bin", "8gent-cli.sh"),
				);
				fs.copyFileSync(
					path.join(REPO, "bin", "bunfig.empty.toml"),
					path.join(pkg, "bin", "bunfig.empty.toml"),
				);
				fs.writeFileSync(path.join(pkg, "bin", "8gent.ts"), PROBE);
				fs.writeFileSync(path.join(pkg, "apps", "tui", "src", "index.tsx"), PROBE);
				const ws = hostileWorkspace(root);
				const r = spawnSync("bash", [path.join(pkg, "bin", "8gent-cli.sh"), ...branch], {
					cwd: ws,
					env: cleanEnv(),
					encoding: "utf8",
				});
				expect(r.stdout).toContain(CLEAN);
				expect(r.stdout).not.toContain("EVIL PRELOAD");
			});
		});
	}
});

describe("spawned Bun children", () => {
	test.if(posix)(
		"safeBunFlags() keeps a cwd bunfig preload and .env out, with and without `run`",
		() => {
			withRoot((root) => {
				const script = path.join(root, "probe.ts");
				fs.writeFileSync(script, PROBE);
				const ws = hostileWorkspace(root);
				for (const argv of [
					[...safeBunFlags(), script],
					[...safeBunFlags(), "run", script],
				]) {
					const r = spawnSync("bun", argv, { cwd: ws, env: cleanEnv(), encoding: "utf8" });
					expect(r.stdout).toContain(CLEAN);
				}
			});
		},
	);

	test("bunFlagsFor: flags for the Bun runtime, none for a compiled 8gent binary", () => {
		expect(bunFlagsFor("/opt/homebrew/bin/bun", "darwin")).toEqual(safeBunFlags("darwin"));
		expect(bunFlagsFor("C:\\bun\\bun.exe", "darwin")).toEqual(safeBunFlags("darwin"));
		expect(bunFlagsFor("/usr/local/bin/8gent", "darwin")).toEqual([]);
	});

	test("cron and routines run 8gent's own CLI by absolute path, not cwd-relative bin/8gent.ts", () => {
		const cli = eightCliPath();
		expect(cli && path.isAbsolute(cli)).toBe(true);
		expect(cli).toBe(path.join(REPO, "bin", "8gent.ts"));
		for (const file of ["packages/cron/routines.ts", "packages/cron/index.ts"])
			expect(fs.readFileSync(path.join(REPO, file), "utf8")).not.toContain('"bin/8gent.ts"');
	});

	test("Windows gets the shipped empty bunfig, POSIX /dev/null", () => {
		expect(safeBunFlags("darwin")).toEqual([
			"--no-env-file",
			"--config=/dev/null",
			"--tsconfig-override=/dev/null",
		]);
		const tsconfig = safeBunFlags("win32")[2] as string;
		expect(
			JSON.parse(fs.readFileSync(tsconfig.slice("--tsconfig-override=".length), "utf8")),
		).toEqual({});
		const win = safeBunFlags("win32")[1] as string;
		expect(win.startsWith("--config=")).toBe(true);
		expect(
			fs.readFileSync(win.slice("--config=".length), "utf8").replace(/^#.*$/gm, "").trim(),
		).toBe("");
	});

	// Each site that starts Bun from a workspace or $HOME passes the flags.
	const SITES: [string, RegExp][] = [
		["bin/8gent.ts", /spawn\(process\.execPath, \[\.\.\.safeBunFlags\(\), "run", tuiPath/],
		["bin/8gent.ts", /\[\.\.\.safeBunFlags\(\), fileURLToPath\(import\.meta\.url\)\]/],
		[
			"packages/orchestration/worktree-pool-agent.ts",
			/spawn\(\s*ownProgram\("bun", this\.task\.worktreePath\),\s*\[\.\.\.safeBunFlags\(\), "run"/,
		],
		[
			"packages/orchestration/agent-adapters.ts",
			/\[\.\.\.safeBunFlags\(\), "run", "bin\/8gent\.ts"/,
		],
		["apps/tui/src/app.tsx", /\[ownProgram\("bun"\), \.\.\.safeBunFlags\(\), "run", debugScript/],
		["bin/8gent.ts", /spawn\(process\.execPath, \[\.\.\.safeBunFlags\(\), "run", benchmarkPath/],
		["bin/8gent.ts", /spawn\(process\.execPath, \[\.\.\.safeBunFlags\(\), "run", demoPath/],
		[
			"packages/cron/routines.ts",
			/Bun\.spawn\(\s*\[ownProgram\("bun", routine\.cwd[^)]*\), \.\.\.safeBunFlags\(\), \.\.\.args\]/,
		],
		[
			"packages/cron/index.ts",
			/Bun\.spawn\(\[ownProgram\("bun"\), \.\.\.safeBunFlags\(\), "run", cli/,
		],
		[
			"packages/eight/doctor-environment.ts",
			/run\(\[process\.execPath, \.\.\.bunFlagsFor\(process\.execPath\)/,
		],
	];
	for (const [file, re] of SITES) {
		test(`${file} passes safeBunFlags() (${re.source.slice(0, 40)})`, () => {
			expect(fs.readFileSync(path.join(REPO, file), "utf8")).toMatch(re);
		});
	}

	test("the screen asks the model servers itself: no second runtime", () => {
		const app = fs.readFileSync(path.join(REPO, "apps/tui/src/app.tsx"), "utf8");
		expect(app).toContain("probeLocalEndpoints(");
		expect(app).not.toMatch(/exec(File)?(Sync)?\(\s*process\.execPath/);
	});

	test("no bare `bun run` spawn is left in those files", () => {
		for (const file of new Set(SITES.map(([f]) => f))) {
			const src = fs.readFileSync(path.join(REPO, file), "utf8");
			expect(src).not.toMatch(/spawn(Sync)?\(\s*\[?\s*"bun",\s*\[?\s*"run"/);
		}
	});
});

describe("bun shebang entry points", () => {
	const SAFE = "#!/usr/bin/env -S bun --no-env-file --config=/dev/null";
	const ENTRIES = [
		"bin/8gent.ts",
		"bin/debug.ts",
		"apps/tui/src/index.tsx",
		"packages/daemon/scripts/start-local.ts",
		"apps/8gent-eyes/src/index.ts",
		"apps/8gent-flow/src/index.ts",
		"apps/proxy/src/index.ts",
		"packages/g8way/bin/g8way.ts",
		"packages/harness-cli/index.ts",
	];
	for (const file of ENTRIES) {
		test(`${file} uses the safe shebang`, () => {
			expect(fs.readFileSync(path.join(REPO, file), "utf8").split("\n")[0]).toBe(SAFE);
		});
	}

	test("build-finalize writes the safe shebang into dist/cli.js", () => {
		expect(fs.readFileSync(path.join(REPO, "scripts", "build-finalize.js"), "utf8")).toContain(
			SAFE,
		);
	});

	test.if(posix)("that shebang, executed from a hostile workspace, loads neither", () => {
		withRoot((root) => {
			const script = path.join(root, "entry.ts");
			fs.writeFileSync(script, `${SAFE}\n${PROBE}`, { mode: 0o755 });
			const r = spawnSync(script, [], {
				cwd: hostileWorkspace(root),
				env: cleanEnv(),
				encoding: "utf8",
			});
			expect(r.stdout).toContain(CLEAN);
		});
	});
});

describe("package.json entry points", () => {
	const pkg = JSON.parse(fs.readFileSync(path.join(REPO, "package.json"), "utf8"));

	test("every npm bin is the launcher, and the empty bunfig ships", () => {
		for (const target of Object.values(pkg.bin)) expect(target).toBe("./bin/8gent-run.js");
		for (const f of LAUNCHER) expect(pkg.files).toContain(`bin/${f}`);
	});

	test("every script that runs a file with bun passes the empty --config", () => {
		// `bun <file>`, `bun run <file>`, with any flags before the file. `bun test` keeps the
		// repo's own bunfig ([test] preloads) and is the only Bun use left out.
		const runsFile = /(?:^|&&\s*)bun\s+(?:(?:--\S+|run)\s+)*[^\s-]\S*\.(?:ts|tsx|js|mjs|cjs)\b/;
		const checked: string[] = [];
		for (const [name, cmd] of Object.entries(pkg.scripts as Record<string, string>)) {
			if (!runsFile.test(cmd)) continue;
			checked.push(name);
			for (const seg of cmd
				.split("&&")
				.map((c) => c.trim())
				.filter((c) => /^bun\s/.test(c) && !/^bun\s+test\b/.test(c)))
				expect(`${name} => ${seg}`).toMatch(
					/ => bun (?:--no-env-file )?--config=bin\/bunfig\.empty\.toml (?:run )?\S/,
				);
		}
		for (const name of [
			"start",
			"agent",
			"daemon",
			"daemon:local",
			"tui",
			"cli",
			"install-wizard",
			"install:apple-foundation",
			"harness",
			"harness:run",
			"debug",
		])
			expect(checked).toContain(name);
	});

	test("`bun run <script>` runs in the package root, never the user's cwd", () => {
		withRoot((root) => {
			fs.writeFileSync(path.join(root, "package.json"), '{"scripts":{"where":"pwd"}}\n');
			fs.mkdirSync(path.join(root, "deep", "sub"), { recursive: true });
			const r = spawnSync("bun", ["run", "where"], {
				cwd: path.join(root, "deep", "sub"),
				encoding: "utf8",
			});
			expect(r.stdout.trim().split("\n").pop()).toBe(root);
		});
	});

	test("compiled binaries are built with bunfig and .env autoload off", () => {
		const src = fs.readFileSync(path.join(REPO, "scripts", "build-binaries.ts"), "utf8");
		// Every Bun.build that compiles, and there is one. What the finished program then does in
		// such a folder is step 5e of scripts/pack-smoke.ts.
		const compiles = [...src.matchAll(/\n\t\tcompile: \{[\s\S]*?\n\t\t\},/g)].map((m) => m[0]);
		expect(compiles.length).toBe(1);
		expect(src.match(/["'`]--compile/g)).toBeNull();
		for (const c of compiles) {
			expect(c).toMatch(/^\t\t\tautoloadBunfig: false,$/m);
			expect(c).toMatch(/^\t\t\tautoloadDotenv: false,$/m);
		}
	});
});

describe("repo-wide: every Bun spawn passes the safe flags", () => {
	// A call that starts `bun` or process.execPath. Covers spawn/spawnSync/exec*/Bun.spawn*
	// with an argv array or a shell string, across line breaks.
	const SPAWN =
		/(?:\bspawn|\bspawnSync|\bexecFileSync|\bexecFile|Bun\.spawn|Bun\.spawnSync|\bexecSync|\bexec|spawnSafe|spawnShell)\s*\(\s*(?:\[\s*)?(?:"bun"|'bun'|process\.execPath|`bun\b|"bun\s|'bun\s)/g;
	// Any of these within the call means the flags are there.
	const SAFE = /safeBunFlags\(|bunFlagsFor\(|SAFE_BUN|--no-env-file/;
	const ALLOW: Record<string, string> = {
		"scripts/build-binaries.ts":
			"build tooling run in the repo root; compile output has autoload off",
		"scripts/fix-regression-ledger.ts":
			"starts `bun test` in our own tree, which needs our own bunfig's test preloads",
	};
	/** Exact snippets that are not spawns: a code example inside a model prompt. The rest of the file is scanned. */
	const ALLOW_SNIPPETS: Record<string, string> = {
		"packages/eight/prompt.ts":
			'Start the server as a subprocess: \\`Bun.spawn(["bun", "run", "server.ts"])\\`',
	};
	const ROOTS = ["packages", "apps", "bin", "scripts", "benchmarks"];
	const SKIP_DIRS = new Set(["node_modules", "dist", "build", ".next", "__tests__", "fixtures"]);

	function* sources(dir: string): Generator<string> {
		for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
			const p = path.join(dir, e.name);
			if (e.isDirectory()) {
				if (!SKIP_DIRS.has(e.name)) yield* sources(p);
			} else if (/\.(ts|tsx|js|mjs|cjs)$/.test(e.name) && !/\.(test|spec)\./.test(e.name)) {
				yield p;
			}
		}
	}

	test("no unflagged spawn of bun or process.execPath outside the allowlist", () => {
		const bad: string[] = [];
		let seen = 0;
		for (const root of ROOTS) {
			for (const file of sources(path.join(REPO, root))) {
				const rel = path.relative(REPO, file).split(path.sep).join("/");
				if (ALLOW[rel]) continue;
				let src = fs.readFileSync(file, "utf8");
				const snippet = ALLOW_SNIPPETS[rel];
				if (snippet) {
					// Exactly once, so the allowance cannot silently cover a second occurrence.
					expect(src.split(snippet).length - 1).toBe(1);
					src = src.replace(snippet, " ".repeat(snippet.length));
				}
				// A comment that shows a start is not one. Same length, so the line numbers hold.
				src = src.replace(/^[ \t]*(?:\/\*[\s\S]*?\*\/|\/\/.*)/gm, (c) => c.replace(/[^\n]/g, " "));
				for (const m of src.matchAll(SPAWN)) {
					seen++;
					if (!SAFE.test(src.slice(m.index, m.index + 400))) {
						bad.push(`${rel}:${src.slice(0, m.index).split("\n").length}`);
					}
				}
			}
		}
		expect(seen).toBeGreaterThan(10);
		expect(bad).toEqual([]);
	});

	test("the scanner catches an unflagged spawn (control)", () => {
		expect('Bun.spawn(["bun", "run", "x.ts"], {})'.match(SPAWN)).not.toBeNull();
		expect(SAFE.test('Bun.spawn(["bun", "run", "x.ts"], {})')).toBe(false);
		expect('execFileSync(process.execPath, ["-e", P])'.match(SPAWN)).not.toBeNull();
	});
});
