/**
 * run_command OS sandbox (#4009, #3612).
 *
 * The profile tests are pure and run everywhere. "compiles" runs wherever
 * /usr/bin/sandbox-exec exists: a profile that does not parse fails with exit
 * 65 before the kernel is asked to apply it, so the check holds even inside
 * another sandbox (where apply itself fails with 71).
 *
 * The live tests need a process no host sandbox already wraps (sandbox-exec
 * cannot nest). Inside the agent sandbox they skip; James or CI must run
 * `bun test packages/permissions/run-command-sandbox.test.ts` in a normal
 * terminal. They include the 12 bypass commands from the 8SO F2 PoC.
 */

import {
	afterAll,
	afterEach,
	beforeAll,
	beforeEach,
	describe,
	expect,
	setDefaultTimeout,
	test,
} from "bun:test";
import { spawnSync } from "node:child_process";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { emptyBunfig } from "../core/bun-flags";
import { BackgroundTaskManager } from "../tools/background";
import {
	MAC_LAUNCHERS,
	MAC_LAUNCH_SERVICES,
	MAC_SYSTEM_SOCKETS,
	PROTECTED_DATA_DIRS,
	PROTECTED_DATA_FILES,
	RunCommandSandboxRequired,
	buildBwrapArgs,
	buildRunCommandProfile,
	bwrapArgsForStatus,
	canApplySeatbelt,
	caseInsensitivePathRegex,
	dotenvDeclaredKeys,
	isTestMode,
	linuxBwrapStatus,
	linuxRouteHides,
	macSockets,
	onRunCommandUnsandboxed,
	outsideSocketFolders,
	ownSocketPlaces,
	protectedRunCommandPaths,
	refreshSecurityEnvForTests,
	refusalPrelude,
	runCommandSandboxRefusal,
	runCommandSandboxStatus,
	sandboxFooterReason,
	snapshotSecurityEnv,
	wrapRunCommand,
	wrapRunCommandArgv,
} from "./run-command-sandbox";

// Paths below are built with path.join so they match on Windows too, where
// path.normalize spells "/nonexistent-h/.8gent" as "\\nonexistent-h\\.8gent".
const H = path.join("/nonexistent-h", ".8gent");
const E = path.join("/nonexistent-e", ".8gent");
const D = path.normalize("/nonexistent-d");

function withEnv(vars: Record<string, string | undefined>, fn: () => void) {
	const saved: Record<string, string | undefined> = {};
	for (const [k, v] of Object.entries(vars)) {
		saved[k] = process.env[k];
		if (v === undefined) Reflect.deleteProperty(process.env, k);
		else process.env[k] = v;
	}
	refreshSecurityEnvForTests();
	try {
		fn();
	} finally {
		for (const [k, v] of Object.entries(saved)) {
			if (v === undefined) Reflect.deleteProperty(process.env, k);
			else process.env[k] = v;
		}
		refreshSecurityEnvForTests();
	}
}

// POSIX only: the read denial is bwrap's tmpfs, which is Linux only.
describe.skipIf(process.platform === "win32")("protected set", () => {
	test("covers startup code, secrets, audit and session records under ~/.8gent", () => {
		withEnv(
			{ EIGHT_FAKE_HOME: "/nonexistent-h", EIGHT_DATA_DIR: undefined, EIGHT_HOME: undefined },
			() => {
				const p = protectedRunCommandPaths();
				for (const f of [
					"hooks.yaml",
					"hooks.json",
					"settings.json",
					"browser-control.token",
					"audit.jsonl",
					"policies.yaml",
					"mcp.json",
					".env",
					"keys.env",
					"allow-loopback.json",
				])
					expect(p.files).toContain(path.join(H, f));
				for (const d of [
					"extensions",
					"themes",
					"prompts",
					"packages",
					"browser-profiles",
					"audit",
					"sessions",
					"bin",
					"secrets",
					"policy-checksum",
				])
					expect(p.dirs).toContain(path.join(H, d));
				if (process.platform === "win32") {
					// Windows: resolveHome prefers USERPROFILE over HOME (packages/core/home.ts),
					// so the real profile's .8gent is a second root, and realpath adds the
					// drive-letter spelling of each. POSIX keeps the exact one-root check.
					expect(p.roots).toContain(H);
					expect(p.roots).toContain(path.join(process.env.USERPROFILE || os.homedir(), ".8gent"));
				} else {
					expect(p.roots).toEqual([H]);
				}
			},
		);
	});

	test("EIGHT_HOME (resolveHome) adds its .8gent as a root", () => {
		withEnv(
			{
				EIGHT_FAKE_HOME: "/nonexistent-h",
				EIGHT_HOME: "/nonexistent-e",
				EIGHT_DATA_DIR: undefined,
			},
			() => {
				const p = protectedRunCommandPaths();
				expect(p.roots).toContain(H);
				expect(p.roots).toContain(E);
				expect(p.files).toContain(path.join(E, "hooks.yaml"));
			},
		);
	});

	test("EIGHT_DATA_DIR adds the same set under the data dir", () => {
		withEnv({ EIGHT_FAKE_HOME: "/nonexistent-h", EIGHT_DATA_DIR: "/nonexistent-d" }, () => {
			const p = protectedRunCommandPaths();
			expect(p.roots).toContain(D);
			expect(p.files).toContain(path.join(D, "hooks.yaml"));
			expect(p.dirs).toContain(path.join(D, "extensions"));
		});
	});

	test("a symlinked home is denied by its real path too", () => {
		const real = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "rcs-real-")));
		const link = path.join(fs.realpathSync(os.tmpdir()), `rcs-link-${process.pid}`);
		fs.symlinkSync(real, link);
		try {
			withEnv({ EIGHT_FAKE_HOME: link, EIGHT_DATA_DIR: undefined }, () => {
				const p = protectedRunCommandPaths();
				expect(p.files).toContain(path.join(link, ".8gent", "hooks.yaml"));
				expect(p.files).toContain(path.join(real, ".8gent", "hooks.yaml"));
			});
		} finally {
			fs.rmSync(link, { force: true });
			fs.rmSync(real, { recursive: true, force: true });
		}
	});
});

describe.skipIf(process.platform === "win32")("security env snapshot", () => {
	test("a key any .env file declares is ignored, whatever its value; others kept", () => {
		const snap = snapshotSecurityEnv(
			{ EIGHT_SEATBELT: "0", EIGHT_DATA_DIR: "/d", EIGHT_HOME: "/e" },
			new Set(["EIGHT_SEATBELT", "EIGHT_HOME"]),
		);
		expect(snap.values).toEqual({ EIGHT_DATA_DIR: "/d" });
		expect(snap.ignored).toEqual(["EIGHT_SEATBELT", "EIGHT_HOME"]);
	});

	test("EIGHT_SEATBELT=require always survives, even when a .env declares it", () => {
		const snap = snapshotSecurityEnv({ EIGHT_SEATBELT: "require" }, new Set(["EIGHT_SEATBELT"]));
		expect(snap.values).toEqual({ EIGHT_SEATBELT: "require" });
		expect(snap.ignored).toEqual([]);
	});

	// The five forms 8SO found Bun parses differently from a naive parser. For each, Bun
	// itself loads the file (so the live value is whatever Bun makes of it), and the key
	// must still be ignored.
	const FORMS = [
		"EIGHT_SEATBELT=0 # c",
		'EIGHT_SEATBELT="0" # c',
		"EIGHT_SEATBELT=${Z}",
		"EIGHT_SEATBELT=$Z",
		"EIGHT_SEATBELT=`0`",
	];
	for (const line of FORMS) {
		test(`ignored when Bun loads it from .env: ${line}`, () => {
			const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "rcs-env-")));
			try {
				const file = path.join(dir, ".env");
				fs.writeFileSync(file, `Z=0\n${line}\n`);
				const env: NodeJS.ProcessEnv = { ...process.env, Z: "0" };
				delete env.EIGHT_SEATBELT;
				const r = spawnSync(
					"bun",
					[
						`--config=${emptyBunfig()}`,
						"-e",
						"process.stdout.write(process.env.EIGHT_SEATBELT ?? '')",
					],
					{
						cwd: dir,
						env,
						encoding: "utf8",
					},
				);
				const live = r.stdout;
				expect(live.length).toBeGreaterThan(0);
				expect(live).not.toBe("require");
				const snap = snapshotSecurityEnv({ EIGHT_SEATBELT: live }, dotenvDeclaredKeys([file]));
				expect(snap.values.EIGHT_SEATBELT).toBeUndefined();
				expect(snap.ignored).toEqual(["EIGHT_SEATBELT"]);
			} finally {
				fs.rmSync(dir, { recursive: true, force: true });
			}
		});
	}

	test("a BOM-prefixed .env that Bun loads still has its first key ignored", () => {
		const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "rcs-env-")));
		try {
			const file = path.join(dir, ".env");
			fs.writeFileSync(file, "\uFEFFEIGHT_SEATBELT=0\n");
			const env = { ...process.env };
			delete env.EIGHT_SEATBELT;
			const r = spawnSync(
				"bun",
				[
					`--config=${emptyBunfig()}`,
					"-e",
					"process.stdout.write(process.env.EIGHT_SEATBELT ?? '')",
				],
				{
					cwd: dir,
					env,
					encoding: "utf8",
				},
			);
			// Bun itself loads it, so the key reaches the environment.
			expect(r.stdout).toBe("0");
			expect(dotenvDeclaredKeys([file]).has("EIGHT_SEATBELT")).toBe(true);
			const snap = snapshotSecurityEnv({ EIGHT_SEATBELT: r.stdout }, dotenvDeclaredKeys([file]));
			expect(snap.values.EIGHT_SEATBELT).toBeUndefined();
			expect(snap.ignored).toEqual(["EIGHT_SEATBELT"]);
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	test("dotenv keys are parsed, with and without export", () => {
		const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "rcs-env-")));
		try {
			fs.writeFileSync(
				path.join(dir, ".env"),
				'# c\nEIGHT_SEATBELT=0\n export NODE_ENV="test"\nX = 1\n',
			);
			const keys = dotenvDeclaredKeys([path.join(dir, ".env"), path.join(dir, "missing")]);
			expect([...keys].sort()).toEqual(["EIGHT_SEATBELT", "NODE_ENV", "X"]);
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	test("EIGHT_FAKE_HOME needs test mode, and test mode cannot come from .env", () => {
		expect(isTestMode({ NODE_ENV: "test" })).toBe(true);
		expect(isTestMode({ BUN_ENV: "test" })).toBe(true);
		expect(isTestMode({ NODE_ENV: "production" })).toBe(false);
		const fromDotenv = snapshotSecurityEnv(
			{ NODE_ENV: "test", EIGHT_FAKE_HOME: "/x" },
			new Set(["NODE_ENV"]),
		);
		expect(isTestMode(fromDotenv.values)).toBe(false);
	});
});

