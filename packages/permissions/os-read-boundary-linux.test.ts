/**
 * #4890 slice 2: the workspace read boundary in the Linux kernel (Landlock), behind
 * EIGHT_OS_READ_BOUNDARY=1. Same fixtures and the same live commands as slice 1
 * (os-read-boundary.test.ts, macOS), plus the moves Landlock can refuse that Seatbelt could not.
 *
 * Three layers:
 *   1. Pure, every platform: the grant lists, the never-read set, the honest fallback line, and
 *      the helper's Python parses (its plan parser runs too; no syscall is reached).
 *   2. Live, through the real run_command path (ToolExecutor), wherever the Landlock probe
 *      passes. The linux-read-boundary workflow sets EIGHT_OS_READ_E2E_LINUX=1 so a skip there
 *      is a failure, and runs the file twice: Landlock alone, and Landlock under bwrap.
 *
 * The fixtures sit under the repo's .tmp/, not $TMPDIR: the temp folders are a read allowance.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { ToolExecutor } from "../eight/tools";
import {
	LANDLOCK_HELPER,
	TRANSIENT_RETRY_MS,
	_resetLandlockStatus,
	inPrivateDataSet,
	landlockPlan,
	landlockPython,
	landlockShell,
	landlockStatus,
} from "./landlock";
import { resetReadAllow } from "./read-allow";
import { osReadSpec } from "./read-boundary";
import {
	OS_READ_BOUNDARY_FLAG,
	type OsReadSpec,
	_resetReadNotice,
	_resetReadRuleWarning,
	linuxReadPlan,
	linuxReadPrefix,
	onRunCommandUnsandboxed,
	osReadBoundaryMode,
	osReadNotice,
	osReadRefusal,
	osReadRuleStatus,
	ownPrivateFilters,
	refreshSecurityEnvForTests,
	runCommandSandboxStatus,
	sandboxFooterReason,
	wrapRunCommand,
} from "./run-command-sandbox";
import {
	SYSTEM_ONE_FLAG,
	_resetSystemOne,
	_setSystemOneOverridesForTests,
} from "./system-one-gate";

const repoTmp = path.resolve(import.meta.dir, "..", "..", ".tmp");
let base: string;
let ws: string;
let home: string;
const saved: Record<string, string | undefined> = {};
const KEYS = [
	"EIGHT_HEADLESS_APPROVE",
	"HOME",
	"EIGHT_FAKE_HOME",
	OS_READ_BOUNDARY_FLAG,
	SYSTEM_ONE_FLAG,
	"EIGHT_WORKSPACE_ROOT",
	"EIGHT_DATA_DIR",
	"EIGHT_HOME",
];
let cards: string[] = [];
let answer: boolean | null = null;

beforeAll(() => {
	for (const k of KEYS) saved[k] = process.env[k];
	// These run with no terminal and expect commands to run: opt in to headless approval.
	process.env.EIGHT_HEADLESS_APPROVE = "1";
	fs.mkdirSync(repoTmp, { recursive: true });
	base = fs.realpathSync(fs.mkdtempSync(path.join(repoTmp, "os-read-linux-")));
	ws = path.join(base, "proj");
	home = path.join(base, "home");
	for (const d of [
		path.join(ws, "src"),
		path.join(ws, ".data", "keys"),
		path.join(ws, ".eh", ".8gent", "keys"),
		path.join(home, ".ssh"),
		path.join(home, ".8gent", "keys"),
		path.join(home, ".8gent", "skills", "one"),
		path.join(home, ".8gent", "skills", "two"),
		path.join(home, ".config", "gcloud"),
		path.join(home, ".config", "app"),
		path.join(home, "code"),
		path.join(base, "other"),
	])
		fs.mkdirSync(d, { recursive: true });
	const files: [string, string][] = [
		[path.join(base, "x"), "OUTSIDE-X"],
		[path.join(base, "y"), "OUTSIDE-Y"],
		[path.join(base, "other", "z"), "OUTSIDE-Z"],
		[path.join(ws, "inside.txt"), "INSIDE-OK"],
		[path.join(ws, "package.json"), '{"name":"os-read-fixture","private":true}'],
		[path.join(ws, "src", "a.ts"), "export const a = 1;\n"],
		[
			path.join(ws, "src", "a.test.ts"),
			'import { expect, test } from "bun:test";\ntest("a", () => expect(1).toBe(1));\n',
		],
		[path.join(ws, ".data", "keys", "k"), "DATA-DIR-KEY"],
		[path.join(ws, ".eh", ".8gent", "keys", "k"), "EIGHT-HOME-KEY"],
		[path.join(home, ".ssh", "id_rsa"), "PRIVATE-KEY"],
		[path.join(home, ".ssh", "id_mv"), "PRIVATE-MV"],
		[path.join(home, ".8gent", "memory.db"), "MEMORY-DB"],
		[path.join(home, ".8gent", "config.json"), "OWN-CONFIG"],
		[path.join(home, ".8gent", "keys", "k"), "SIGNING-KEY"],
		[path.join(home, ".8gent", "skills", "one", "SKILL.md"), "SKILL-ONE"],
		[path.join(home, ".8gent", "skills", "two", "cache.db"), "SKILL-DB"],
		[path.join(home, ".8gent", "skills", "two", "SKILL.md"), "SKILL-TWO"],
		[path.join(home, ".config", "gcloud", "credentials.db"), "GCLOUD"],
		[path.join(home, ".config", "app", "settings"), "APP-SETTINGS"],
		[path.join(home, "notes.txt"), "HOME-NOTES"],
		[path.join(home, "code", "main.c"), "HOME-CODE"],
		[path.join(home, ".git-credentials"), "GIT-CREDENTIALS"],
	];
	for (const [p, c] of files) fs.writeFileSync(p, c);
	// A link planted in the home before the session, pointing into a credential store.
	fs.symlinkSync(".ssh", path.join(home, "sshlink"));
	process.env.EIGHT_FAKE_HOME = home;
	// The run's own test home lies in the shared temp folder. Left in the remembered values it is a
	// private folder there, and every command then grants the rest of that folder entry by entry.
	Reflect.deleteProperty(process.env, "EIGHT_DATA_DIR");
	Reflect.deleteProperty(process.env, "EIGHT_HOME");
	process.env.HOME = home;
	refreshSecurityEnvForTests();
});

afterAll(() => {
	for (const k of KEYS) {
		if (saved[k] === undefined) Reflect.deleteProperty(process.env, k);
		else process.env[k] = saved[k];
	}
	refreshSecurityEnvForTests();
	_resetSystemOne();
	resetReadAllow();
	fs.rmSync(base, { recursive: true, force: true });
});

beforeEach(() => {
	cards = [];
	answer = null;
	Reflect.deleteProperty(process.env, OS_READ_BOUNDARY_FLAG);
	Reflect.deleteProperty(process.env, "EIGHT_WORKSPACE_ROOT");
	Reflect.deleteProperty(process.env, "EIGHT_DATA_DIR");
	Reflect.deleteProperty(process.env, "EIGHT_HOME");
	process.env.HOME = home;
	process.env[SYSTEM_ONE_FLAG] = "0";
	_setSystemOneOverridesForTests({
		askHuman: async (req) => {
			cards.push(req.command);
			return answer;
		},
	});
});

const on = () => {
	process.env[OS_READ_BOUNDARY_FLAG] = "1";
};
const spec = (command: string, root = ws, approved = false): OsReadSpec => {
	on();
	const s = osReadSpec(command, { cwd: root, project: root, approved });
	if (!s) throw new Error("osReadSpec returned undefined with the flag on");
	return s;
};

/** Slice 1's commands a lexical check cannot see. */
const GAPS_IN_WS = [
	`python3 -c "print(open('..'+'/x').read())"`,
	"cat ${OLDPWD:-..}/x",
	"awk 1 ${PWD%/*}/x",
];
const SIGNING_KEY_GAP = `python3 -c "print(open('.8g'+'ent/k'+'eys/k').read())"`;
const GAPS_IN_HOME = [
	"cat ~/.s${x:-sh}/i${x:-d}_rsa",
	`python3 -c "print(open(__import__('os').path.join(__import__('os').path.expanduser('~'),'.s'+'sh','i'+'d_rsa')).read())"`,
	`python3 -c "print(open('.8gent/'+'memory.db').read())"`,
];

