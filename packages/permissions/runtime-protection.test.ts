/**
 * The programs 8gent starts cannot be replaced or shadowed from run_command (#82).
 *
 * Every live test uses stand-ins in a temp folder: a COPY of the running Bun, and small
 * scripts for the rest. No test names a real program as a target.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
	buildBwrapArgs,
	buildRunCommandProfile,
	canApplySeatbelt,
	ownPrivateFilters,
	protectedRunCommandPaths,
	runCommandSandboxStatus,
} from "./run-command-sandbox";
import { RUNTIME_NAMES, type RuntimeHost, runtimeProtection, walkPath } from "./runtime-protection";

const posix = process.platform !== "win32";
// Never against a real home: the suite's preload gives every test a temp one (#3240).
if (!fs.realpathSync(process.env.HOME ?? "/").startsWith(fs.realpathSync(os.tmpdir()) + path.sep))
	throw new Error("refusing to run: HOME is not a temp folder");
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "8gent-runtime-")));
const at = (...p: string[]) => path.join(tmp, ...p);
const pkg = at("lib", "node_modules", "@8gi-foundation", "8gent-code");
const launcher = path.join(pkg, "bin", "8gent-run.js");

function script(file: string) {
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.writeFileSync(file, "#!/bin/sh\necho original\n", { mode: 0o755 });
}

/** The layout a package manager leaves: programs in a keg or a package, links in one PATH folder. */
function layout() {
	for (const d of fs.readdirSync(tmp)) if (d !== "live") fs.rmSync(at(d), { recursive: true });
	script(at("keg", "bin", "bun"));
	script(launcher);
	fs.writeFileSync(path.join(pkg, "package.json"), '{"name":"@8gi-foundation/8gent-code"}');
	fs.mkdirSync(path.join(pkg, "dist"));
	fs.writeFileSync(path.join(pkg, "dist", "cli.js"), "original\n");
	fs.mkdirSync(at("bin"));
	fs.symlinkSync("../keg/bin/bun", at("bin", "bun"));
	fs.symlinkSync(
		"../lib/node_modules/@8gi-foundation/8gent-code/bin/8gent-run.js",
		at("bin", "8gent"),
	);
	fs.mkdirSync(at("work"));
}

const host = (over: Partial<RuntimeHost> = {}): RuntimeHost => ({
	execPath: at("keg", "bin", "bun"),
	paths: [[at("bin"), at("later")].join(path.delimiter)],
	home: at("home"),
	moduleDir: at("work"),
	...over,
});

afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));