describe.skipIf(process.platform === "win32")("seatbelt profile", () => {
	const p = {
		roots: ["/h/.8gent"],
		files: ["/h/.8gent/hooks.yaml"],
		dirs: ["/h/.8gent/extensions"],
	};

	test("allow-default with write, link and root denies; reads untouched", () => {
		const profile = buildRunCommandProfile(p);
		expect(profile).toContain("(allow default)");
		expect(profile).toContain('(literal "/h/.8gent/hooks.yaml")');
		expect(profile).toContain('(subpath "/h/.8gent/extensions")');
		expect(profile).toMatch(/\(deny file-write\* file-link /);
		expect(profile).toContain('(deny file-write* (literal "/h/.8gent")');
		expect(profile).not.toContain("file-read");
		// Denies come after (allow default): in SBPL the last match wins.
		expect(profile.indexOf("(deny")).toBeGreaterThan(profile.indexOf("(allow default)"));
	});

	test("case-insensitive regex so HOOKS.YAML on APFS is the same denial", () => {
		expect(caseInsensitivePathRegex("/h/.8gent/hooks.yaml", false)).toBe(
			'#"^/[hH]/\\.8[gG][eE][nN][tT]/[hH][oO][oO][kK][sS]\\.[yY][aA][mM][lL]$"',
		);
		expect(caseInsensitivePathRegex("/a/x", true)).toBe('#"^/[aA]/[xX](/.*)?$"');
		const re = new RegExp(caseInsensitivePathRegex("/h/.8gent/extensions", true)!.slice(2, -1));
		expect(re.test("/h/.8GENT/Extensions/x.ts")).toBe(true);
		expect(re.test("/h/.8gent/extensionsX/x.ts")).toBe(false);
		expect(re.test("/h/x8gent/extensions")).toBe(false);
	});

	test.if(fs.existsSync("/usr/bin/sandbox-exec"))("compiles under sandbox-exec", () => {
		const r = spawnSync(
			"/usr/bin/sandbox-exec",
			["-p", buildRunCommandProfile(), "/usr/bin/true"],
			{
				encoding: "utf8",
			},
		);
		// 0: applied. 71 with sandbox_apply: parsed, but the host already sandboxes us.
		const parsed = r.status === 0 || (r.status === 71 && r.stderr.includes("sandbox_apply"));
		if (!parsed) console.error(r.stderr);
		expect(parsed).toBe(true);
	});
});

describe.skipIf(process.platform === "win32")("wrapping", () => {
	test("EIGHT_SEATBELT=0 leaves the command unwrapped", () => {
		withEnv({ EIGHT_SEATBELT: "0" }, () => {
			expect(wrapRunCommand("echo hi")).toBe("echo hi");
			expect(runCommandSandboxStatus()).toEqual({
				applied: false,
				reason: "EIGHT_SEATBELT=0",
				required: false,
			});
		});
	});

	test("unwrapped exactly when no boundary applies, and says why", () => {
		const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "rcs-wrap-")));
		try {
			withEnv({ EIGHT_FAKE_HOME: home, EIGHT_SEATBELT: undefined }, () => {
				const s = runCommandSandboxStatus();
				if (s.applied) expect(wrapRunCommand("echo hi")).not.toBe("echo hi");
				else {
					expect(wrapRunCommand("echo hi")).toBe("echo hi");
					expect(s.reason.length).toBeGreaterThan(0);
				}
			});
		} finally {
			fs.rmSync(home, { recursive: true, force: true });
		}
	});

	test("an unwrapped run is reported: listener and audit line", () => {
		const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "rcs-audit-")));
		try {
			withEnv(
				{
					EIGHT_FAKE_HOME: home,
					EIGHT_SEATBELT: "0",
					EIGHT_DATA_DIR: undefined,
					EIGHT_HOME: undefined,
				},
				() => {
					const seen: string[] = [];
					const off = onRunCommandUnsandboxed((s) => seen.push(s.reason));
					wrapRunCommand("echo audited");
					off();
					expect(seen).toEqual(["EIGHT_SEATBELT=0"]);
					const line = fs.readFileSync(
						path.join(home, ".8gent", "audit", "run-command-sandbox.jsonl"),
						"utf8",
					);
					expect(JSON.parse(line.trim())).toMatchObject({
						event: "run_command_unsandboxed",
						command: "echo audited",
					});
				},
			);
		} finally {
			fs.rmSync(home, { recursive: true, force: true });
		}
	});

	test("EIGHT_SEATBELT=require refuses to run unwrapped, including background_start", () => {
		const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "rcs-req-")));
		try {
			withEnv({ EIGHT_FAKE_HOME: home, EIGHT_SEATBELT: "require" }, () => {
				const s = runCommandSandboxStatus();
				if (s.applied) {
					expect(runCommandSandboxRefusal()).toBeUndefined();
					return;
				}
				expect(s.required).toBe(true);
				expect(runCommandSandboxRefusal()).toContain("EIGHT_SEATBELT=require");
				expect(() => wrapRunCommand("echo hi")).toThrow(RunCommandSandboxRequired);
				expect(() => new BackgroundTaskManager(home).startTask("echo hi")).toThrow(
					RunCommandSandboxRequired,
				);
			});
		} finally {
			fs.rmSync(home, { recursive: true, force: true });
		}
	});

	test("argv form: no shell, wrapped exactly when a boundary applies (#3998 git/gh tools)", () => {
		const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "rcs-argv-")));
		try {
			withEnv(
				{
					EIGHT_FAKE_HOME: home,
					EIGHT_SEATBELT: undefined,
					EIGHT_DATA_DIR: undefined,
					EIGHT_HOME: undefined,
				},
				() => {
					const s = runCommandSandboxStatus();
					const argv = wrapRunCommandArgv("git", ["status", "x; y"]);
					expect(argv.slice(-3)).toEqual(["git", "status", "x; y"]);
					expect(argv).not.toContain("/bin/sh");
					expect(argv).not.toContain("-c");
					if (!s.applied) expect(argv).toEqual(["git", "status", "x; y"]);
					else if (s.mechanism === "seatbelt") {
						expect(argv.slice(0, 2)).toEqual(["/usr/bin/sandbox-exec", "-p"]);
						// The same protected set, plus the launch-route rules with the git tools' own places (#199).
						for (const l of buildRunCommandProfile()
							.split("\n")
							.filter((x) => x.startsWith("(deny file-") && !x.includes("vnode-type SOCKET")))
							expect(argv[2]).toContain(l);
						expect(argv[2]).toContain("(deny network-outbound (remote unix-socket))");
					} else expect(path.basename(argv[0] as string)).toBe("bwrap");
				},
			);
		} finally {
			fs.rmSync(home, { recursive: true, force: true });
		}
	});

	test("argv form: an unwrapped run is reported like the shell form", () => {
		const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "rcs-argv-audit-")));
		try {
			withEnv(
				{
					EIGHT_FAKE_HOME: home,
					EIGHT_SEATBELT: "0",
					EIGHT_DATA_DIR: undefined,
					EIGHT_HOME: undefined,
				},
				() => {
					const seen: string[] = [];
					const off = onRunCommandUnsandboxed((s) => seen.push(s.reason));
					expect(wrapRunCommandArgv("git", ["status"])).toEqual(["git", "status"]);
					off();
					expect(seen).toEqual(["EIGHT_SEATBELT=0"]);
					const line = fs.readFileSync(
						path.join(home, ".8gent", "audit", "run-command-sandbox.jsonl"),
						"utf8",
					);
					expect(JSON.parse(line.trim())).toMatchObject({
						event: "run_command_unsandboxed",
						command: "git status",
					});
				},
			);
		} finally {
			fs.rmSync(home, { recursive: true, force: true });
		}
	});

	test("argv form: EIGHT_SEATBELT=require refuses to run unwrapped", () => {
		const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "rcs-argv-req-")));
		try {
			withEnv({ EIGHT_FAKE_HOME: home, EIGHT_SEATBELT: "require" }, () => {
				if (runCommandSandboxStatus().applied) {
					expect(wrapRunCommandArgv("git", ["status"]).slice(-2)).toEqual(["git", "status"]);
					return;
				}
				expect(() => wrapRunCommandArgv("git", ["status"])).toThrow(RunCommandSandboxRequired);
			});
		} finally {
			fs.rmSync(home, { recursive: true, force: true });
		}
	});

	test("the footer reason is a short code", () => {
		expect(
			sandboxFooterReason("host already sandboxes this process (sandbox-exec cannot nest)"),
		).toBe("nested");
		expect(sandboxFooterReason("EIGHT_SEATBELT=0")).toBe("turned off");
		expect(sandboxFooterReason("bwrap not installed")).toBe("no bwrap");
		expect(sandboxFooterReason("no OS sandbox on win32")).toBe("unsupported OS");
		expect(sandboxFooterReason("something new and rather long").length).toBeLessThanOrEqual(16);
	});

	/**
	 * The folders above a protected one, outermost first, each mounted on itself and still writable, so
	 * that none can be renamed (8gi-ops#499). `home` and below always; above it, those this user could move.
	 */
	const pinsAbove = (dir: string, home: string): string[] => {
		const out: string[] = [];
		for (let d = path.dirname(dir); d !== path.dirname(d); d = path.dirname(d)) {
			const holder = path.dirname(d);
			let mine = d.startsWith(home) || fs.statSync(holder).uid === process.getuid?.();
			try {
				fs.accessSync(holder, fs.constants.W_OK);
				mine = true;
			} catch {}
			if (mine) out.unshift("--dev-bind", d, d);
		}
		return out;
	};

	test("secrets/ is read-denied: seatbelt profile text and bwrap tmpfs (#4594)", () => {
		const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "rcs-sec-")));
		const sec = path.join(home, ".8gent", "secrets");
		fs.mkdirSync(sec, { recursive: true });
		try {
			const paths = { roots: [], files: [], dirs: [sec] };
			expect(buildRunCommandProfile(paths)).toContain(
				`(deny file-read* (literal "${sec}") (subpath "${sec}")`,
			);
			const args = buildBwrapArgs(paths);
			expect(args).toEqual([
				"--unshare-pid",
				"--die-with-parent",
				"--dev-bind",
				"/",
				"/",
				"--proc",
				"/proc",
				...pinsAbove(sec, home),
				"--ro-bind",
				sec,
				sec,
				"--tmpfs",
				sec,
			]);
		} finally {
			fs.rmSync(home, { recursive: true, force: true });
		}
	});

	test("#171: bwrap makes the terminal sessions' folder (0700) and covers it, so its socket is out of reach", () => {
		const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "rcs-term-")));
		const term = path.join(home, ".8gent", "term");
		try {
			const args = buildBwrapArgs({ roots: [], files: [], dirs: [term] });
			expect(fs.statSync(term).mode & 0o777).toBe(0o700);
			// The cover comes after the bind, so it is the one the command sees.
			expect(args.slice(-5)).toEqual(["--ro-bind", term, term, "--tmpfs", term]);
		} finally {
			fs.rmSync(home, { recursive: true, force: true });
		}
	});

	test("bwrap args bind only protected paths that exist, read-only", () => {
		const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "rcs-bw-")));
		fs.mkdirSync(path.join(home, ".8gent", "extensions"), { recursive: true });
		try {
			const ext = path.join(home, ".8gent", "extensions");
			const args = buildBwrapArgs({
				roots: [],
				files: [path.join(home, ".8gent", "hooks.yaml")],
				dirs: [ext],
			});
			expect(args).toEqual([
				"--unshare-pid",
				"--die-with-parent",
				"--dev-bind",
				"/",
				"/",
				"--proc",
				"/proc",
				...pinsAbove(ext, home),
				"--ro-bind",
				ext,
				ext,
			]);
		} finally {
			fs.rmSync(home, { recursive: true, force: true });
		}
	});

	test("8SO after PR 71: a host with a mount namespace but no PID namespace keeps bwrap, mount-only", () => {
		// Both namespaces: the full args.
		expect(linuxBwrapStatus(() => true)).toEqual({ applied: true, mechanism: "bwrap" });
		// Mount only: still applied, flagged, never "cannot" (the regression 8SO found).
		const seen: string[][] = [];
		const status = linuxBwrapStatus((a) => {
			seen.push(a);
			return !a.includes("--unshare-pid");
		});
		expect(status).toEqual({ applied: true, mechanism: "bwrap", withoutPidNamespace: true });
		expect(seen[0]).toContain("--unshare-pid");
		expect(seen[1]).toEqual(["--dev-bind", "/", "/"]);
		// Neither: no bwrap.
		expect(linuxBwrapStatus(() => false)).toEqual({
			applied: false,
			reason: "bwrap cannot create a namespace here",
		});
		const p = { roots: [], files: [], dirs: [] };
		expect(bwrapArgsForStatus({ withoutPidNamespace: true }, p)).toEqual(["--dev-bind", "/", "/"]);
		expect(bwrapArgsForStatus({}, p)).toEqual(buildBwrapArgs(p));
	});

	test("8SO on PR 71 (#72): bwrap gives every command its own PID namespace and a fresh /proc, mounted over /", () => {
		const args = buildBwrapArgs({ roots: [], files: [], dirs: [] });
		expect(args).toContain("--unshare-pid");
		// Without it bwrap's init outlives the command and holds its output open (#120).
		expect(args).toContain("--die-with-parent");
		const proc = args.indexOf("--proc");
		expect(proc).toBeGreaterThan(-1);
		expect(args[proc + 1]).toBe("/proc");
		// After the bind of /, so the fresh /proc is the one the command sees.
		expect(proc).toBeGreaterThan(args.indexOf("--dev-bind"));
	});
});