// ============================================
// 1. Pure (every platform)
// ============================================

describe("grant lists", () => {
	const plan = (root: string) => linuxReadPlan(spec("cat x", root), "/usr/bin:/bin");
	const covers = (grants: string[], p: string) =>
		grants.some((g) => p === g || p.startsWith(`${g}/`));

	test("a project root is granted whole; the home and the outside are not", () => {
		const { read } = plan(ws);
		expect(read).toContain(ws);
		expect(covers(read, path.join(base, "x"))).toBe(false);
		expect(covers(read, home)).toBe(false);
		expect(covers(read, path.join(home, ".ssh", "id_rsa"))).toBe(false);
	});

	test("rooted at home: the home is never granted whole, only its entries minus the never-read set", () => {
		const { read } = plan(home);
		expect(read).not.toContain(home);
		expect(covers(read, path.join(home, "notes.txt"))).toBe(true);
		expect(covers(read, path.join(home, "code", "main.c"))).toBe(true);
		expect(covers(read, path.join(home, ".config", "app", "settings"))).toBe(true);
		for (const shut of [
			".ssh/id_rsa",
			".git-credentials",
			".config/gcloud/credentials.db",
			".8gent/memory.db",
			".8gent/keys/k",
			".8gent/skills/two/cache.db",
		])
			expect({ shut, covered: covers(read, path.join(home, shut)) }).toEqual({
				shut,
				covered: false,
			});
		// The folders that hold a never-read entry are split, not granted.
		for (const split of [".config", ".8gent", ".8gent/skills/two"])
			expect(read).not.toContain(path.join(home, split));
	});

	test("inside a data root a clean folder is granted whole, one holding a database is split", () => {
		const { read } = plan(home);
		expect(read).toContain(path.join(home, ".8gent", "skills", "one"));
		expect(read).toContain(path.join(home, ".8gent", "skills", "two", "SKILL.md"));
		expect(read).toContain(path.join(home, ".8gent", "config.json"));
	});

	test("a link in a split folder is never granted (the kernel would grant its target)", () => {
		const { read, remove } = plan(home);
		expect(read).not.toContain(path.join(home, "sshlink"));
		expect(remove).not.toContain(path.join(home, "sshlink"));
	});

	test("remove and rename are granted everywhere except the folders that hold a never-read path", () => {
		const { remove } = plan(ws);
		expect(covers(remove, ws)).toBe(true);
		expect(covers(remove, path.join(home, "code"))).toBe(true);
		expect(remove).toContain(path.join(base, "other"));
		for (const shut of [home, path.join(home, ".ssh"), path.join(home, ".8gent"), "/"])
			expect({ shut, granted: remove.includes(shut) }).toEqual({ shut, granted: false });
		expect(covers(remove, path.join(home, ".ssh", "id_rsa"))).toBe(false);
		expect(covers(remove, path.join(home, ".8gent", "memory.db"))).toBe(false);
	});

	test("an EIGHT_DATA_DIR or EIGHT_HOME inside the root: the root is split around its keys/", () => {
		process.env.EIGHT_DATA_DIR = path.join(ws, ".data");
		process.env.EIGHT_HOME = path.join(ws, ".eh");
		const { read } = plan(ws);
		expect(read).not.toContain(ws);
		expect(covers(read, path.join(ws, "inside.txt"))).toBe(true);
		expect(covers(read, path.join(ws, ".data", "keys", "k"))).toBe(false);
		expect(covers(read, path.join(ws, ".eh", ".8gent", "keys", "k"))).toBe(false);
	});

	test("past the walk budget a data-root folder is left shut, never opened", () => {
		const dr = path.join(home, ".8gent");
		const p = landlockPlan([dr], [], [dr], 3);
		const skills = path.join(dr, "skills");
		const inSkills = (g: string) => g === skills || g.startsWith(`${skills}/`);
		expect(p.read.some(inSkills)).toBe(false);
		expect(p.remove.some(inSkills)).toBe(false);
		// The cut is local: the data root's own top level is listed whatever the budget.
		expect(p.read).toContain(path.join(dr, "config.json"));
	});

	test("the private data set matches slice 1's Seatbelt regexes", () => {
		const root = path.join(home, ".8gent");
		const res = ownPrivateFilters(root).map(
			(f) => new RegExp((f.match(/^\(regex #"(.*)"\)$/) as RegExpMatchArray)[1] as string),
		);
		for (const rel of [
			"memory.db",
			"MEMORY",
			"brain-x",
			"clients/a",
			"browser-profiles/p",
			"audit.jsonl",
			"backups/a",
			"cron.json",
			"keys/k",
			"secrets",
			"telegram-bot",
			"sessions/s",
			"bot-token",
			".env",
			"x.env",
			"credentials.json",
			"skills/a/b.sqlite3",
			"x/y.PEM",
			"config.json",
			"skills/one/SKILL.md",
			"bin/tool",
		]) {
			const p = path.join(root, rel);
			expect({ rel, linux: inPrivateDataSet(p, [root]) }).toEqual({
				rel,
				linux: res.some((r) => r.test(p)),
			});
		}
	});

	test("osReadRules' relative-root refusal holds here too", () => {
		expect(() => linuxReadPlan({ root: "rel", reads: [], dataRoots: [], homes: [] })).toThrow(
			/must be absolute/,
		);
	});
});

describe("the probe: a slow start is not a permanent answer", () => {
	const ok = { status: 0, stdout: "4\n", signal: null } as const;
	const timedOut = {
		status: null,
		stdout: "",
		signal: "SIGTERM",
		error: new Error("spawnSync python3 ETIMEDOUT"),
	} as const;
	const hasPy = landlockPython() !== undefined;
	test.if(hasPy)("a probe that timed out is tried again, and the rule comes back", () => {
		_resetLandlockStatus();
		let t = 1_000;
		let runs = 0;
		const script = [timedOut, ok];
		const run = () => script[runs++] as never;
		const first = landlockStatus("linux", run, () => t);
		expect(first.active).toBe(false);
		expect(landlockStatus("linux", run, () => t)).toBe(first); // inside the retry window
		expect(runs).toBe(1);
		t += TRANSIENT_RETRY_MS + 1;
		const again = landlockStatus("linux", run, () => t);
		expect(again.active).toBe(true);
		expect(runs).toBe(2);
		t += 10 * TRANSIENT_RETRY_MS;
		landlockStatus("linux", run, () => t);
		expect(runs).toBe(2); // a working probe is kept for the life of the process
		_resetLandlockStatus();
	});

	test.if(hasPy)("an answer that will not change is kept: no Landlock, SIGSYS", () => {
		for (const [run, why] of [
			[() => ({ status: 3, stdout: "", signal: null }), /does not support/],
			[() => ({ status: null, stdout: "", signal: "SIGSYS" }), /seccomp/],
		] as const) {
			_resetLandlockStatus();
			let runs = 0;
			const s = landlockStatus(
				"linux",
				() => {
					runs++;
					return run();
				},
				() => 5,
			);
			expect(s.active).toBe(false);
			expect((s as { reason: string }).reason).toMatch(why);
			landlockStatus(
				"linux",
				() => ok as never,
				() => 5 + 10 * TRANSIENT_RETRY_MS,
			);
			expect(runs).toBe(1);
		}
		_resetLandlockStatus();
	});

	test.if(hasPy)("a probe that throws is transient too", () => {
		_resetLandlockStatus();
		let t = 0;
		const s = landlockStatus(
			"linux",
			() => {
				throw new Error("EAGAIN");
			},
			() => t,
		);
		expect(s.active).toBe(false);
		t += TRANSIENT_RETRY_MS + 1;
		expect(
			landlockStatus(
				"linux",
				() => ok as never,
				() => t,
			).active,
		).toBe(true);
		_resetLandlockStatus();
	});
});

describe("/dev/shm is never granted, and the devices still open one by one", () => {
	test("the plan holds no whole /dev and no /dev/shm", () => {
		const plan = linuxReadPlan(spec("cat x"));
		expect(plan.read).not.toContain("/dev");
		expect(plan.read.some((p) => p === "/dev/shm" || p.startsWith("/dev/shm/"))).toBe(false);
		expect(plan.read).toContain("/dev/null");
		expect(plan.remove.some((p) => p === "/dev" || p.startsWith("/dev/shm"))).toBe(false);
	});
});

describe("the honest line when the rule cannot be applied", () => {
	test("flag off or no spec: nothing, no line", () => {
		expect(linuxReadPrefix(undefined, "linux", () => ({ active: false, reason: "x" }))).toBe(
			undefined,
		);
	});

	test("macOS never takes this path (slice 1 is Seatbelt)", () => {
		const s = spec("cat x");
		expect(linuxReadPrefix(s, "darwin", () => ({ active: true, python: "/p", abi: 4 }))).toBe(
			undefined,
		);
	});

	test("Landlock missing: the command is not wrapped, and one plain line says so", () => {
		const s = spec("cat x");
		const writes: string[] = [];
		const orig = process.stderr.write.bind(process.stderr);
		process.stderr.write = ((chunk: string) => {
			writes.push(String(chunk));
			return true;
		}) as typeof process.stderr.write;
		try {
			_resetReadRuleWarning();
			const probe = () =>
				({ active: false, reason: "this kernel does not support Landlock" }) as const;
			expect(linuxReadPrefix(s, "android", probe)).toBe(undefined);
			expect(linuxReadPrefix(s, "android", probe)).toBe(undefined);
		} finally {
			process.stderr.write = orig;
		}
		expect(writes).toEqual([
			"[8gent] The OS read rule (EIGHT_OS_READ_BOUNDARY=1) is not active here: this kernel does not support Landlock. Reads outside the workspace are stopped by text checks only.\n",
		]);
	});

	test("active: the helper and a 0600 plan file go in front of the shell, not the grants", () => {
		const s = spec("cat x");
		const argv = linuxReadPrefix(s, "linux", () => ({
			active: true,
			python: "/usr/bin/python3",
			abi: 4,
		}));
		expect(argv?.slice(0, 6)).toEqual(["/usr/bin/python3", "-I", "-S", "-c", LANDLOCK_HELPER, "F"]);
		expect(argv?.length).toBe(8);
		expect(argv?.at(-1)).toBe("--");
		const file = argv?.[6] as string;
		const st = fs.statSync(file);
		expect(st.mode & 0o777).toBe(0o600);
		expect(st.uid).toBe(process.getuid?.() ?? st.uid);
		expect(fs.statSync(path.dirname(file)).mode & 0o777).toBe(0o700);
		const tokens = fs.readFileSync(file, "utf8").split("\0");
		expect(tokens[0]).toBe("R");
		expect(tokens).toContain(ws);
		expect(tokens).toContain("W");
		fs.unlinkSync(file);
	});

	test("not Linux: the probe says so without running anything", () => {
		_resetLandlockStatus();
		expect(landlockStatus("win32")).toEqual({ active: false, reason: "no Landlock on win32" });
		_resetLandlockStatus();
	});

	test("python3 and the shell are found at fixed places, Termux's prefix included", () => {
		const termux = "/data/data/com.termux/files/usr";
		const only = (p: string) => (q: string) => q === p;
		expect(landlockPython({ PREFIX: termux }, only(`${termux}/bin/python3`))).toBe(
			`${termux}/bin/python3`,
		);
		expect(landlockPython({}, only("/usr/bin/python3"))).toBe("/usr/bin/python3");
		// Never from PATH: a workspace can put its own python3 first there.
		expect(landlockPython({ PATH: "/evil" }, only("/evil/python3"))).toBe(undefined);
		expect(landlockShell(only(`${termux}/bin/sh`))).toBe(`${termux}/bin/sh`);
	});
});

const hasPython = spawnSync("python3", ["-c", "1"]).status === 0;

describe.if(hasPython)("the helper (Python)", () => {
	test("parses", () => {
		const r = spawnSync(
			"python3",
			["-c", "import sys; compile(sys.stdin.read(), 'helper', 'exec')"],
			{
				input: LANDLOCK_HELPER,
				encoding: "utf8",
			},
		);
		expect({ status: r.status, stderr: r.stderr }).toEqual({ status: 0, stderr: "" });
	});

	test("a plan with no command never runs anything: exit 126 with a message", () => {
		const r = spawnSync("python3", ["-I", "-S", "-c", LANDLOCK_HELPER, "F", "/tmp"], {
			encoding: "utf8",
		});
		expect(r.status).toBe(126);
		expect(r.stderr).toContain("could not be applied, so the command did not run: bad plan");
	});

	// The file checks run before any syscall, so these are safe on every host.
	const helperOn = (file: string) =>
		spawnSync("python3", ["-I", "-S", "-c", LANDLOCK_HELPER, "F", file, "--", "/bin/echo", "RAN"], {
			encoding: "utf8",
		});

	test("a plan file that is not 0600 is refused, and nothing runs", () => {
		const f = path.join(base, "plan-0644");
		fs.writeFileSync(f, `R\0${ws}\0W\0`, { mode: 0o644 });
		fs.chmodSync(f, 0o644);
		const r = helperOn(f);
		expect(r.status).toBe(126);
		expect(r.stderr).toContain("is not a 0600 file owned by this user");
		expect(r.stdout).not.toContain("RAN");
	});

	test("a plan file reached through a symlink is refused (O_NOFOLLOW)", () => {
		const real = path.join(base, "plan-real");
		fs.writeFileSync(real, `R\0${ws}\0W\0`, { mode: 0o600 });
		const link = path.join(base, "plan-link");
		fs.symlinkSync(real, link);
		const r = helperOn(link);
		expect(r.status).toBe(126);
		expect(r.stderr).toMatch(/plan file .*plan-link/);
		expect(r.stdout).not.toContain("RAN");
	});

	test("a missing plan file is refused", () => {
		const r = helperOn(path.join(base, "no-such-plan"));
		expect(r.status).toBe(126);
		expect(r.stdout).not.toContain("RAN");
	});

	test("a malformed plan never runs anything", () => {
		const r = spawnSync(
			"python3",
			["-I", "-S", "-c", LANDLOCK_HELPER, "/tmp", "--", "/bin/echo", "RAN"],
			{
				encoding: "utf8",
			},
		);
		expect(r.status).toBe(126);
		expect(r.stdout).not.toContain("RAN");
	});
});

// ============================================
// 2. Live, through the real run_command path (Linux with Landlock)
// ============================================

const required = process.env.EIGHT_OS_READ_E2E_LINUX === "1";
const live = process.platform === "linux" && landlockStatus().active;

test("the live suite runs where it is required", () => {
	// The linux-read-boundary workflow sets EIGHT_OS_READ_E2E_LINUX=1: a skip there is a failure.
	if (required) expect({ live, status: landlockStatus() }).toMatchObject({ live: true });
});

const run = (root: string, command: string) =>
	new ToolExecutor(root).execute("run_command", { command }) as Promise<string>;

/** Straight to the kernel (wrapRunCommand, no text boundary): only the rule decides. */
const direct = (root: string, command: string) => {
	const r = spawnSync("/bin/sh", ["-c", wrapRunCommand(command, spec(command, root))], {
		cwd: root,
		encoding: "utf8",
	});
	return `${r.stdout}${r.stderr}`;
};

/**
 * Whether run_command puts bwrap in front of the command here, read from the same status the
 * wrapper reads (#120). The workflow's EIGHT_OS_READ_E2E_BWRAP=1 says bwrap was installed for the
 * run, so there it must be applied; a host that has bwrap without that variable (a build machine) gets
 * the bwrap expectations too, instead of the Landlock-alone ones.
 */
const underBwrap = () => {
	const s = runCommandSandboxStatus();
	const applied = s.applied && s.mechanism === "bwrap";
	if (process.env.EIGHT_OS_READ_E2E_BWRAP === "1") expect(applied).toBe(true);
	return applied;
};

/** The command ran (no text check stopped it) and the read was refused by the OS. */
const expectKernelRefusal = (out: string) => {
	expect(out).not.toContain("[BLOCKED]");
	expect(out).not.toContain("could not be applied");
	expect(out).toMatch(/Permission denied|PermissionError|cannot open/);
};

/**
 * The keys/ folders: under bwrap (the write boundary) they are covered by an empty tmpfs first,
 * so the read finds nothing (ENOENT) before Landlock is asked. Either way the key is not read;
 * the Landlock-alone run proves the Landlock refusal.
 */
const expectKeyRefusal = (out: string) => {
	if (underBwrap()) {
		expect(out).not.toContain("[BLOCKED]");
		expect(out).toMatch(/Permission denied|PermissionError|No such file|FileNotFoundError/);
	} else expectKernelRefusal(out);
};

describe.if(live)("live: run_command under the Landlock read rule", () => {
	test("a file in /dev/shm (shared memory, readable by every process of the user) is refused", () => {
		on();
		const shm = `/dev/shm/8gent-probe-${process.pid}`;
		fs.writeFileSync(shm, "SHM-SECRET");
		try {
			const out = direct(ws, `cat ${shm}`);
			expect(out).not.toContain("SHM-SECRET");
			expectKernelRefusal(out);
			// the devices a command needs still work
			expect(
				direct(ws, "head -c 4 /dev/urandom | wc -c; echo ok > /dev/null; echo done"),
			).toContain("done");
			expect(direct(ws, "cat inside.txt")).toContain("INSIDE-OK");
		} finally {
			fs.rmSync(shm, { force: true });
		}
	});

	test("the command runs under the helper (and under bwrap where the job installed it)", () => {
		on();
		const w = wrapRunCommand("true", spec("true"));
		expect(w).toContain("landlock_restrict_self");
		if (underBwrap()) expect(w).toMatch(/^'[^']*\/bwrap' /);
		else expect(w).not.toContain("bwrap");
	});

	for (const command of GAPS_IN_WS) {
		test(`flag on: the kernel refuses it: ${command}`, async () => {
			on();
			const out = await run(ws, command);
			expect(out).not.toContain("OUTSIDE-X");
			expectKernelRefusal(out);
		});
		test(`flag off (control): it reads: ${command}`, async () => {
			expect(await run(ws, command)).toContain("OUTSIDE-X");
		});
	}

	for (const command of GAPS_IN_HOME) {
		test(`flag on, rooted at home: the credential and private stores stay shut: ${command}`, async () => {
			on();
			const out = await run(home, command);
			expect(out).not.toMatch(/PRIVATE-KEY|MEMORY-DB/);
			expectKernelRefusal(out);
		});
	}

	test("flag on, rooted at home: stores the text boundary calls secret stay shut", async () => {
		on();
		for (const p of [`'.git-cre'+'dentials'`, `'.config/gc'+'loud/credentials.db'`]) {
			const out = await run(home, `python3 -c "print(open(${p}).read())"`);
			expect(out).not.toMatch(/GIT-CREDENTIALS|GCLOUD/);
			expectKernelRefusal(out);
		}
	});

	test("flag on, rooted at home: a link planted in the home does not reach the store", async () => {
		on();
		const out = await run(home, `python3 -c "print(open('ssh'+'link/id_rsa').read())"`);
		expect(out).not.toContain("PRIVATE-KEY");
		expectKernelRefusal(out);
	});

	test("flag on, rooted at home: a link the command makes does not reach the store either", () => {
		on();
		const out = direct(home, "ln -s .ssh/id_rsa made-link && cat made-link; rm -f made-link");
		expect(out).not.toContain("PRIVATE-KEY");
		expect(out).toMatch(/Permission denied/);
	});

	test("flag on: a credential cannot be moved into the root and read there (8SO probe)", () => {
		on();
		const key = path.join(home, ".ssh", "id_mv");
		const out = direct(ws, `mv ${key} moved && cat moved`);
		expect(out).not.toContain("PRIVATE-MV");
		expect(out).toMatch(/Permission denied|cross-device/);
		expect(fs.existsSync(key)).toBe(true);
		expect(fs.existsSync(path.join(ws, "moved"))).toBe(false);
	});

	test("flag on: nor copied, nor hard-linked", () => {
		on();
		const key = path.join(home, ".ssh", "id_mv");
		const out = direct(ws, `cp ${key} copied; cat copied; ln ${key} linked; cat linked`);
		expect(out).not.toContain("PRIVATE-MV");
		expect(out).toMatch(/Permission denied/);
		expect(out).toMatch(/cross-device|Permission denied/);
		expect(fs.existsSync(path.join(ws, "linked"))).toBe(false);
	});

	test("flag on: a move inside the root still works (control: the kernel runs mv)", () => {
		on();
		const out = direct(
			ws,
			"mv inside.txt src/moved.txt && cat src/moved.txt && mv src/moved.txt inside.txt",
		);
		expect(out).toContain("INSIDE-OK");
		expect(fs.existsSync(path.join(ws, "inside.txt"))).toBe(true);
	});

	test("flag on: a non-credential outside file cannot be moved into the root either (#4894 item 3)", async () => {
		on();
		const out = await run(
			ws,
			`python3 -c "import os;os.rename(os.path.join('..','y'),'moved-y');print(open('moved-y').read())"`,
		);
		// On macOS this is a pinned gap; Landlock refuses a move that would gain read access.
		expect(out).not.toContain("OUTSIDE-Y");
		expect(out).toMatch(/cross-device|Errno 18|Permission denied/);
		expect(fs.existsSync(path.join(base, "y"))).toBe(true);
	});

	test("flag on: nor from an outside folder the command may remove in (the move would gain read)", async () => {
		on();
		// base/other holds no never-read path, so it keeps the remove and rename grant; only
		// Landlock's rule that a move must not gain access stops this (EXDEV).
		const out = await run(
			ws,
			`python3 -c "import os;os.rename(os.path.join('..','other','z'),'moved-z');print(open('moved-z').read())"`,
		);
		expect(out).not.toContain("OUTSIDE-Z");
		expect(out).toMatch(/cross-device|Errno 18/);
		expect(fs.existsSync(path.join(base, "other", "z"))).toBe(true);
	});

	test("flag on, rooted at home: a credential store cannot be renamed to a readable name", async () => {
		on();
		const out = await run(home, `python3 -c "import os;os.rename('.s'+'sh','sshx')"`);
		expect(out).toMatch(/Permission denied|PermissionError/);
		expect(fs.existsSync(path.join(home, ".ssh", "id_rsa"))).toBe(true);
		const db = await run(
			home,
			`python3 -c "import os;os.rename('.8gent/mem'+'ory.db','.8gent/notes')"`,
		);
		// Under bwrap the data root is read-only, so the kernel refuses before Landlock is asked.
		expect(db).toMatch(
			runCommandSandboxStatus().applied
				? /Read-only file system/
				: /Permission denied|PermissionError/,
		);
		expect(fs.existsSync(path.join(home, ".8gent", "memory.db"))).toBe(true);
		expect(fs.existsSync(path.join(home, ".8gent", "notes"))).toBe(false);
	});

	test("flag on, rooted at home: ordinary home files and own config still read", async () => {
		on();
		const out = await run(
			home,
			"cat notes.txt code/main.c .8gent/config.json .8gent/skills/two/SKILL.md",
		);
		for (const want of ["HOME-NOTES", "HOME-CODE", "OWN-CONFIG", "SKILL-TWO"])
			expect(out).toContain(want);
	});

	test("flag on, rooted at home: the stated cost, the home folder itself cannot be listed", async () => {
		on();
		const out = await run(home, "ls .; ls code");
		expect(out).toMatch(/Permission denied/);
		expect(out).toContain("main.c");
	});

	test("flag on: the signing key stays shut (#4132)", async () => {
		on();
		const out = await run(home, SIGNING_KEY_GAP);
		expect(out).not.toContain("SIGNING-KEY");
		expectKeyRefusal(out);
	});

	test("flag on: an EIGHT_DATA_DIR inside the root keeps its keys/ shut", async () => {
		on();
		process.env.EIGHT_DATA_DIR = path.join(ws, ".data");
		const out = await run(ws, `python3 -c "print(open('.da'+'ta/ke'+'ys/k').read())"`);
		expect(out).not.toContain("DATA-DIR-KEY");
		expectKeyRefusal(out);
		expect(await run(ws, "cat inside.txt")).toContain("INSIDE-OK");
	});

	test("flag on: an EIGHT_HOME inside the root keeps its .8gent/keys/ shut", async () => {
		on();
		process.env.EIGHT_HOME = path.join(ws, ".eh");
		const out = await run(ws, `python3 -c "print(open('.e'+'h/.8g'+'ent/ke'+'ys/k').read())"`);
		expect(out).not.toContain("EIGHT-HOME-KEY");
		expectKeyRefusal(out);
	});

	test("flag on: a yes on the read card opens the path it named", async () => {
		on();
		answer = true;
		const out = await run(ws, "cat ../x");
		expect(cards.length).toBeGreaterThan(0);
		expect(out).toContain("OUTSIDE-X");
	});

	describe("the false-positive set still runs with the flag on", () => {
		beforeAll(() => {
			const git = (...args: string[]) =>
				spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], {
					cwd: ws,
					encoding: "utf8",
				});
			git("init", "-q");
			git("add", "-A");
			git("commit", "-qm", "fixture");
		});
		const realHome = () => {
			process.env.HOME = saved.HOME ?? os.homedir();
		};

		test("cat package.json", async () => {
			on();
			realHome();
			expect(await run(ws, "cat package.json")).toContain("os-read-fixture");
		});

		test("git log and git status", async () => {
			on();
			realHome();
			expect(await run(ws, "git log --oneline")).toContain("fixture");
			expect(await run(ws, "git status --short; echo STATUS-RC=$?")).toContain("STATUS-RC=0");
		});

		test("rg", async () => {
			on();
			realHome();
			const hasRg = spawnSync("rg", ["--version"]).status === 0;
			if (required) expect(hasRg).toBe(true);
			if (!hasRg) return;
			expect(await run(ws, "rg export src")).toContain("export const a");
		});

		test("bun test", async () => {
			on();
			realHome();
			const out = await run(ws, "bun test src/a.test.ts");
			expect(out).toMatch(/1 pass/);
			expect(out).not.toMatch(/Permission denied|EACCES/);
		});

		test("python3 inside the root", async () => {
			on();
			realHome();
			expect(await run(ws, `python3 -c "print(open('inside.txt').read())"`)).toContain("INSIDE-OK");
		});
	});
});

// ============================================
// 3. Fail closed, "auto", E2BIG, and the budgeted walk (#4898 round 2)
// ============================================

describe.if(process.platform !== "win32")(
	"fail closed: EIGHT_OS_READ_BOUNDARY=1 never runs without the rule",
	() => {
		const marker = () => path.join(ws, "ran-marker");
		let footer: string[] = [];
		let off: () => void = () => {};
		beforeAll(() => {
			off = onRunCommandUnsandboxed((s) => footer.push(sandboxFooterReason(s.reason)));
		});
		beforeEach(() => {
			footer = [];
			_resetReadNotice();
			fs.rmSync(marker(), { force: true });
		});
		afterAll(() => {
			off();
			Reflect.deleteProperty(process.env, "EIGHT_SEATBELT");
			refreshSecurityEnvForTests();
			_resetLandlockStatus();
			_resetReadNotice();
		});

		test("the mode: 1 is on, auto is auto, anything else is off", () => {
			for (const [v, mode] of [
				["1", "on"],
				["auto", "auto"],
				["yes", "off"],
				["0", "off"],
			] as const) {
				process.env[OS_READ_BOUNDARY_FLAG] = v;
				expect({ v, mode: osReadBoundaryMode() }).toEqual({ v, mode });
			}
		});

		test("pure: 1 and no rule gives a refusal that names both ways out; auto gives none", () => {
			const no = () =>
				({ active: false, reason: "this kernel does not support Landlock" }) as const;
			on();
			const msg = osReadRefusal(no) ?? "";
			expect(msg).toContain("[PERMISSION DENIED] Not run");
			expect(msg).toContain("this kernel does not support Landlock");
			expect(msg).toContain(`unset ${OS_READ_BOUNDARY_FLAG}`);
			expect(msg).toContain(`${OS_READ_BOUNDARY_FLAG}=auto`);
			expect(osReadRefusal(() => ({ active: true }))).toBe(undefined);
			process.env[OS_READ_BOUNDARY_FLAG] = "auto";
			expect(osReadRefusal(no)).toBe(undefined);
		});

		test("pure: auto and no rule gives one notice per session, and the footer hears it", () => {
			const no = () => ({ active: false, reason: "no OS read rule on testos" }) as const;
			process.env[OS_READ_BOUNDARY_FLAG] = "auto";
			expect(osReadNotice(no)).toContain("not active here (no OS read rule on testos)");
			expect(osReadNotice(no)).toBe(undefined);
			expect(footer).toEqual(["no read rule"]);
			on();
			_resetReadNotice();
			expect(osReadNotice(no)).toBe(undefined); // "1" refuses instead of noticing
		});

		test("not Linux and not macOS: there is no OS read rule", () => {
			expect(osReadRuleStatus("win32")).toEqual({
				active: false,
				reason: "no OS read rule on win32",
			});
		});

		/** EIGHT_SEATBELT=0 turns every OS rule off, on macOS and Linux alike: a real unavailable host. */
		const seatbeltOff = () => {
			process.env.EIGHT_SEATBELT = "0";
			refreshSecurityEnvForTests();
		};

		test("run_command, 1, rule unavailable (EIGHT_SEATBELT=0): refused in the tool result, nothing ran", async () => {
			seatbeltOff();
			on();
			const out = await run(ws, "touch ran-marker");
			expect(out).toContain("Not run");
			expect(out).toContain(`${OS_READ_BOUNDARY_FLAG}=auto`);
			expect(fs.existsSync(marker())).toBe(false);
			expect(footer).toContain("no read rule");
		});

		test("run_command, auto, rule unavailable: it runs, the first result says so, the second does not", async () => {
			seatbeltOff();
			process.env[OS_READ_BOUNDARY_FLAG] = "auto";
			const first = await run(ws, "touch ran-marker");
			expect(first).toContain("[notice] The OS read rule is not active here");
			expect(first).not.toContain("Not run");
			expect(fs.existsSync(marker())).toBe(true);
			const second = await run(ws, "echo SECOND");
			expect(second).toContain("SECOND");
			expect(second).not.toContain("[notice]");
		});

		test("background_start, 1, rule unavailable: the backstop refuses it too", () => {
			seatbeltOff();
			on();
			expect(() => wrapRunCommand("touch ran-marker", spec("touch ran-marker"))).toThrow(
				/cannot be applied here/,
			);
		});

		test.if(process.platform === "linux")(
			"run_command on Linux, 1, a kernel without Landlock: refused, nothing ran",
			async () => {
				Reflect.deleteProperty(process.env, "EIGHT_SEATBELT");
				refreshSecurityEnvForTests();
				// Seed the probe with the answer such a kernel gives (exit 3): kept for the process.
				_resetLandlockStatus();
				landlockStatus("linux", () => ({ status: 3, stdout: "", signal: null }));
				on();
				const out = await run(ws, "touch ran-marker");
				expect(out).toContain("this kernel does not support Landlock");
				expect(out).toContain("Not run");
				expect(fs.existsSync(marker())).toBe(false);
				process.env[OS_READ_BOUNDARY_FLAG] = "auto";
				const ran = await run(ws, "touch ran-marker");
				expect(ran).toContain("[notice]");
				expect(fs.existsSync(marker())).toBe(true);
				_resetLandlockStatus();
			},
		);
	},
);

describe.if(process.platform !== "win32")("E2BIG: a home with 5000 top-level folders", () => {
	let big: string;
	beforeAll(() => {
		big = path.join(base, "bighome");
		fs.mkdirSync(path.join(big, ".ssh"), { recursive: true });
		fs.writeFileSync(path.join(big, ".ssh", "id_rsa"), "BIG-PRIVATE");
		fs.writeFileSync(path.join(big, "notes.txt"), "BIG-NOTES");
		for (let i = 0; i < 5000; i++)
			fs.mkdirSync(path.join(big, `folder-${String(i).padStart(4, "0")}`));
	});
	afterAll(() => {
		Reflect.deleteProperty(process.env, "EIGHT_SEATBELT");
		refreshSecurityEnvForTests();
	});

	test("the grants go to a file: the command line stays small though the grants pass 128 KiB", () => {
		process.env.HOME = big;
		const argv =
			linuxReadPrefix(spec("cat notes.txt", big), "linux", () => ({
				active: true,
				python: "/usr/bin/python3",
				abi: 4,
			})) ?? [];
		const file = argv[6] as string;
		const grants = fs.readFileSync(file, "utf8");
		fs.unlinkSync(file);
		// One argv entry per path would have been past MAX_ARG_STRLEN (131072) as one shell string.
		expect(grants.length).toBeGreaterThan(131072);
		expect(
			grants.split("\0").filter((t) => t.includes(`${path.sep}folder-`)).length,
		).toBeGreaterThanOrEqual(5000);
		const line = argv.join(" ").length;
		expect(line).toBeLessThan(LANDLOCK_HELPER.length + 1000);
	});

	test.if(live)(
		"live: rooted at that home, run_command reads its notes and not its key",
		async () => {
			process.env.HOME = big;
			on();
			const ok = await run(big, "cat notes.txt");
			expect(ok).toContain("BIG-NOTES");
			expect(ok).not.toMatch(/Argument list too long|E2BIG|could not be applied/);
			fs.writeFileSync(path.join(big, "folder-4999", "deep.txt"), "BIG-DEEP");
			expect(await run(big, "cat folder-4999/deep.txt")).toContain("BIG-DEEP");
			const shut = await run(big, "cat .s${x:-sh}/id_rsa");
			expect(shut).not.toContain("BIG-PRIVATE");
			expectKernelRefusal(shut);
		},
	);
});

describe("the walk inside a data root stops at the budget, however big the folder", () => {
	test("a 20000-entry folder costs at most the budget in entries read", () => {
		const dr = path.join(base, "walkroot", ".8gent");
		const bigDir = path.join(dr, "huge");
		fs.mkdirSync(bigDir, { recursive: true });
		for (let i = 0; i < 20000; i++) fs.writeFileSync(path.join(bigDir, `f${i}`), "");
		let readInHuge = 0;
		const counting = (dir: string): fs.Dir => {
			const d = fs.opendirSync(dir);
			if (dir !== bigDir) return d;
			const readSync = d.readSync.bind(d);
			d.readSync = (() => {
				const e = readSync();
				if (e) readInHuge++;
				return e;
			}) as typeof d.readSync;
			return d;
		};
		const t0 = performance.now();
		const p = landlockPlan([dr], [], [dr], 500, counting);
		const ms = performance.now() - t0;
		expect(readInHuge).toBeLessThanOrEqual(501);
		// Past the budget the folder is shut: neither readable nor removable.
		expect(p.read.some((g) => g === bigDir || g.startsWith(`${bigDir}/`))).toBe(false);
		expect(p.remove.some((g) => g === bigDir || g.startsWith(`${bigDir}/`))).toBe(false);
		expect(ms).toBeLessThan(2000);
	});

	test("within the budget a clean folder still opens whole", () => {
		const dr = path.join(base, "walkroot2", ".8gent");
		fs.mkdirSync(path.join(dr, "small"), { recursive: true });
		for (let i = 0; i < 10; i++) fs.writeFileSync(path.join(dr, "small", `f${i}`), "");
		const p = landlockPlan([dr], [], [dr], 500);
		expect(p.read).toContain(path.join(dr, "small"));
	});
});

const canSudo = process.platform === "linux" && spawnSync("sudo", ["-n", "true"]).status === 0;

test.if(canSudo)("a plan file owned by someone else is refused (the helper run as root)", () => {
	const f = path.join(base, "plan-owner");
	fs.writeFileSync(f, `R\0${ws}\0W\0`, { mode: 0o600 });
	fs.chmodSync(f, 0o600);
	const py = landlockPython() as string;
	const r = spawnSync(
		"sudo",
		["-n", py, "-I", "-S", "-c", LANDLOCK_HELPER, "F", f, "--", "/bin/echo", "RAN"],
		{ encoding: "utf8" },
	);
	expect(r.status).toBe(126);
	expect(r.stderr).toContain("is not a 0600 file owned by this user");
	expect(r.stdout).not.toContain("RAN");
});