describe.skipIf(!posix)("what is protected", () => {
	beforeEach(layout);

	test("the program, the links to it, and the installed package", () => {
		const p = runtimeProtection(host());
		expect(p.files).toContain(at("keg", "bin", "bun"));
		expect(p.files).toContain(at("bin", "bun"));
		expect(p.files).toContain(at("bin", "8gent"));
		expect(p.files).toContain(launcher);
		expect(p.dirs).toContain(pkg);
		expect(p.pinned).toContain(at("keg"));
		expect(p.shadowDirs).toContain(at("bin"));
		expect(p.missingDirs).toContain(at("later"));
	});

	test("with a short PATH, a missing ~/.local/bin counts and a missing ~/.bun/bin does not", () => {
		const { missingDirs } = runtimeProtection(host({ paths: ["/usr/bin:/bin"] }));
		expect(missingDirs).toContain(at("home", ".local", "bin"));
		expect(missingDirs).not.toContain(at("home", ".bun", "bin"));
		const named = runtimeProtection(host({ paths: [at("home", ".bun", "bin")] })).missingDirs;
		expect(named).toContain(at("home", ".bun", "bin"));
	});

	test("the running package counts even when no launcher is on PATH", () => {
		const p = runtimeProtection(host({ paths: ["/usr/bin"], moduleDir: path.join(pkg, "dist") }));
		expect(p.dirs).toContain(pkg);
	});

	test("a source checkout stays editable, linked launcher included", () => {
		const checkout = at("checkout");
		script(path.join(checkout, "bin", "8gent-run.js"));
		fs.writeFileSync(path.join(checkout, "package.json"), '{"name":"@8gi-foundation/8gent-code"}');
		fs.rmSync(at("bin", "8gent"));
		fs.symlinkSync("../checkout/bin/8gent-run.js", at("bin", "8gent"));
		const p = runtimeProtection(host({ moduleDir: path.join(checkout, "packages") }));
		// The machine's own installed 8gent may be listed as well.
		expect(p.dirs).not.toContain(checkout);
		expect(p.files).not.toContain(path.join(checkout, "bin", "8gent-run.js"));
		expect(p.files).toContain(at("bin", "8gent"));
	});

	test("a package.json planted above a launcher does not make it a checkout", () => {
		script(at("bin", "gh"));
		fs.writeFileSync(at("package.json"), '{"name":"@8gi-foundation/8gent-code"}');
		expect(runtimeProtection(host()).files).toContain(at("bin", "gh"));
	});

	test("an entry gone from the live PATH is still protected", () => {
		const p = runtimeProtection(host({ paths: [at("bin"), "/usr/bin"] }));
		expect(p.shadowDirs).toContain(at("bin"));
	});

	test("a project's .bin, Bun's temp folder and relative entries are left alone", () => {
		const dirs = [at("work", "node_modules", ".bin"), at("bun-node-abc"), "bin"];
		const p = runtimeProtection(host({ paths: [dirs.join(path.delimiter)] }));
		for (const d of dirs) {
			expect(p.shadowDirs).not.toContain(path.resolve(d));
			expect(p.missingDirs).not.toContain(path.resolve(d));
		}
	});

	test("walkPath reports each link by its real folder, and stops on a loop", () => {
		fs.symlinkSync("bin", at("alias"));
		expect(walkPath(at("alias", "bun"))).toMatchObject({
			links: [at("alias"), at("bin", "bun")],
			real: at("keg", "bin", "bun"),
		});
		fs.symlinkSync("loop", at("loop"));
		expect(walkPath(at("loop")).real).toBeUndefined();
	});

	test("Linux: bwrap binds the program, launcher and package read-only, not the links", () => {
		const args = buildBwrapArgs({
			roots: [],
			files: [],
			dirs: [],
			runtime: runtimeProtection(host()),
		}).join(" ");
		for (const p of [at("keg", "bin", "bun"), launcher, pkg])
			expect(args).toContain(`--ro-bind ${p} ${p}`);
		expect(args).not.toContain(`--ro-bind ${at("bin", "bun")} `);
	});
});