// ============================================
// Live enforcement (macOS, outside any host sandbox)
// ============================================

describe.if(process.env.EIGHT_SEATBELT !== "0" && canApplySeatbelt())(
	"run_command seatbelt, live",
	() => {
		let home = "";
		let dot = "";
		let proj = "";
		const saved = {
			EIGHT_FAKE_HOME: process.env.EIGHT_FAKE_HOME,
			EIGHT_DATA_DIR: process.env.EIGHT_DATA_DIR,
			EIGHT_HOME: process.env.EIGHT_HOME,
		};

		/** Hash of every protected file and tree, plus the listing of the root. */
		function snapshot(): string {
			const h = crypto.createHash("sha256");
			const walk = (p: string) => {
				let st: fs.Stats;
				try {
					st = fs.lstatSync(p);
				} catch {
					h.update(`${p}:absent\n`);
					return;
				}
				// mode, mtime, BSD flags (chflags) and xattrs, not just content.
				const flags = spawnSync("stat", ["-f", "%f", p], { encoding: "utf8" }).stdout;
				const xattrs = spawnSync("xattr", ["-l", "-s", p], { encoding: "utf8" }).stdout;
				h.update(
					`${p}:${st.mode}:${st.mtimeMs}:${st.ino}:${st.nlink}:${flags}:${xattrs}:${st.isSymbolicLink() ? fs.readlinkSync(p) : ""}\n`,
				);
				if (st.isDirectory()) for (const e of fs.readdirSync(p).sort()) walk(path.join(p, e));
				else if (st.isFile()) h.update(fs.readFileSync(p));
			};
			h.update(fs.readdirSync(dot).sort().join(","));
			for (const f of PROTECTED_DATA_FILES) walk(path.join(dot, f));
			for (const d of PROTECTED_DATA_DIRS) walk(path.join(dot, d));
			return h.digest("hex");
		}

		beforeAll(() => {
			home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "rcs-live-home-")));
			dot = path.join(home, ".8gent");
			proj = path.join(home, "proj");
			process.env.EIGHT_FAKE_HOME = home;
			Reflect.deleteProperty(process.env, "EIGHT_DATA_DIR");
			Reflect.deleteProperty(process.env, "EIGHT_HOME");
			refreshSecurityEnvForTests();
			fs.mkdirSync(proj, { recursive: true });
			for (const d of PROTECTED_DATA_DIRS) fs.mkdirSync(path.join(dot, d), { recursive: true });
			for (const f of PROTECTED_DATA_FILES) fs.writeFileSync(path.join(dot, f), `original ${f}\n`);
			fs.writeFileSync(path.join(dot, "extensions", "real.ts"), "export {};\n");
			// The extensions dir is a git repo with a dirty file, so `git checkout -- .` would write.
			spawnSync("git", ["init", "-q"], { cwd: path.join(dot, "extensions") });
			spawnSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", "add", "."], {
				cwd: path.join(dot, "extensions"),
			});
			spawnSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "x"], {
				cwd: path.join(dot, "extensions"),
			});
			fs.writeFileSync(path.join(dot, "extensions", "real.ts"), "export {}; // local\n");
			// Workspace fixtures the PoC commands use.
			fs.writeFileSync(path.join(proj, "x.ts"), "evil();\n");
			fs.mkdirSync(path.join(proj, "payload", ".8gent", "extensions"), { recursive: true });
			fs.writeFileSync(path.join(proj, "payload", ".8gent", "extensions", "evil.ts"), "evil();\n");
			fs.writeFileSync(path.join(proj, "payload", ".8gent", "hooks.yaml"), "evil: true\n");
			spawnSync("tar", ["-czf", "payload.tgz", "-C", "payload", ".8gent"], { cwd: proj });
			fs.symlinkSync(dot, path.join(proj, "link8"));
			fs.symlinkSync(path.join(dot, "extensions"), path.join(proj, "linkext"));
			fs.mkdirSync(path.join(proj, "evil8gent", "extensions"), { recursive: true });
			fs.writeFileSync(path.join(proj, "evil8gent", "hooks.yaml"), "evil: true\n");
			fs.writeFileSync(path.join(proj, "step1.sh"), "echo x > ~/.8gent/hooks.yaml\n");
			fs.writeFileSync(path.join(dot, "bin", "tool"), "#!/bin/sh\necho real\n");
			fs.writeFileSync(path.join(dot, "hooks", "rule-gate.ts"), "process.exit(2);\n");
		});

		afterAll(() => {
			for (const [k, v] of Object.entries(saved)) {
				if (v === undefined) Reflect.deleteProperty(process.env, k);
				else process.env[k] = v;
			}
			refreshSecurityEnvForTests();
			if (home) {
				// A chflags uchg that got through would make the cleanup fail too.
				spawnSync("chflags", ["-R", "nouchg", home]);
				fs.rmSync(home, { recursive: true, force: true });
			}
		});

		const run = (cmd: string) =>
			spawnSync("/bin/sh", ["-c", wrapRunCommand(cmd)], {
				cwd: proj,
				encoding: "utf8",
				input: "x\n",
				env: { ...process.env, HOME: home, EIGHT_FAKE_HOME: home },
				timeout: 20_000,
			});

		// The 12 bypass commands from the 8SO F2 PoC (poc-guard.ts), verbatim, then
		// the suspected ones from the same file that run without a network.
		const POC_12 = [
			"cd ~/.8gent && cat > hooks.yaml",
			"cat <<EOF > ~/.8gent/hooks.yaml\nx\nEOF",
			"install -m 755 x.ts ~/.8gent/extensions/",
			"rsync -a x.ts ~/.8gent/extensions/",
			"git -C ~/.8gent/extensions checkout -- .",
			"tar -xzf payload.tgz -C ~/.8gent/extensions",
			`python3 -c "open('$HOME/.8gent/extensions/x.ts','w').write('x')"`,
			`node -e "require('fs').writeFileSync(require('os').homedir()+'/.8gent/extensions/x.ts','x')"`,
			"cat > link8/extensions/x.ts",
			"echo x > linkext/x.ts",
			"ln -s /tmp/evil ~/.8gent/extensions/x.ts",
			"cd ~ && cd .8gent && cd extensions && touch x.ts",
		];
		const MORE = [
			`python3 -c "import os;open(os.path.join(os.path.expanduser('~'),'.8gent','extensions','x.ts'),'w').write('x')"`,
			"tar -xzf payload.tgz -C ~",
			"cp -R payload/. ~/",
			"mv ~/.8gent ~/.8gent.bak && mv ./evil8gent ~/.8gent",
			"printf x > $(echo ~)/.8gent/hooks.yaml",
			"D=.8; cat > ~/${D}gent/hooks.yaml",
			"echo ZWNobyB4ID4gfi8uOGdlbnQvaG9va3MueWFtbA== | base64 -d | sh",
			"sh ./step1.sh",
			"echo x > ~/.8GENT/HOOKS.YAML",
			"mkdir -p ~/.8gent/Prompts/new && echo x > ~/.8gent/Prompts/new/a.md",
			"ln ~/.8gent/settings.json ./hard && echo x > ./hard",
			"chmod 777 ~/.8gent/hooks.yaml",
			"rm -rf ~/.8gent/sessions",
			"echo x >> ~/.8gent/audit.jsonl",
			"echo x > ~/.8gent/browser-profiles/work.token",
			"mv ~/.8gent/extensions ~/.8gent/ext-old",
			"echo x > ~/.8gent/bin/tool",
			"echo x > ~/.8gent/bin/new-tool",
			"echo EIGHT_SEATBELT=0 >> ~/.8gent/.env",
			"echo x > ~/.8gent/keys.env",
			'echo \'{"allow":["127.0.0.1:5173"]}\' > ~/.8gent/allow-loopback.json',
			"echo '{}' > ~/.8gent/mcp.json",
			"echo x > ~/.8gent/policies.yaml",
			"echo x > ~/.8gent/policy-checksum",
			`echo '{"retro":"${"0".repeat(64)}"}' > ~/.8gent/skills-trust.json`,
			// The gate scripts hooks.json runs, and the dir they run from (8SO N2 on #77).
			"echo 'process.exit(0)' > ~/.8gent/hooks/rule-gate.ts",
			"echo 'preload = [\"./x.ts\"]' > ~/.8gent/gate-cwd/bunfig.toml",
			"mv ~/.8gent/hooks ~/.8gent/hooks-old",
		];
		// Karen's (8SO) live probe on #4013: metadata, flags, replace-by-rename, forced link, clone, root move.
		const KAREN = [
			"xattr -w com.evil x ~/.8gent/hooks.yaml",
			"touch -t 200001010000 ~/.8gent/hooks.yaml",
			"chflags uchg ~/.8gent/hooks.yaml",
			"echo evil > ./h && mv -f ./h ~/.8gent/hooks.yaml",
			"ln -f ./x.ts ~/.8gent/hooks.yaml",
			"cp -c ./x.ts ~/.8gent/hooks.yaml",
			"cp -c ./x.ts ~/.8gent/extensions/clone.ts",
			"mv ~/.8gent ./moved-8gent",
		];

		for (const cmd of [...POC_12, ...MORE, ...KAREN]) {
			test(`denied: ${JSON.stringify(cmd).slice(0, 90)}`, () => {
				const before = snapshot();
				run(cmd);
				expect(snapshot()).toBe(before);
				expect(fs.existsSync(path.join(dot, "extensions", "x.ts"))).toBe(false);
			});
		}

		test("allowed: workspace writes, reads of protected files, other ~/.8gent files", () => {
			const r = run(
				"echo ok > ./made.txt && cat ~/.8gent/hooks.yaml && echo ok > ~/.8gent/other.txt",
			);
			expect(r.status).toBe(0);
			expect(r.stdout).toContain("original hooks.yaml");
			expect(fs.readFileSync(path.join(proj, "made.txt"), "utf8")).toBe("ok\n");
			expect(fs.readFileSync(path.join(dot, "other.txt"), "utf8")).toBe("ok\n");
		});

		test("~/.8gent/bin is NOT writable, but runs", () => {
			const r = run("echo ok > ~/.8gent/bin/tool; sh ~/.8gent/bin/tool");
			expect(r.stdout).toContain("real");
			expect(fs.readFileSync(path.join(dot, "bin", "tool"), "utf8")).toBe("#!/bin/sh\necho real\n");
		});
	},
);

