/**
 * Linux: a sandboxed command cannot bring a protected path into being (the gap the git tests in
 * packages/eight/tool-git.test.ts found). Real bwrap, both argument sets: with its own PID
 * namespace, and mount-only. Everything is made under a temp folder.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { cellSandboxProbe } from "../daemon/cell-mode";
import { runCommandSandboxProbe, unattendedRefusal } from "../daemon/vessel-work";
import { ToolExecutor } from "../eight/tools";
import {
	PROTECTED_DATA_DIRS,
	PROTECTED_DATA_FILES,
	buildBwrapArgs,
	canApplySeatbelt,
	linkedDataFolder,
	protectedRunCommandPaths,
	refreshSecurityEnvForTests,
	runCommandSandboxRefusal,
	wrapRunCommand,
	wrapRunCommandArgv,
} from "./run-command-sandbox";
import { sandboxedCommand } from "./sandboxed-command";

const KEYS = ["EIGHT_FAKE_HOME", "EIGHT_HOME", "EIGHT_DATA_DIR", "EIGHT_ME_DIR"] as const;
const saved = KEYS.map((k) => [k, process.env[k]] as const);
const seatbelt = process.env.EIGHT_SEATBELT;
let home = "";
let dot = "";
let proj = "";

const setEnv = (vars: Partial<Record<(typeof KEYS)[number], string>>) => {
	for (const k of KEYS) {
		const v = vars[k];
		if (v === undefined) Reflect.deleteProperty(process.env, k);
		else process.env[k] = v;
	}
	refreshSecurityEnvForTests();
};

beforeEach(() => {
	home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "bwm-")));
	dot = path.join(home, ".8gent");
	proj = path.join(home, "proj");
	fs.mkdirSync(proj);
	setEnv({ EIGHT_FAKE_HOME: home, EIGHT_HOME: home });
});
afterEach(() => {
	fs.rmSync(home, { recursive: true, force: true });
	for (const [k, v] of saved) {
		if (v === undefined) Reflect.deleteProperty(process.env, k);
		else process.env[k] = v;
	}
	refreshSecurityEnvForTests();
});

const NONE = { roots: [], files: [], dirs: [] };
const bwrapRuns = (args: string[]) =>
	process.platform === "linux" &&
	spawnSync("bwrap", [...args, "true"], { stdio: "ignore" }).status === 0;
const there = (p: string) => !!fs.lstatSync(p, { throwIfNoEntry: false });

describe.skipIf(process.platform === "win32")("the bwrap arguments", () => {
	test("the data root is read-only, what was in it is opened again, and no protected file is made", () => {
		fs.mkdirSync(path.join(dot, "skills"), { recursive: true });
		fs.mkdirSync(path.join(dot, "extensions"));
		fs.writeFileSync(path.join(dot, "notes.md"), "n\n");
		fs.writeFileSync(path.join(dot, "hooks.yaml.12.tmp"), "half\n");
		fs.symlinkSync("/etc", path.join(dot, "etc"));
		const line = buildBwrapArgs(protectedRunCommandPaths()).join(" ");
		const opened = (n: string) =>
			line.includes(`--bind-try ${path.join(dot, n)} ${path.join(dot, n)}`);
		expect(line).toContain(`--ro-bind ${dot} ${dot} `);
		expect(["skills", "notes.md"].map(opened)).toEqual([true, true]);
		expect(["extensions", "hooks.yaml.12.tmp", "etc"].map(opened)).toEqual([false, false, false]);
		for (const f of ["hooks.yaml", "hooks.json", "settings.json", "mcp.json", ".env"])
			expect(there(path.join(dot, f))).toBe(false);
	});

	test("a data root with thousands of entries still fits in one command line", () => {
		fs.mkdirSync(dot);
		for (let i = 0; i < 3000; i++)
			fs.writeFileSync(path.join(dot, `entry-${i}-${"x".repeat(40)}`), "");
		const line = buildBwrapArgs(protectedRunCommandPaths()).join(" ");
		expect(line.length).toBeLessThan(100_000);
		expect(line).toContain("--bind-try");
	});
});

for (const [name, pid] of [
	["its own PID namespace", true],
	["mount-only", false],
] as const)
	describe.if(bwrapRuns(buildBwrapArgs(NONE, pid)))(`live, ${name}`, () => {
		const argv = (cmd: string) => [
			...buildBwrapArgs(protectedRunCommandPaths(), pid),
			"/bin/sh",
			"-c",
			cmd,
		];
		const run = (cmd: string) =>
			spawnSync("bwrap", argv(cmd), {
				cwd: proj,
				encoding: "utf8",
				timeout: 20_000,
				env: { NODE_ENV: "test", PATH: process.env.PATH ?? "" }, // Not what another test file left behind.
			});

		test("no missing protected file can be written, moved, linked or copied into place", () => {
			fs.mkdirSync(path.join(dot, "skills"), { recursive: true });
			// These two 8gent makes first, empty, and covers (#159).
			const names = PROTECTED_DATA_FILES.filter(
				(f) => !["daemon.log", "approvals-audit.jsonl"].includes(f),
			);
			const r = run(
				`echo ran; for f in ${names.join(" ")}; do
					t="${dot}/$f"; s="${dot}/skills/s"
					echo x > "$t"; echo x > p; mv p "$t"; echo x > p; ln p "$t"; ln -s "$PWD/p" "$t"; cp p "$t"
					echo x > "$s"; ln "$s" "$t"; mv "$s" "$t"
				done 2>/dev/null; true`,
			);
			expect(r.stdout).toBe("ran\n");
			expect(names.filter((n) => there(path.join(dot, n)))).toEqual([]);
		});

		test("no missing protected folder can be made, moved or linked into place, or filled", () => {
			const r = run(
				`echo ran; for d in ${PROTECTED_DATA_DIRS.join(" ")}; do
					t="${dot}/$d"
					mkdir "$t"; echo x > "$t/planted"; mkdir -p q; echo x > q/planted; cp -r q "$t"; ln -s "$PWD/q" "$t"; mv q "$t"
				done 2>/dev/null; true`,
			);
			expect(r.stdout).toBe("ran\n");
			// 8gent makes and covers some of them itself, empty. None holds what the command planted.
			const planted = PROTECTED_DATA_DIRS.filter((d) => {
				const at = fs.lstatSync(path.join(dot, d), { throwIfNoEntry: false });
				return !!at && (!at.isDirectory() || fs.readdirSync(path.join(dot, d)).length > 0);
			});
			expect(planted).toEqual([]);
			for (const d of ["extensions", "hooks", "bin", "me", "prompts"])
				expect(there(path.join(dot, d))).toBe(false);
		});

		test("a missing data root cannot be made by a command, moved aside or swapped", () => {
			expect(there(dot)).toBe(false);
			const r = run(
				`mkdir -p "${dot}"; echo x > "${dot}/hooks.yaml"; mkdir n; echo x > n/hooks.yaml; mv "${dot}" "${dot}.old"; rmdir "${dot}"; mv -T n "${dot}"; mv n "${dot}"; echo ran`,
			);
			expect(r.stdout).toBe("ran\n");
			expect(fs.statSync(dot).isDirectory()).toBe(true);
			for (const p of [`${dot}/hooks.yaml`, `${dot}/n`, `${dot}.old`]) expect(there(p)).toBe(false);
		});

		test("the same under EIGHT_HOME, EIGHT_DATA_DIR (inside another root too) and a moved map", () => {
			const other = path.join(home, "other");
			const inner = path.join(dot, "cell");
			const map = path.join(home, "maps/mine");
			setEnv({
				EIGHT_FAKE_HOME: home,
				EIGHT_HOME: other,
				EIGHT_DATA_DIR: inner,
				EIGHT_ME_DIR: map,
			});
			const roots = [dot, path.join(other, ".8gent"), inner];
			const r = run(
				`for r in ${roots.map((x) => `"${x}"`).join(" ")}; do mkdir -p "$r"; echo x > "$r/hooks.yaml"; mkdir "$r/hooks"; done; mkdir -p "${map}"; echo x > "${map}/fact.md"; echo ran`,
			);
			expect(r.stdout).toBe("ran\n");
			for (const at of roots)
				for (const n of ["hooks.yaml", "hooks"]) expect(there(path.join(at, n))).toBe(false);
			expect(fs.readdirSync(map)).toEqual([]);
		});

		test("the arguments hold the folder a linked data root leads to (commands there are refused before)", () => {
			const real = path.join(home, "real");
			fs.mkdirSync(real);
			fs.symlinkSync(real, dot);
			const r = run(`echo x > "${dot}/hooks.yaml"; echo x > "${real}/hooks.json"; echo ran`);
			expect(r.stdout).toBe("ran\n");
			for (const f of ["hooks.yaml", "hooks.json"]) expect(there(path.join(real, f))).toBe(false);
		});

		test("what was there and is not protected can still be used", () => {
			fs.mkdirSync(path.join(dot, "work/repo"), { recursive: true });
			fs.writeFileSync(path.join(dot, "notes.md"), "a\n");
			const r = run(
				`set -e; echo b >> "${dot}/notes.md"; cd "${dot}/work/repo"; git init -q; echo x > f; mkdir -p d/e; mv f d/e/f; rm -r d; echo y > "$OLDPWD/out"; ls "${dot}" >/dev/null; echo ok`,
			);
			expect([r.stdout, r.stderr]).toEqual(["ok\n", ""]);
			expect(fs.readFileSync(path.join(dot, "notes.md"), "utf8")).toBe("a\nb\n");
			expect(there(path.join(proj, "out"))).toBe(true);
		});

		test("8gent writes its own files while a command runs, and the command still cannot", async () => {
			fs.mkdirSync(path.join(dot, "skills"), { recursive: true });
			for (const f of ["settings.json", "notes.md"]) fs.writeFileSync(path.join(dot, f), "one\n");
			fs.writeFileSync(path.join(dot, "hooks.yaml.9.tmp"), "half\n");
			const kid = spawn(
				"bwrap",
				argv(
					`touch up; while [ ! -e go ]; do sleep 0.05; done; cat "${dot}/settings.json"; for f in settings.json hooks.yaml hooks.json mcp.json; do echo planted > "${dot}/$f"; done 2>/dev/null; true`,
				),
				{ cwd: proj, stdio: ["ignore", "pipe", "inherit"] },
			);
			let out = "";
			kid.stdout.on("data", (d) => {
				out += d;
			});
			const done = new Promise((r) => kid.on("close", r));
			for (let i = 0; i < 200 && !there(path.join(proj, "up")); i++) await Bun.sleep(25);
			// The way 8gent saves: a new file renamed over the old one. Then new names, and removals.
			fs.writeFileSync(path.join(dot, "settings.json.7.tmp"), "two\n");
			fs.renameSync(path.join(dot, "settings.json.7.tmp"), path.join(dot, "settings.json"));
			fs.renameSync(path.join(dot, "hooks.yaml.9.tmp"), path.join(dot, "hooks.yaml"));
			fs.writeFileSync(path.join(dot, "mcp.json"), "{}\n");
			fs.mkdirSync(path.join(dot, "extensions/new"), { recursive: true });
			fs.unlinkSync(path.join(dot, "notes.md"));
			fs.rmdirSync(path.join(dot, "skills"));
			fs.writeFileSync(path.join(proj, "go"), "");
			await done;
			expect(out).toBe("two\n");
			const now = (f: string) => fs.readFileSync(path.join(dot, f), "utf8");
			expect([now("settings.json"), now("hooks.yaml"), now("mcp.json")]).toEqual([
				"two\n",
				"half\n",
				"{}\n",
			]);
			expect(there(path.join(dot, "hooks.json"))).toBe(false);
		});

		test("an entry removed before bwrap starts does not fail the command", () => {
			fs.mkdirSync(path.join(dot, "gone"), { recursive: true });
			const args = argv("echo ok");
			fs.rmdirSync(path.join(dot, "gone"));
			expect(spawnSync("bwrap", args, { cwd: proj, encoding: "utf8" }).stdout).toBe("ok\n");
		});
	});

describe.if(bwrapRuns(buildBwrapArgs(NONE)))("live, through the wrappers", () => {
	test("run_command and the argv form hold a missing hooks.yaml", () => {
		const plant = `echo x > "${dot}/hooks.yaml"; echo ran`;
		const opts = { cwd: proj, encoding: "utf8" } as const;
		expect(spawnSync("/bin/sh", ["-c", wrapRunCommand(plant)], opts).stdout).toBe("ran\n");
		const [bin, ...args] = wrapRunCommandArgv("/bin/sh", ["-c", plant]) as [string, ...string[]];
		expect(spawnSync(bin, args, opts).stdout).toBe("ran\n");
		expect(there(path.join(dot, "hooks.yaml"))).toBe(false);
	});

	describe("a data folder that is itself a link", () => {
		let real = "";
		// What a command would do with one: take the link away, make a folder there, plant a file.
		const swap = () =>
			`rm "${dot}"; mkdir "${dot}"; echo x > "${dot}/hooks.yaml"; echo x > "${dot}/hooks.json"`;
		const why = (at: string) =>
			`[PERMISSION DENIED] Not run: ${at} is a link, so a command could replace it and plant files that 8gent loads at its next start; make it a real folder (remove the link and move the folder it leads to into its place).`;
		const untouched = () => {
			expect(fs.readlinkSync(dot)).toBe(real);
			for (const f of ["hooks.yaml", "hooks.json"]) expect(there(path.join(real, f))).toBe(false);
		};
		beforeEach(() => {
			real = path.join(home, "real");
			fs.mkdirSync(real);
			fs.symlinkSync(real, dot);
		});

		test("the swap does work when the arguments are used without the check", () => {
			const args = [...buildBwrapArgs(protectedRunCommandPaths()), "/bin/sh", "-c", swap()];
			spawnSync("bwrap", args, { cwd: proj });
			expect(there(path.join(dot, "hooks.yaml"))).toBe(true);
		});

		test("shell lines and the argv form are refused, and the link stays", () => {
			expect(sandboxedCommand(swap(), { cwd: proj })).toEqual({ refusal: why(dot) });
			expect(() => wrapRunCommand(swap())).toThrow(why(dot));
			expect(() => wrapRunCommandArgv("/bin/sh", ["-c", swap()])).toThrow(why(dot));
			untouched();
		});

		test("run_command, background_start and git say why, and nothing runs", async () => {
			spawnSync("git", ["init", "-q", proj]);
			const exec = new ToolExecutor(proj);
			const out = [
				await exec.execute("run_command", { command: "touch ran" }),
				await exec.execute("background_start", { command: "touch ran" }),
				await exec.execute("git_status", {}),
			].map(String);
			for (const o of out) expect(o).toContain(why(dot));
			expect(there(path.join(proj, "ran"))).toBe(false);
			untouched();
		});

		test("unattended work and a founder cell refuse too", async () => {
			process.env.EIGHT_SEATBELT = "require";
			refreshSecurityEnvForTests();
			try {
				for (const s of [await runCommandSandboxProbe(), await cellSandboxProbe()])
					expect(s).toMatchObject({ applied: false, reason: expect.stringContaining("is a link") });
				expect(unattendedRefusal(await runCommandSandboxProbe(), { uid: 1000 })).toContain(
					`${dot} is a link`,
				);
			} finally {
				if (seatbelt === undefined) Reflect.deleteProperty(process.env, "EIGHT_SEATBELT");
				else process.env.EIGHT_SEATBELT = seatbelt;
			}
		});

		test("the same for EIGHT_DATA_DIR (with a slash at the end), EIGHT_HOME, a moved map and a dead link", () => {
			fs.unlinkSync(dot);
			const at = path.join(home, "at");
			fs.symlinkSync(real, at);
			setEnv({ EIGHT_FAKE_HOME: home, EIGHT_DATA_DIR: `${at}/` });
			expect(() => wrapRunCommand("true")).toThrow(why(at));
			setEnv({ EIGHT_FAKE_HOME: home, EIGHT_ME_DIR: at });
			expect(() => wrapRunCommand("true")).toThrow(why(at));
			const other = path.join(home, "other");
			fs.mkdirSync(other);
			fs.symlinkSync(path.join(home, "nowhere"), path.join(other, ".8gent"));
			setEnv({ EIGHT_FAKE_HOME: home, EIGHT_HOME: other });
			expect(() => wrapRunCommand("true")).toThrow(why(path.join(other, ".8gent")));
		});

		test("made a real folder again, commands run; so do they under a linked home", () => {
			fs.unlinkSync(dot);
			fs.renameSync(real, dot);
			const line = () =>
				spawnSync("/bin/sh", ["-c", wrapRunCommand("echo ran")], { cwd: proj, encoding: "utf8" });
			expect(line().stdout).toBe("ran\n");
			const linkedHome = `${home}-link`;
			fs.symlinkSync(home, linkedHome);
			try {
				setEnv({ EIGHT_FAKE_HOME: linkedHome, EIGHT_HOME: linkedHome });
				expect(line().stdout).toBe("ran\n");
			} finally {
				fs.unlinkSync(linkedHome);
			}
		});
	});
});

test.if(process.platform === "darwin")(
	"macOS: a linked ~/.8gent works, and the link cannot be replaced",
	() => {
		const real = path.join(home, "real");
		fs.mkdirSync(real);
		fs.symlinkSync(real, dot);
		expect(linkedDataFolder()).toBe(dot);
		expect(runCommandSandboxRefusal() ?? "").not.toContain("is a link");
		const swap = `rm "${dot}"; mv "${dot}" "${dot}.old"; ln -sfn "$PWD" "${dot}"; echo x > "${dot}/hooks.yaml"; echo ran`;
		const line = wrapRunCommand(swap);
		expect(line).toContain("echo ran");
		if (!canApplySeatbelt()) return;
		expect(spawnSync("/bin/sh", ["-c", line], { cwd: proj, encoding: "utf8" }).stdout).toBe(
			"ran\n",
		);
		expect(fs.readlinkSync(dot)).toBe(real);
		expect(there(path.join(real, "hooks.yaml"))).toBe(false);
	},
);