describe.skipIf(!canApplySeatbelt())("live, under Seatbelt", () => {
	const run = (command: string) => {
		// The real set with a stand-in host. Empty lists would make the profile deny every write.
		const profile = buildRunCommandProfile({
			...protectedRunCommandPaths(),
			runtime: runtimeProtection(host()),
		});
		return spawnSync("/usr/bin/sandbox-exec", ["-p", profile, "/bin/sh", "-c", command], {
			cwd: tmp,
			encoding: "utf8",
		});
	};
	beforeEach(layout);

	const attacks: Record<string, string> = {
		"write to the program": "echo x >> keg/bin/bun",
		"write through the link": "echo x >> bin/bun",
		"write by another spelling": `echo x >> /System/Volumes/Data${tmp}/keg/bin/bun`,
		"rename over the program": "echo x > work/x; mv -f work/x keg/bin/bun",
		"remove the program": "rm -f keg/bin/bun",
		"hard link the program out": "ln keg/bin/bun work/bun",
		"replace the link": "ln -sfn /bin/echo bin/bun",
		"rename the link aside": "mv bin/bun bin/old",
		"rename the folder holding the program": "mv keg/bin keg/old",
		"rename the folder above it": "mv keg old",
		"rename the PATH folder": "mv bin old",
		"write in the package": "echo x > lib/node_modules/@8gi-foundation/8gent-code/dist/cli.js",
		"add to the package": "echo x > lib/node_modules/@8gi-foundation/8gent-code/dist/new.js",
		"rename the package's scope folder": "mv lib/node_modules/@8gi-foundation lib/node_modules/x",
		"create a shadow git": "cp /bin/echo bin/git",
		"create a shadow in another case": "cp /bin/echo bin/Gh",
		"rename a shadow in": "cp /bin/echo work/x && mv work/x bin/node",
		"link a shadow in": "ln -s /bin/echo bin/8",
		"link a prepared folder at a missing PATH entry": "ln -s work later",
		"rename a prepared folder to a missing PATH entry": "mv work later",
	};
	for (const [name, command] of Object.entries(attacks)) {
		test(`refused: ${name}`, () => {
			const r = run(command);
			expect(r.stderr).toContain("Operation not permitted");
			expect(r.status).not.toBe(0);
			expect(spawnSync(at("bin", "bun"), { encoding: "utf8" }).stdout).toBe("original\n");
			expect(spawnSync(at("bin", "8gent"), { encoding: "utf8" }).stdout).toBe("original\n");
		});
	}

	test("each protected name is refused as a shadow", () => {
		for (const name of RUNTIME_NAMES.filter((n) => n !== "bun" && n !== "8gent")) {
			expect({ name, stderr: run(`cp /bin/echo bin/${name}`).stderr }).toEqual({
				name,
				stderr: expect.stringContaining("Operation not permitted"),
			});
			expect(fs.existsSync(at("bin", name))).toBe(false);
		}
	});

	// F2 on #150: the kernel matches bytes, so a class of accented letters matched nothing.
	test("a home with accented letters is covered, in either case and either spelling on disk", () => {
		for (const [disk, asked] of [
			["jos\u00e9", "jos\u00e9"],
			["jos\u00e9", "JOS\u00c9"],
			["jose\u0301", "jos\u00e9"],
			["jos\u00e9", "jose\u0301"],
			["Zo\u00eb \u00c5str\u00f6m", "Zo\u00eb \u00c5str\u00f6m"],
		] as const) {
			layout();
			fs.mkdirSync(at(disk, "bin"), { recursive: true });
			const profile = buildRunCommandProfile({
				...protectedRunCommandPaths(),
				runtime: runtimeProtection(host({ paths: [at(asked, "bin")] })),
			});
			const put = (name: string) =>
				spawnSync("/usr/bin/sandbox-exec", [
					"-p",
					profile,
					"/usr/bin/touch",
					at(asked, "bin", name),
				]);
			for (const name of ["git", "GIT", "sh"]) {
				put(name);
				const made = fs.existsSync(at(disk, "bin", name));
				expect({ disk, asked, name, made }).toEqual({ disk, asked, name, made: false });
			}
			expect(put("tool").status).toBe(0);
		}
	});

	// The same regex guards the private data in ~/.8gent, where no literal stands beside it.
	test("private data under a home with accented letters is matched", () => {
		const root = at("jos\u00e9", ".8gent");
		fs.mkdirSync(root, { recursive: true });
		fs.writeFileSync(path.join(root, "memory.txt"), "invented\n");
		fs.writeFileSync(path.join(root, "config.json"), "{}\n");
		const cat = (file: string) =>
			spawnSync("/usr/bin/sandbox-exec", [
				"-p",
				`(version 1)(allow default)(deny file-read-data ${ownPrivateFilters(root).join(" ")})`,
				"/bin/cat",
				path.join(root, file),
			]).status;
		expect({ memory: cat("memory.txt"), config: cat("config.json") }).toEqual({
			memory: 1,
			config: 0,
		});
	});

	test("a PATH folder gets a literal rule for each name as well as the regex", () => {
		const profile = buildRunCommandProfile({
			...protectedRunCommandPaths(),
			runtime: runtimeProtection(host()),
		});
		for (const name of RUNTIME_NAMES) expect(profile).toContain(`(literal "${at("bin", name)}")`);
	});

	// F3 on #150: a background 8gent has a short PATH that does not name ~/.local/bin.
	test("a prepared folder cannot become a missing ~/.local/bin; bun can still make ~/.bun/bin", () => {
		fs.mkdirSync(at("home", ".local"), { recursive: true });
		script(at("work", "ready", "git"));
		const profile = buildRunCommandProfile({
			...protectedRunCommandPaths(),
			runtime: runtimeProtection(host({ paths: ["/usr/bin:/bin"] })),
		});
		const sh = (command: string) =>
			spawnSync("/usr/bin/sandbox-exec", ["-p", profile, "/bin/sh", "-c", command], { cwd: tmp });
		for (const c of ["mv work/ready home/.local/bin", 'ln -s "$PWD/work/ready" home/.local/bin'])
			sh(c);
		expect(fs.existsSync(at("home", ".local", "bin"))).toBe(false);
		expect(sh("mkdir -p home/.bun/bin home/.local/share").status).toBe(0);
	});

	const ordinary: Record<string, string> = {
		"run the program through its link": 'test "$(bin/bun)" = original',
		"project files": "echo a > work/a && mv work/a work/b && rm work/b",
		"install, upgrade and remove another tool":
			"cp /bin/echo bin/tool && ln -sfn /bin/ls bin/tool && rm bin/tool",
		"names that only contain a protected one": "touch bin/git-lfs bin/bun2 bin/nodemon",
		"a global package beside 8gent":
			"mkdir -p lib/node_modules/other && rm -r lib/node_modules/other",
		"a git folder in a project": "mkdir work/git work/node && touch work/bun",
		git: "cd work && git init -q . && echo a > a && git add a && git -c user.name=t -c user.email=t@t commit -qm a",
	};
	for (const [name, command] of Object.entries(ordinary)) {
		test(`still works: ${name}`, () => {
			const r = run(command);
			expect(`${r.status} ${r.stderr}`).toBe("0 ");
		});
	}
});