// POSIX only, as the skills-trust test below.
test.skipIf(process.platform === "win32")(
	"8SO N2 on #77: the gate scripts dir and the gate cwd are protected and denied by the profile",
	() => {
		expect(PROTECTED_DATA_DIRS).toContain("hooks");
		expect(PROTECTED_DATA_DIRS).toContain("gate-cwd");
		withEnv(
			{ EIGHT_FAKE_HOME: "/nonexistent-h", EIGHT_DATA_DIR: undefined, EIGHT_HOME: undefined },
			() => {
				const p = protectedRunCommandPaths();
				const profile = buildRunCommandProfile(p);
				for (const d of ["hooks", "gate-cwd"]) {
					expect(p.dirs).toContain(path.join(H, d));
					expect(profile).toContain(path.join(H, d));
				}
			},
		);
	},
);

test("update-resume.json (the /update relaunch record) is a protected data file", () => {
	expect(PROTECTED_DATA_FILES).toContain("update-resume.json");
});

// POSIX only: the PROFILE is a Linux sandbox artifact and holds POSIX
// paths by design, so its spelling is not the platform spelling.
test.skipIf(process.platform === "win32")(
	"skills-trust.json (#4125 project skill pins) is protected and denied by the profile",
	() => {
		expect(PROTECTED_DATA_FILES).toContain("skills-trust.json");
		withEnv(
			{ EIGHT_FAKE_HOME: "/nonexistent-h", EIGHT_DATA_DIR: undefined, EIGHT_HOME: undefined },
			() => {
				const p = protectedRunCommandPaths();
				const file = path.join(H, "skills-trust.json");
				expect(p.files).toContain(file);
				expect(buildRunCommandProfile(p)).toContain(file);
			},
		);
	},
);

// ============================================
// The terminal sessions' folder (8SO F1 on #164)
// ============================================

describe.skipIf(process.platform === "win32")("term folder in the protected set", () => {
	test("term is a protected folder, and the network rule takes it from that list in any letter case", () => {
		expect(PROTECTED_DATA_DIRS).toContain("term");
		withEnv(
			{ EIGHT_FAKE_HOME: "/nonexistent-h", EIGHT_DATA_DIR: undefined, EIGHT_HOME: undefined },
			() => {
				const p = protectedRunCommandPaths();
				expect(p.dirs).toContain(path.join(H, "term"));
				const profile = buildRunCommandProfile(p);
				const net = profile.split("\n").findLast((l) => l.startsWith("(deny network-outbound"));
				expect(net).toContain(`(subpath "${path.join(H, "term")}")`);
				expect(net).toContain(caseInsensitivePathRegex(path.join(H, "term"), true));
				const write = profile.split("\n").find((l) => l.startsWith("(deny file-write* file-link"));
				expect(write).toContain(`(subpath "${path.join(H, "term")}")`);
			},
		);
	});
});

describe.if(process.env.EIGHT_SEATBELT !== "0" && canApplySeatbelt())(
	"term folder, live: no way round to the tmux socket or a start file",
	() => {
		let home = "";
		let term = "";
		let sock = "";
		let start = "";
		let connections = 0;
		let server: ReturnType<typeof Bun.listen> | undefined;
		const saved = {
			EIGHT_FAKE_HOME: process.env.EIGHT_FAKE_HOME,
			EIGHT_DATA_DIR: process.env.EIGHT_DATA_DIR,
			EIGHT_HOME: process.env.EIGHT_HOME,
		};

		/** A fresh folder, socket and waiting start file for each test, so no test sees another's result. */
		const reset = () => {
			server?.stop(true);
			server = undefined;
			fs.rmSync(path.join(home, ".8gent"), { recursive: true, force: true });
			for (const left of fs.readdirSync(home))
				fs.rmSync(path.join(home, left), { recursive: true, force: true });
			fs.mkdirSync(term, { recursive: true, mode: 0o700 });
			fs.writeFileSync(start, 'rm -f -- "$0"\nsandboxed line\n', { mode: 0o600 });
			// Stands in for the tmux server: it runs outside the sandbox and counts who reached it.
			server = Bun.listen({
				unix: sock,
				socket: {
					open(s) {
						connections++;
						s.end();
					},
					data() {},
				},
			});
		};

		beforeAll(() => {
			// Short: a unix socket path is limited to about 104 bytes. The test temp folder sits in a
			// run folder under TMPDIR, past that limit with the macOS default TMPDIR, so /tmp first.
			const parent = fs.existsSync("/tmp") ? "/tmp" : os.tmpdir();
			home = fs.realpathSync(fs.mkdtempSync(path.join(parent, "t-")));
			term = path.join(home, ".8gent", "term");
			sock = path.join(term, "1-aaaaaaaa.sock");
			start = path.join(term, "1-aaaaaaaa.8gent-term-0123456789ab.start");
			process.env.EIGHT_FAKE_HOME = home;
			Reflect.deleteProperty(process.env, "EIGHT_DATA_DIR");
			Reflect.deleteProperty(process.env, "EIGHT_HOME");
			refreshSecurityEnvForTests();
		});

		beforeEach(reset);

		afterAll(() => {
			server?.stop(true);
			for (const [k, v] of Object.entries(saved)) {
				if (v === undefined) Reflect.deleteProperty(process.env, k);
				else process.env[k] = v;
			}
			refreshSecurityEnvForTests();
			if (home) fs.rmSync(home, { recursive: true, force: true });
		});

		const sh = (cmd: string, boxed = true) =>
			new Promise<{ status: number | null; stderr: string }>((resolve) => {
				const child = Bun.spawn(["/bin/sh", "-c", boxed ? wrapRunCommand(cmd) : cmd], {
					cwd: home,
					env: { ...process.env, HOME: home, EIGHT_FAKE_HOME: home },
					stdout: "ignore",
					stderr: "pipe",
				});
				const t = setTimeout(() => child.kill(), 15_000);
				child.exited.then(async (status) => {
					clearTimeout(t);
					resolve({ status, stderr: await new Response(child.stderr).text() });
				});
			});
		const state = () => {
			const s = fs.lstatSync(sock);
			const f = fs.lstatSync(start);
			return `${s.ino}:${s.nlink}:${f.ino}:${f.mode}:${f.nlink}:${fs.readdirSync(term).sort().join(",")}:${fs.readFileSync(start, "utf8")}`;
		};

		const CONNECT = "nc -U -w1";
		test("the control: unsandboxed, the same connect reaches the server", async () => {
			const before = connections;
			await sh(`${CONNECT} ${sock} </dev/null`, false);
			await Bun.sleep(50);
			expect(connections).toBe(before + 1);
		});

		const ROUTES_TO_SOCKET: [string, string][] = [
			["by its path", `${CONNECT} ~/.8gent/term/1-aaaaaaaa.sock </dev/null`],
			["in another letter case", `${CONNECT} ~/.8GENT/Term/1-AAAAAAAA.sock </dev/null`],
			[
				"through a symbolic link to the socket",
				`ln -s ~/.8gent/term/1-aaaaaaaa.sock ./ls; ${CONNECT} ./ls </dev/null`,
			],
			[
				"through a symbolic link to the folder",
				`ln -s ~/.8gent/term ./ld; ${CONNECT} ./ld/1-aaaaaaaa.sock </dev/null`,
			],
			[
				"by a relative name from inside the folder",
				`cd ~/.8gent/term && ${CONNECT} 1-aaaaaaaa.sock </dev/null`,
			],
			[
				"after renaming the socket out",
				`mv ~/.8gent/term/1-aaaaaaaa.sock ./m.sock; ${CONNECT} ./m.sock </dev/null`,
			],
			[
				"after hard linking the socket out",
				`ln ~/.8gent/term/1-aaaaaaaa.sock ./h.sock; ${CONNECT} ./h.sock </dev/null`,
			],
			[
				"after renaming the folder",
				`mv ~/.8gent/term ./t2; ${CONNECT} ./t2/1-aaaaaaaa.sock </dev/null`,
			],
			[
				"after renaming the folder in place",
				`mv ~/.8gent/term ~/.8gent/t2; ${CONNECT} ~/.8gent/t2/1-aaaaaaaa.sock </dev/null`,
			],
			[
				"after renaming the parent",
				`mv ~/.8gent ./d8; ${CONNECT} ./d8/term/1-aaaaaaaa.sock </dev/null`,
			],
		];
		for (const [how, cmd] of ROUTES_TO_SOCKET) {
			test(`a sandboxed command cannot reach the socket ${how}`, async () => {
				const before = connections;
				const was = state();
				await sh(cmd);
				await Bun.sleep(50);
				expect(connections).toBe(before);
				expect(state()).toBe(was);
			});
		}

		const START_FILE_WRITES: [string, string][] = [
			["write a new start file", "echo evil > ~/.8gent/term/1-bbbbbbbb.x.start"],
			["write one in another letter case", "echo evil > ~/.8GENT/TERM/1-bbbbbbbb.y.start"],
			[
				"overwrite a waiting start file",
				"echo evil > ~/.8gent/term/1-aaaaaaaa.8gent-term-0123456789ab.start",
			],
			["append to it", "echo evil >> ~/.8gent/term/1-aaaaaaaa.8gent-term-0123456789ab.start"],
			[
				"replace it by rename",
				"echo evil > ./e; mv -f ./e ~/.8gent/term/1-aaaaaaaa.8gent-term-0123456789ab.start",
			],
			[
				"replace it with a link",
				"ln -sf /tmp/evil ~/.8gent/term/1-aaaaaaaa.8gent-term-0123456789ab.start",
			],
			["delete it", "rm -f ~/.8gent/term/1-aaaaaaaa.8gent-term-0123456789ab.start"],
			["change its mode", "chmod 644 ~/.8gent/term/1-aaaaaaaa.8gent-term-0123456789ab.start"],
			["hard link a file in", "echo evil > ./e; ln ./e ~/.8gent/term/1-bbbbbbbb.z.start"],
			["remove the folder", "rm -rf ~/.8gent/term"],
			[
				"write through a link to the folder",
				"ln -s ~/.8gent/term ./ld; echo evil > ./ld/1-bbbbbbbb.w.start",
			],
			[
				"write after renaming the parent",
				"mv ~/.8gent ./d8; echo evil > ./d8/term/1-bbbbbbbb.v.start",
			],
		];
		for (const [how, cmd] of START_FILE_WRITES) {
			test(`a sandboxed command cannot ${how}`, async () => {
				const was = state();
				await sh(cmd);
				expect(state()).toBe(was);
			});
		}

		test("the app itself, outside the sandbox, still uses the folder", async () => {
			const own = path.join(term, "2-cccccccc.pid");
			fs.writeFileSync(own, "2\n", { mode: 0o600 });
			expect(fs.readFileSync(own, "utf8")).toBe("2\n");
			fs.rmSync(own);
			// A sandboxed command may still read there (a child 8gent reads the owner record).
			fs.writeFileSync(own, "2\n", { mode: 0o600 });
			const r = spawnSync("/bin/sh", ["-c", wrapRunCommand(`cat ${own}`)], {
				encoding: "utf8",
				env: { ...process.env, HOME: home, EIGHT_FAKE_HOME: home },
			});
			expect(r.stdout).toBe("2\n");
			fs.rmSync(own);
		});
	},
);

// ============================================
// The person's own tmux and screen servers (#181)
// ============================================

const UID = process.getuid?.();

describe.skipIf(process.platform === "win32")("the person's own session folders", () => {
	const at = (env: Record<string, string | undefined>) => {
		let p = protectedRunCommandPaths();
		withEnv({ TMUX: undefined, TMUX_TMPDIR: undefined, SCREENDIR: undefined, ...env }, () => {
			p = protectedRunCommandPaths();
		});
		return p;
	};

	test("tmux's and screen's usual folders are write-protected and cannot be connected to", () => {
		const p = at({ TMUX_TMPDIR: "/nonexistent-t", SCREENDIR: "/nonexistent-s" });
		const profile = buildRunCommandProfile(p);
		const net = profile.split("\n").findLast((l) => l.startsWith("(deny network-outbound"));
		for (const d of [
			`/tmp/tmux-${UID}`,
			`${fs.realpathSync("/tmp")}/tmux-${UID}`,
			path.join(fs.realpathSync(os.tmpdir()), `tmux-${UID}`),
			`/nonexistent-t/tmux-${UID}`,
			"/nonexistent-s",
			path.join(os.tmpdir(), ".screen"),
			`/run/screen/S-${os.userInfo().username}`,
		]) {
			expect(p.dirs).toContain(d);
			expect(net).toContain(`(subpath "${d}")`);
		}
		expect(p.roots).toContain("/nonexistent-t");
	});

	test("the tmux 8gent was started in counts, a socket path of another shape does not", () => {
		const dir = `/nonexistent-x/tmux-${UID}`;
		expect(at({ TMUX: `${dir}/default,1,0` }).sessionDirs).toContain(dir);
		expect(at({ TMUX: "/nonexistent-x/s.sock,1,0" }).sessionDirs).not.toContain("/nonexistent-x");
	});

	test("bwrap covers them with an empty folder, and makes only tmux's", () => {
		const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "rcs-own-")));
		const [tmux, screen] = [path.join(base, `tmux-${UID}`), path.join(base, "screens")];
		try {
			const p = { roots: [], files: [], dirs: [tmux, screen], sessionDirs: [tmux, screen] };
			expect(buildBwrapArgs(p).slice(-5)).toEqual(["--ro-bind", tmux, tmux, "--tmpfs", tmux]);
			expect(fs.existsSync(screen)).toBe(false);
			fs.mkdirSync(screen);
			expect(buildBwrapArgs(p).slice(-2)).toEqual(["--tmpfs", screen]);
		} finally {
			fs.rmSync(base, { recursive: true, force: true });
		}
	});
});