// The whole path a command really takes, with no injected host: a copy of Bun runs
// wrapRunCommand, so process.execPath is the copy.
describe.skipIf(!runCommandSandboxStatus().applied)("live, through wrapRunCommand", () => {
	const live = at("live");
	const exe = path.join(live, "keg", "bun");
	const probe = path.join(live, "probe.ts");

	beforeAll(() => {
		fs.mkdirSync(path.dirname(exe), { recursive: true });
		fs.copyFileSync(process.execPath, exe, fs.constants.COPYFILE_FICLONE);
		fs.chmodSync(exe, 0o755);
		fs.writeFileSync(
			probe,
			`import { spawnSync } from "node:child_process";
import { wrapRunCommand } from ${JSON.stringify(path.join(import.meta.dirname, "run-command-sandbox.ts"))};
const r = spawnSync("/bin/sh", ["-c", wrapRunCommand(process.argv[2])], { encoding: "utf8" });
console.log(JSON.stringify({ status: r.status, stderr: r.stderr }));`,
		);
	});

	const wrapped = (command: string): { status: number; stderr: string } => {
		const r = spawnSync(exe, [probe, command], {
			cwd: live,
			encoding: "utf8",
			env: { ...process.env, HOME: live, TMPDIR: os.tmpdir() },
		});
		return JSON.parse(r.stdout.trim().split("\n").at(-1) as string);
	};

	test("the running binary cannot be written or replaced", () => {
		const size = fs.statSync(exe).size;
		for (const c of [`echo x >> '${exe}'`, `echo x > '${live}/x'; mv -f '${live}/x' '${exe}'`])
			expect(wrapped(c).status).not.toBe(0);
		expect(fs.statSync(exe).size).toBe(size);
	}, 30_000);

	test("an ordinary write beside it works", () => {
		expect(wrapped(`echo x > '${live}/keg/note'`)).toEqual({ status: 0, stderr: "" });
	}, 30_000);
});