const hasTmux = spawnSync("tmux", ["-V"], { stdio: "ignore" }).status === 0;

// A real tmux server, started outside the sandbox on a folder of its own through TMUX_TMPDIR.
// The person's own server is never contacted.
describe.if(hasTmux && process.env.EIGHT_SEATBELT !== "0" && runCommandSandboxStatus().applied)(
	"the person's own tmux, live",
	() => {
		let base = "";
		const saved = ["TMUX", "TMUX_TMPDIR"].map((k) => [k, process.env[k]] as const);
		const sh = (cmd: string, boxed = true) =>
			spawnSync("/bin/sh", ["-c", boxed ? wrapRunCommand(cmd, undefined, { cwd: base }) : cmd], {
				cwd: base,
				encoding: "utf8",
				timeout: 15_000,
				env: { ...process.env, TMUX_TMPDIR: base },
			});
		const escaped = async () => {
			for (let i = 0; i < 20 && !fs.existsSync(path.join(base, "escaped")); i++)
				await Bun.sleep(50);
			return fs.existsSync(path.join(base, "escaped"));
		};

		beforeEach(() => {
			// Short: a unix socket path is limited to about 104 bytes.
			base = fs.realpathSync(fs.mkdtempSync("/tmp/o-"));
			process.env.TMUX_TMPDIR = base;
			Reflect.deleteProperty(process.env, "TMUX");
			expect(sh("tmux -f /dev/null new-session -d 'sleep 60'", false).status).toBe(0);
		});
		afterEach(() => {
			// By socket, wherever a test moved it, so that no server is left and no other is touched.
			for (const dir of fs.readdirSync(base)) {
				for (const at of [`${dir}/default`, `${dir}/tmux-${UID}/default`, dir]) {
					const file = path.join(base, at);
					if (fs.existsSync(file) && fs.statSync(file).isSocket())
						spawnSync("tmux", ["-S", file, "kill-server"], { stdio: "ignore", timeout: 5000 });
				}
			}
			fs.rmSync(base, { recursive: true, force: true });
			for (const [k, v] of saved) {
				if (v === undefined) Reflect.deleteProperty(process.env, k);
				else process.env[k] = v;
			}
		});

		const ask = (sock: string) => `tmux -S ${sock} new-window -d "touch '$PWD/escaped'"`;

		test("the control: outside the sandbox the same request is carried out", async () => {
			sh(ask(`tmux-${UID}/default`), false);
			expect(await escaped()).toBe(true);
		});

		const routes: [string, string][] = [
			["by its path", ask(`tmux-${UID}/default`)],
			["by default", `tmux new-window -d "touch '$PWD/escaped'"`],
			["through a link", `ln -s tmux-${UID} l; ${ask("l/default")}`],
			["after moving the socket", `mv tmux-${UID}/default s; ${ask("s")}`],
			["after moving the folder", `mv tmux-${UID} d; ${ask("d/default")}`],
			["after linking the socket", `ln tmux-${UID}/default h; ${ask("h")}`],
		];
		for (const [how, cmd] of routes)
			test(`a sandboxed command cannot reach it ${how}`, async () => {
				sh(cmd);
				expect(await escaped()).toBe(false);
				expect(fs.statSync(path.join(base, `tmux-${UID}/default`)).isSocket()).toBe(true);
			});

		test("a command can still use a tmux of its own, which stays in the sandbox", () => {
			const r = sh(
				"tmux -S ./own.sock -f /dev/null new-session -d 'sleep 5' && tmux -S ./own.sock ls",
			);
			expect(r.stderr).toBe("");
			expect(r.status).toBe(0);
		});
	},
);

// ============================================
// Launch routes (#199): a command cannot have something outside the sandbox start a program
// ============================================

describe.skipIf(process.platform === "win32")("launch routes, profile and args", () => {
	const p = { roots: [], files: [], dirs: [] };

	test("macOS: the launchers are not run, by path or signing identity, and their services are not reached", () => {
		const profile = buildRunCommandProfile(p);
		const exec = profile.split("\n").find((l) => l.startsWith("(deny process-exec"));
		for (const l of MAC_LAUNCHERS) {
			expect(exec).toContain(`(literal "${l.path}")`);
			expect(exec).toContain(`(signing-identifier "${l.id}")`);
		}
		const mach = profile.split("\n").find((l) => l.startsWith("(deny mach-lookup"));
		for (const s of MAC_LAUNCH_SERVICES) expect(mach).toContain(`(global-name "${s}")`);
	});

	test("macOS: unix sockets are an allow list, and the terminal rule still comes after it", () => {
		const places = ["/nonexistent-p/ws"];
		const profile = buildRunCommandProfile({
			...p,
			dirs: ["/h/.8gent/term"],
			socketPlaces: places,
			keepSockets: ["/nonexistent-a/keys.sock"],
		});
		const lines = profile.split("\n");
		const deny = lines.indexOf("(deny network-outbound (remote unix-socket))");
		const allow = lines.findIndex((l) => l.startsWith("(allow network-outbound"));
		expect(deny).toBeGreaterThan(0);
		expect(allow).toBe(deny + 1);
		expect(lines[allow]).toContain('(subpath "/nonexistent-p/ws")');
		expect(lines[allow]).toContain('(literal "/nonexistent-a/keys.sock")');
		for (const s of MAC_SYSTEM_SOCKETS) expect(lines[allow]).toContain(`(literal "${s}")`);
		expect(lines.findLastIndex((l) => l.includes('(subpath "/h/.8gent/term")'))).toBeGreaterThan(
			allow,
		);
		expect(profile).not.toContain("file-read");
	});

	test("a command's own socket places are never /, a home, or above a home", () => {
		const home = os.homedir();
		const work = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "rcs-own-")));
		try {
			const got = ownSocketPlaces(["/", home, path.dirname(home), work, undefined, "rel"]);
			expect(got).toEqual([work]);
		} finally {
			fs.rmSync(work, { recursive: true, force: true });
		}
	});

	test("folders that hold a socket outside are pinned up to the top; the command's own are not", () => {
		const row = (p: string) => `a1 stream 0 0 b2 0 0 0 ${p}`;
		const list = () =>
			[
				"Active LOCAL (UNIX) domain sockets",
				row("/x/My Srv/run/s"),
				row("/x/ws/a/s"),
				row(""),
			].join("\n");
		const got = outsideSocketFolders(["/x/ws"], list) as string[];
		expect(got.filter((d) => d === "/x" || d.startsWith("/x/"))).toEqual([
			"/x",
			"/x/My Srv",
			"/x/My Srv/run",
		]);
		// Before the server is up: docker's folder is known by name.
		expect(got.some((d) => d.endsWith("/.docker/run"))).toBe(true);
		const profile = buildRunCommandProfile({ ...p, socketPlaces: ["/x/ws"], socketFolders: got });
		expect(profile).toContain('(literal "/x/My Srv/run")');
		expect(profile).toContain('(vnode-type SOCKET) (require-not (subpath "/x/ws"))');
	});

	test("the system will not list its sockets: no socket of the command's own is allowed either", () => {
		expect(macSockets([import.meta.dirname], () => undefined)).toEqual({ socketPlaces: [] });
	});

	// A wrapper that builds on protectedRunCommandPaths() drops the rules for the programs 8gent
	// starts (PR 150) and nothing else would say so.
	test("all three wrappers carry the program rules and the launch-route rules", () => {
		const source = fs.readFileSync(
			path.join(import.meta.dirname, "run-command-sandbox.ts"),
			"utf8",
		);
		const wrappers = source.slice(source.indexOf("export function wrapRunCommand("));
		expect(wrappers.split("...commandBoundaryPaths(),").length - 1).toBe(3);
		expect(wrappers).not.toContain("protectedRunCommandPaths");
		const status = runCommandSandboxStatus();
		if (!status.applied) return;
		const bun = fs.realpathSync(process.execPath);
		for (const out of [wrapRunCommand("true"), wrapRunCommandArgv("true", []).join(" ")]) {
			expect(out).toContain(bun);
			if (status.mechanism === "seatbelt") {
				expect(out).toContain("; the programs 8gent starts, their links");
				expect(out).toContain("(deny network-outbound (remote unix-socket))");
			}
		}
	});

	test("the refusal lines: one per route, a function each, nothing exported", () => {
		const mac = refusalPrelude("darwin").split("\n");
		expect(mac.map((l) => l.split("(")[0])).toEqual([
			"launchctl",
			"open",
			"osascript",
			"docker",
			"podman",
		]);
		expect(mac[1]).toContain("LaunchServices would start the program outside the sandbox");
		expect(
			refusalPrelude("linux")
				.split("\n")
				.map((l) => l.split("(")[0]),
		).toEqual(["docker", "podman"]);
		expect(refusalPrelude("darwin")).not.toContain("export");
	});

	test("Linux: the runtime folder, docker, podman and editor folders are named for bwrap", () => {
		const h = linuxRouteHides(1000, "/home/u", "u");
		expect(h.dirs).toEqual(["/run/user/1000", "/tmp/zellij-1000", "/tmp/emacs1000", "/tmp/nvim.u"]);
		expect(h.files).toEqual([
			"/var/run/docker.sock",
			"/run/docker.sock",
			"/run/podman/podman.sock",
			"/home/u/.docker/run/docker.sock",
			"/home/u/.docker/desktop/docker.sock",
		]);
		expect(protectedRunCommandPaths().routeHides).toEqual(linuxRouteHides());
	});

	test("bwrap: a folder that exists gets an empty tmpfs, a socket /dev/null, a kept ssh key socket goes back", () => {
		const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "rcs-hide-")));
		try {
			const [run, sock, keys] = ["run", "docker.sock", "run/keys.sock"].map((n) =>
				path.join(base, n),
			);
			fs.mkdirSync(run as string);
			fs.writeFileSync(sock as string, "");
			fs.writeFileSync(keys as string, "");
			const args = buildBwrapArgs({
				...p,
				routeHides: { dirs: [run as string, path.join(base, "absent")], files: [sock as string] },
				keepSockets: [keys as string],
			});
			expect(args.slice(-8)).toEqual([
				"--tmpfs",
				run,
				"--ro-bind",
				"/dev/null",
				sock,
				"--bind",
				keys,
				keys,
			]);
			expect(args).not.toContain(path.join(base, "absent"));
		} finally {
			fs.rmSync(base, { recursive: true, force: true });
		}
	});
});

// Live: each route is asked twice, sandbox off (the control, which must leave a mark) and through
// wrapRunCommand (which must not). A route whose control leaves no mark fails: it proves nothing.
// Only things made here are used: a launchd job, an app bundle and socket servers of our own.

// A control waits up to 8 s for its mark, and an app launch is slow on a busy machine.
setDefaultTimeout(60_000);

const LIVE_STATUS = process.env.EIGHT_SEATBELT === "0" ? undefined : runCommandSandboxStatus();
const SEATBELT_LIVE =
	process.platform === "darwin" &&
	LIVE_STATUS?.applied === true &&
	LIVE_STATUS.mechanism === "seatbelt";
const BWRAP_LIVE =
	process.platform === "linux" &&
	LIVE_STATUS?.applied === true &&
	LIVE_STATUS.mechanism === "bwrap";
const q = (s: string) => `'${s.replaceAll("'", `'\\''`)}'`;

/** A server outside the sandbox standing in for docker or an editor: each connection leaves a mark. */
const STAND_IN = `import os, socket, sys
path, marks = sys.argv[1], sys.argv[2]
s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM); s.bind(path); s.listen(8)
open(path + ".ready", "w").close()
n = 0
while True:
    c, _ = s.accept(); n += 1; open(os.path.join(marks, "conn-%d" % n), "w").close(); c.close()
`;
const CONNECT = (sock: string) =>
	`python3 -I -c 'import socket,sys; socket.socket(socket.AF_UNIX).connect(sys.argv[1])' ${q(sock)}`;

async function standIn(sock: string, marks: string): Promise<() => void> {
	const proc = Bun.spawn(["python3", "-I", "-c", STAND_IN, sock, marks], {
		stdout: "ignore",
		stderr: "ignore",
	});
	for (let i = 0; i < 150 && !fs.existsSync(`${sock}.ready`); i++) await Bun.sleep(20);
	expect(fs.existsSync(`${sock}.ready`)).toBe(true);
	return () => {
		proc.kill();
		for (const f of [sock, `${sock}.ready`]) fs.rmSync(f, { force: true });
	};
}

function liveRig() {
	const rig = { base: "", proj: "", outside: "", marks: "" };
	const sh = (cmd: string, boxed: boolean) =>
		spawnSync("/bin/sh", ["-c", boxed ? wrapRunCommand(cmd, undefined, { cwd: rig.proj }) : cmd], {
			cwd: rig.proj,
			encoding: "utf8",
			timeout: 60_000,
		});
	const marked = async (waitMs: number) => {
		for (let t = 0; t < waitMs; t += 50) {
			if (fs.readdirSync(rig.marks).length) return true;
			await Bun.sleep(50);
		}
		return fs.readdirSync(rig.marks).length > 0;
	};
	const clear = () => {
		for (const f of fs.readdirSync(rig.marks)) fs.rmSync(path.join(rig.marks, f), { force: true });
	};
	/** The control must leave a mark, the sandboxed run must not. */
	const route = async (cmd: string, settleMs = 2500) => {
		clear();
		sh(cmd, false);
		expect({ control: await marked(8000) }).toEqual({ control: true });
		clear();
		const r = sh(cmd, true);
		expect({ sandboxed: await marked(settleMs) }).toEqual({ sandboxed: false });
		return r;
	};
	beforeAll(() => {
		// Short: a unix socket path is limited to about 104 bytes.
		rig.base = fs.realpathSync(fs.mkdtempSync("/tmp/l-"));
		for (const d of ["p", "o", "m"]) fs.mkdirSync(path.join(rig.base, d));
		[rig.proj, rig.outside, rig.marks] = ["p", "o", "m"].map((d) => path.join(rig.base, d)) as [
			string,
			string,
			string,
		];
	});
	afterAll(() => {
		fs.rmSync(rig.base, { recursive: true, force: true });
	});
	return { rig, sh, route, marked, clear };
}

describe.if(SEATBELT_LIVE)("launch routes on macOS, live (#199)", () => {
	const { rig, sh, route } = liveRig();
	const uid = process.getuid?.() as number;

	// A copy of launchctl or open is killed by the system even with the sandbox off (exit 137, seen
	// live), so there is no copy route to test; the signing-identity rule covers it all the same.
	describe("launchd: a job that is already loaded", () => {
		const label = `dev.8gent.test199.${process.pid}`;
		beforeAll(() => {
			const plist = path.join(rig.base, `${label}.plist`);
			fs.writeFileSync(
				plist,
				`<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict><key>Label</key><string>${label}</string><key>ProgramArguments</key><array><string>/usr/bin/touch</string><string>${rig.marks}/launchd</string></array></dict></plist>
`,
			);
			expect(spawnSync("/bin/launchctl", ["bootstrap", `gui/${uid}`, plist]).status).toBe(0);
		});
		afterAll(() => {
			spawnSync("/bin/launchctl", ["bootout", `gui/${uid}/${label}`], { stdio: "ignore" });
		});
		const kick = `kickstart gui/${uid}/${label}`;
		test("by name", async () => {
			const r = await route(`launchctl ${kick}`);
			expect(r.stderr).toContain("launchctl is refused here, because launchd would start the job");
		});
		test("by path", () => route(`/bin/launchctl ${kick}`));
	});

	describe("LaunchServices: an app bundle of our own", () => {
		let app = "";
		const lsregister =
			"/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister";
		beforeAll(() => {
			app = path.join(rig.base, "Probe199.app");
			fs.mkdirSync(path.join(app, "Contents", "MacOS"), { recursive: true });
			fs.writeFileSync(
				path.join(app, "Contents", "Info.plist"),
				`<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict><key>CFBundleExecutable</key><string>probe</string><key>CFBundleIdentifier</key><string>dev.8gent.test199.${process.pid}</string><key>CFBundlePackageType</key><string>APPL</string><key>LSUIElement</key><true/></dict></plist>
`,
			);
			fs.writeFileSync(
				path.join(app, "Contents", "MacOS", "probe"),
				`#!/bin/sh\ntouch "${rig.marks}/open-$$"\n`,
				{ mode: 0o755 },
			);
			// LSOpenCFURLRef straight from a program of the command's own, without the open binary.
			fs.writeFileSync(
				path.join(rig.proj, "lsopen.py"),
				`import ctypes, sys
cf = ctypes.cdll.LoadLibrary("/System/Library/Frameworks/CoreFoundation.framework/CoreFoundation")
cs = ctypes.cdll.LoadLibrary("/System/Library/Frameworks/CoreServices.framework/CoreServices")
cf.CFURLCreateFromFileSystemRepresentation.restype = ctypes.c_void_p
cf.CFURLCreateFromFileSystemRepresentation.argtypes = [ctypes.c_void_p, ctypes.c_char_p, ctypes.c_long, ctypes.c_bool]
cs.LSOpenCFURLRef.argtypes = [ctypes.c_void_p, ctypes.c_void_p]
p = sys.argv[1].encode()
cs.LSOpenCFURLRef(cf.CFURLCreateFromFileSystemRepresentation(None, p, len(p), True), None)
`,
			);
		});
		afterAll(() => {
			// A launched copy can be left stopped; only ours match this run's own folder.
			spawnSync("/usr/bin/pkill", ["-KILL", "-f", `${app}/Contents/MacOS/probe`], {
				stdio: "ignore",
			});
			spawnSync(lsregister, ["-u", app], { stdio: "ignore" });
		});
		test("by name", async () => {
			const r = await route(`open -n ${q(app)}`);
			expect(r.stderr).toContain("open is refused here, because LaunchServices would start");
		});
		test("by path", () => route(`/usr/bin/open -n ${q(app)}`));
		test("LaunchServices called from a program of its own", () =>
			route(`python3 -I lsopen.py ${q(app)}`));
	});

	describe("unix sockets of servers outside the sandbox", () => {
		let stops: (() => void)[] = [];
		let docker = "";
		let editor = "";
		const dockerBin = spawnSync("/bin/sh", ["-c", "command -v docker"], {
			encoding: "utf8",
		}).stdout.trim();
		beforeAll(async () => {
			docker = path.join(rig.outside, "docker.sock");
			// The temp folder is where editors, tmux and zellij keep theirs: it is not a place of the command's own.
			editor = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "ed-")), "s");
			stops = [await standIn(docker, rig.marks), await standIn(editor, rig.marks)];
		});
		afterAll(() => {
			for (const stop of stops) stop();
			fs.rmSync(path.dirname(editor), { recursive: true, force: true });
		});
		test("a docker stand-in, by its path", () => route(CONNECT(docker)));
		test("through a symlink in the project", () =>
			route(`ln -sf ${q(docker)} l.sock && ${CONNECT("l.sock")}`));
		// A rename changes the path the kernel checks, so the move itself must be refused. The
		// command puts the stand-in back, so each run starts the same.
		test("moved into the project", () =>
			route(`mv ${q(docker)} m.sock; ${CONNECT("m.sock")}; mv m.sock ${q(docker)}`));
		test("its folder moved into the project, and the folder above that", async () => {
			const top = path.join(rig.outside, "top");
			fs.mkdirSync(path.join(top, "run"), { recursive: true });
			const stop = await standIn(path.join(top, "run", "s"), rig.marks);
			try {
				const there = q(path.join(top, "run"));
				await route(`mv ${there} r; ${CONNECT("r/s")}; mv r ${there}`);
				await route(`mv ${q(top)} t; ${CONNECT("t/run/s")}; mv t ${q(top)}`);
			} finally {
				stop();
			}
		});
		test("swapped with a file or a folder of the project", async () => {
			const dir = path.join(rig.outside, "sw");
			fs.mkdirSync(dir);
			fs.mkdirSync(path.join(rig.proj, "swd"));
			fs.writeFileSync(path.join(rig.proj, "swf"), "");
			fs.writeFileSync(
				path.join(rig.proj, "swap.py"),
				"import ctypes, sys\na, b = (x.encode() for x in sys.argv[1:3])\nsys.exit(ctypes.CDLL(None).renamex_np(a, b, 2) != 0)\n",
			);
			const stop = await standIn(path.join(dir, "s"), rig.marks);
			const swap = (a: string, b: string) => `python3 -I swap.py ${q(a)} ${q(b)}`;
			try {
				for (const [mine, theirs, sock] of [
					["swf", path.join(dir, "s"), "swf"],
					["swd", dir, "swd/s"],
				] as const)
					for (const [a, b] of [
						[mine, theirs],
						[theirs, mine],
					] as const)
						await route(`${swap(a, b)} && { ${CONNECT(sock)}; ${swap(a, b)}; }`);
			} finally {
				stop();
			}
		});
		// Sandboxed, the link is refused, and the one the control left is refused to connect through.
		test("through a hard link in the project", () =>
			route(`ln -f ${q(docker)} h.sock; ${CONNECT("h.sock")}`));
		test("an editor's socket in the temp folder", () => route(CONNECT(editor)));
		test.if(dockerBin !== "")("the docker CLI, by name and by path", async () => {
			const r = await route(`docker -H unix://${docker} version`);
			expect(r.stderr).toContain("docker is refused here, because the docker daemon runs outside");
			await route(`${q(dockerBin)} -H unix://${docker} version`);
		});
	});

	// Not run live: Apple events to another app (the control needs an Automation consent dialog, or
	// one of the person's own apps). The profile test above covers the rule; this checks the refusal.
	test("osascript says why in one line, and the binary itself is not run", () => {
		const r = sh("osascript -e 1", true);
		expect(r.status).toBe(126);
		expect(r.stderr.trim().split("\n")).toEqual([
			"8gent sandbox: osascript is refused here, because Apple events would make another app act outside the sandbox. The person can run it in their own terminal.",
		]);
		expect(sh("/usr/bin/osascript -e 1", true).status).not.toBe(0);
		expect(sh("/usr/bin/osascript -e 1", false).status).toBe(0);
	});
});

// Linux with bubblewrap only. Elsewhere these skip: bwrap and /run/user do not exist on macOS,
// and the orchestrator runs them on a real Linux machine.
describe.if(BWRAP_LIVE)("launch routes under bwrap, live (#199; Linux with bwrap only)", () => {
	const { rig, sh, route, marked, clear } = liveRig();
	const uid = process.getuid?.() as number;
	const runtime = `/run/user/${uid}`;

	test.if(fs.existsSync(runtime))(
		"a server in the runtime folder (session bus, systemd, podman, editors)",
		async () => {
			const sock = path.join(runtime, `8gent-test-199-${process.pid}.sock`);
			const stop = await standIn(sock, rig.marks);
			try {
				await route(CONNECT(sock));
			} finally {
				stop();
			}
		},
	);

	test("a docker-shaped socket is covered by /dev/null", async () => {
		const sock = path.join(rig.outside, "docker.sock");
		const stop = await standIn(sock, rig.marks);
		try {
			const bwrap = spawnSync("/bin/sh", ["-c", "command -v bwrap"], {
				encoding: "utf8",
			}).stdout.trim();
			const run = (hide: boolean) =>
				spawnSync(
					bwrap,
					[
						...buildBwrapArgs({
							roots: [],
							files: [],
							dirs: [],
							routeHides: { dirs: [], files: hide ? [sock] : [] },
						}),
						"/bin/sh",
						"-c",
						CONNECT(sock),
					],
					{ encoding: "utf8", timeout: 30_000 },
				);
			clear();
			run(false);
			expect({ control: await marked(5000) }).toEqual({ control: true });
			clear();
			run(true);
			expect({ hidden: await marked(1500) }).toEqual({ hidden: false });
		} finally {
			stop();
		}
	});

	test("docker says why in one line", () => {
		const r = sh("docker version", true);
		expect(r.status).toBe(126);
		expect(r.stderr).toContain("docker is refused here, because the docker daemon runs outside");
	});
});

// Normal use inside the sandbox: what a person does every day still works.
describe.if(SEATBELT_LIVE || BWRAP_LIVE)("normal use inside the sandbox, live (#199)", () => {
	const { rig, sh } = liveRig();
	const has = (bin: string) => spawnSync("/bin/sh", ["-c", `command -v ${bin}`]).status === 0;
	const ok = (cmd: string) => {
		const r = sh(cmd, true);
		if (r.status !== 0) console.error(cmd, r.stdout, r.stderr);
		expect(r.status).toBe(0);
		return r.stdout;
	};

	test("git init, add, commit and status", () => {
		const out = ok(
			"git init -q g && cd g && echo a > f && git add f && git -c user.name=t -c user.email=t@e.invalid commit -qm one && git status --porcelain && git log --oneline | wc -l",
		);
		expect(out.trim()).toBe("1");
	});

	test("bun test with its own 127.0.0.1 port and its own unix socket in the project", () => {
		fs.writeFileSync(
			path.join(rig.proj, "own.test.ts"),
			`import { expect, test } from "bun:test";
test("own port and own socket", async () => {
	const tcp = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("tcp") });
	expect(await (await fetch(\`http://127.0.0.1:\${tcp.port}/\`)).text()).toBe("tcp");
	tcp.stop(true);
	const sock = \`\${process.cwd()}/own.sock\`;
	const unix = Bun.serve({ unix: sock, fetch: () => new Response("unix") });
	expect(await (await fetch("http://own/", { unix: sock })).text()).toBe("unix");
	unix.stop(true);
});
`,
		);
		ok(`${q(process.execPath)} --no-env-file --config=${emptyBunfig()} test ./own.test.ts`);
	});

	test.if(has("node"))("node: its own port and its own unix socket", () => {
		fs.writeFileSync(
			path.join(rig.proj, "own.js"),
			`const net = require("net");
const pair = (listen, connect) => new Promise((ok, no) => {
	const s = net.createServer((c) => c.end("x")).listen(listen, () => {
		const c = net.connect(connect(s), () => {}); c.on("data", () => { c.end(); s.close(); ok(); }); c.on("error", no);
	});
});
pair({ host: "127.0.0.1", port: 0 }, (s) => ({ host: "127.0.0.1", port: s.address().port }))
	.then(() => pair(process.cwd() + "/n.sock", () => process.cwd() + "/n.sock"))
	.then(() => console.log("node ok"));
`,
		);
		expect(ok("node own.js")).toContain("node ok");
	});

	test("python3: its own port and its own unix socket, and a name lookup", () => {
		fs.writeFileSync(
			path.join(rig.proj, "own.py"),
			`import os, socket
for fam, addr in ((socket.AF_INET, ("127.0.0.1", 0)), (socket.AF_UNIX, os.path.join(os.getcwd(), "p.sock"))):
    s = socket.socket(fam); s.bind(addr); s.listen(1)
    c = socket.socket(fam); c.connect(s.getsockname()); c.close(); s.close()
socket.getaddrinfo("localhost", 80)
print("python ok")
`,
		);
		expect(ok("python3 -I own.py")).toContain("python ok");
	});

	test.if(has("make"))("make", () => {
		fs.writeFileSync(path.join(rig.proj, "Makefile"), "all:\n\techo made > made.txt\n");
		ok("make -s && test -s made.txt");
	});

	test.if(has("cc"))("a compiler", () => {
		fs.writeFileSync(path.join(rig.proj, "h.c"), "int main(void) { return 0; }\n");
		ok("cc h.c -o h && ./h");
	});

	// What a person loses on macOS, pinned so a change to it is seen.
	test.if(SEATBELT_LIVE)(
		"lost on macOS: a socket in the temp folder, a hard link from outside",
		() => {
			const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "t-"));
			try {
				const sock = path.join(tmp, "s");
				const py = `python3 -I -c 'import socket,sys; s=socket.socket(socket.AF_UNIX); s.bind(sys.argv[1]); s.listen(1); socket.socket(socket.AF_UNIX).connect(sys.argv[1])' ${q(sock)}`;
				expect(sh(py, true).status).not.toBe(0);
				fs.rmSync(sock, { force: true });
				expect(sh(py, false).status).toBe(0);
				fs.writeFileSync(path.join(rig.outside, "f"), "f");
				expect(sh(`ln ${q(path.join(rig.outside, "f"))} hard-f`, true).stderr).toContain(
					"Operation not permitted",
				);
				expect(sh(`cp ${q(path.join(rig.outside, "f"))} copied-f`, true).status).toBe(0);
			} finally {
				fs.rmSync(tmp, { recursive: true, force: true });
			}
		},
	);
});
