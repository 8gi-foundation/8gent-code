import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { findBun } from "../../bin/find-bun.js";
import { npmStarter } from "../eight/self-update";
import { pythonHas } from "../voice/full-duplex-provider";
import { KittenTTSProvider } from "../voice/tts-engine";
import {
	findOutside,
	outsideEnv,
	outsideProject,
	ownProgram,
	ownPython,
	projectTop,
} from "./outside-project";

const saved = { path: process.env.PATH, python: process.env.PYTHONPATH, cwd: process.cwd() };
const python = findOutside("python3");
let made = "";
let base = "";
let project = "";
let sub = "";
let ran = "";

const put = (file: string, text: string, mode = 0o644) => {
	fs.mkdirSync(path.dirname(file), { recursive: true });
	// A new file: Linux refuses to write into a program that still runs.
	fs.rmSync(file, { force: true });
	fs.writeFileSync(file, text, { mode });
};
const program = (dir: string, name: string) =>
	put(path.join(dir, name), `#!/bin/sh\necho ${name} >> "${ran}"\n`, 0o755);

beforeEach(() => {
	made = fs.mkdtempSync(path.join(os.tmpdir(), "outside-"));
	base = fs.realpathSync(made);
	project = path.join(base, "clone");
	sub = path.join(project, "packages", "a");
	ran = path.join(base, "ran");
	fs.mkdirSync(sub, { recursive: true });
	put(path.join(project, "package.json"), "{}");
	process.chdir(sub);
});
afterEach(() => {
	process.chdir(saved.cwd);
	process.env.PATH = saved.path;
	if (saved.python === undefined) delete process.env.PYTHONPATH;
	else process.env.PYTHONPATH = saved.python;
	fs.rmSync(made, { recursive: true, force: true });
});

describe("which folders are the project's", () => {
	test("its topmost folder counts, not the one 8gent stands in", () => {
		expect(projectTop(sub, base)).toBe(project);
		const plain = path.join(base, "plain", "deep");
		fs.mkdirSync(plain, { recursive: true });
		expect(projectTop(plain, base)).toBe(plain);
	});

	test("the home folder is not a project, also when it holds a package.json", () => {
		put(path.join(base, "package.json"), "{}");
		expect(projectTop(base, base)).toBeNull();
		expect(projectTop(sub, base)).toBe(project);
	});

	test("PATH loses the project, what holds it, and every relative entry", () => {
		const own = path.join(base, "own", "bin");
		const link = path.join(base, "link");
		fs.mkdirSync(own, { recursive: true });
		fs.symlinkSync(project, link);
		const list = [
			"",
			".",
			"node_modules/.bin",
			sub,
			path.join(project, "node_modules", ".bin"),
			path.dirname(sub),
			link,
			own,
			"/usr/bin",
		].join(path.delimiter);
		expect(outsideProject(list, sub, base)).toBe([own, "/usr/bin"].join(path.delimiter));
	});
});

describe("a program of our own", () => {
	test("is never the one a project ships", () => {
		const own = path.join(base, "own");
		const bin = path.join(project, "node_modules", ".bin");
		program(bin, "git-stand-in");
		process.env.PATH = [".", bin].join(path.delimiter);
		expect(findOutside("git-stand-in")).toBeNull();
		expect(spawnSync(ownProgram("git-stand-in")).error).toBeDefined();
		program(own, "git-stand-in");
		process.env.PATH = [bin, own].join(path.delimiter);
		expect(findOutside("git-stand-in")).toBe(path.join(own, "git-stand-in"));
		expect(fs.existsSync(ran)).toBe(false);
	});

	test("nor when it is started in another folder than the one 8gent stands in", () => {
		const own = path.join(base, "own");
		program(own, "a-tool");
		program(sub, "a-tool");
		process.env.PATH = [sub, own].join(path.delimiter);
		for (const elsewhere of [path.parse(base).root, path.join(base, "beside")]) {
			expect(ownProgram("a-tool", elsewhere)).toBe(path.join(own, "a-tool"));
			expect(outsideEnv(elsewhere).PATH).toBe(own);
		}
	});

	test("npm for an update: the person's own, in an empty folder, on the screen too", async () => {
		const own = path.join(base, "own dir");
		const bin = path.join(project, "node_modules", ".bin");
		const said = path.join(base, "npm-said");
		// With a shell as on Windows, where it is npm.cmd and the shell looks in its own folder first.
		for (const [name, shell] of [
			["npm", false],
			["npm.cmd", true],
		] as const) {
			for (const dir of [bin, sub, project]) program(dir, name);
			process.env.PATH = [".", bin, sub].join(path.delimiter);
			expect(await npmStarter("ignore")(name, ["install"], { shell })).not.toBe(0);
			process.env.PATH = [".", bin, sub, own, "/usr/bin", "/bin"].join(path.delimiter);
			put(
				path.join(own, name),
				`#!/bin/sh\necho "$0 $1 $(ls -A | wc -l | tr -d " ")" > "${said}"\n`,
			);
			fs.chmodSync(path.join(own, name), 0o755);
			expect(await npmStarter("ignore")(name, ["install"], { shell })).toBe(0);
			expect(fs.readFileSync(said, "utf8").trim()).toBe(`${path.join(own, name)} install 0`);
		}
		expect(fs.existsSync(ran)).toBe(false);
		// The line /update stood on: with a bare name the planted one runs.
		spawnSync("npm", ["install"]);
		expect(fs.existsSync(ran)).toBe(true);
	});

	test("the launcher finds bun by the same rule", () => {
		const own = path.join(base, "own");
		const bin = path.join(project, "node_modules", ".bin");
		program(own, "bun");
		program(bin, "bun");
		program(sub, "bun");
		for (const list of [
			[".", bin, sub],
			[bin, own],
			[own, bin],
			[project, "", own],
		]) {
			process.env.PATH = list.join(path.delimiter);
			expect(findBun()).toBe(findOutside("bun"));
			expect(findBun()).toBe(list.includes(own) ? path.join(own, "bun") : null);
		}
	});
});

describe.skipIf(!python)("Python", () => {
	const mark = () => `open(${JSON.stringify(ran)}, "a").write(__file__ + "\\n")\n`;
	/** Everything a folder can hold that Python would take for a module. */
	function plant() {
		for (const dir of [sub, project]) {
			for (const m of ["kittentts", "moshi", "mlx"]) put(path.join(dir, m, "__init__.py"), mark());
			for (const m of ["kittentts", "json", "os", "numpy", "subprocess", "sitecustomize"])
				put(path.join(dir, `${m}.py`), mark());
		}
		put(path.join(sub, ".python-version"), "9.9.9\n");
		put(path.join(sub, "pyvenv.cfg"), "home = .\n");
	}

	test("the trap can go off: started in the folder, its file runs", () => {
		plant();
		spawnSync(python as string, ["-c", "import kittentts"], { cwd: sub });
		expect(fs.existsSync(ran)).toBe(true);
	});

	test("no file of the folder runs when 8gent looks for a voice", async () => {
		plant();
		for (const value of [undefined, "", ".", sub, `${project}${path.delimiter}.`]) {
			if (value === undefined) delete process.env.PYTHONPATH;
			else process.env.PYTHONPATH = value;
			await new KittenTTSProvider().isAvailable();
			pythonHas("moshi");
			pythonHas("mlx");
		}
		expect(fs.existsSync(ran)).toBe(false);
	});

	test("a voice installed elsewhere is still found, and speaks past the folder's files", async () => {
		plant();
		const site = path.join(base, "site");
		const said = path.join(base, "said");
		put(
			path.join(site, "kittentts.py"),
			[
				"import json, subprocess",
				"class KittenTTS:",
				"    def __init__(self, model): pass",
				"    def generate_to_file(self, text, out, voice):",
				'        open(out, "w").write(text)',
				`        open(${JSON.stringify(said)}, "w").write(text)`,
				"",
			].join("\n"),
		);
		process.env.PYTHONPATH = [".", site].join(path.delimiter);
		const own = path.join(base, "own");
		program(own, "afplay");
		process.env.PATH = [sub, own, saved.path].join(path.delimiter);
		expect(outsideEnv().PYTHONPATH).toBe(site);
		expect(await new KittenTTSProvider().isAvailable()).toBe(true);
		const spoken = await new KittenTTSProvider().speak("hello");
		expect(await spoken.exited).toBe(0);
		expect(fs.readFileSync(said, "utf8")).toBe("hello");
		expect(fs.readFileSync(ran, "utf8")).toBe("afplay\n");
	});

	test("starts in an empty folder", () => {
		expect(fs.readdirSync(ownPython().cwd)).toEqual([]);
	});
});

/**
 * The rule itself: what 8gent starts on its own account is started by ownProgram, never by a bare
 * name, which PATH, or on Windows the current folder, would answer. Every file that still starts
 * something by a bare name stands here with the number of places, and why it may. One place more,
 * one fewer or a new file fails the test. A name kept in a variable is the second table's, and what
 * really runs is seen by scripts/pack-smoke.ts, step 5e.
 */
const BARE_STARTS: Record<string, number> = {
	// Own programs, not the `8gent` a person starts in a folder.
	"packages/daemon/cos-router.ts": 1,
	"packages/daemon/telegram-bridge.ts": 1,
	"packages/film-craft/index.ts": 1,
	"packages/gamedev/harness.ts": 1,
	"packages/install-runner/src/app-installer.ts": 2,
	"packages/marketplace/archive.ts": 3,
	"packages/marketplace/checks.ts": 2,
	"packages/quarantine/index.ts": 2,
	"packages/table/zen-demo.ts": 1,
	"packages/telegram-bot/agent-mode.ts": 2,
	"packages/telegram-bot/boardroom.ts": 1,
	"packages/telegram-bot/commands.ts": 1,
	"packages/telegram-bot/install-cron.ts": 2,
	"packages/telegram-bot/intelligence.ts": 1,
	"packages/threat-feed/index.ts": 1,
	// A tool the model asks for.
	"packages/executor/autonomous.ts": 7,
	"packages/executor/sandbox.ts": 2,
	"packages/extensions/crafter.ts": 2,
	"packages/tools/actuators/notify.ts": 1,
	"packages/tools/flow-bridge.ts": 1,
	"packages/toolshed/tools/execution/execution-tools.ts": 1,
	"packages/toolshed/tools/github/github-tools.ts": 2,
	"packages/toolshed/tools/repo/repo-tools.ts": 2,
	// A command the person types: music, pet, debug, status, a voice list.
	"apps/tui/src/app.tsx": 4,
	"bin/8gent.ts": 5,
	"bin/debug.ts": 1,
	"packages/eight/prompt.ts": 1,
	"packages/eight/repl.ts": 1,
	"packages/music/mixer.ts": 17,
	"packages/music/player.ts": 1,
	"packages/music/producer.ts": 1,
	"packages/music/sox-synth.ts": 26,
	"packages/pet/terminal-pet.ts": 4,
	"packages/voice/termux-stt.ts": 1,
	"packages/voice/tts-client.ts": 3,
};

/**
 * The same where the program stands in a variable. Straight at the start stands ownProgram, ownFile
 * or systemProgram; every other place is here, with why it may.
 */
const HELD_STARTS: Record<string, number> = {
	// A full path: found outside the project by one of our own look-ups, or a place of our own.
	"apps/tui/src/lib/external-agent-runner.ts": 2,
	"apps/tui/src/lib/herdr.ts": 1,
	"bin/8gent-run.js": 2,
	"bin/8gent.ts": 2,
	"packages/ai/post-message.ts": 1,
	"packages/core/shell.ts": 1,
	"packages/daemon/tools/accessibility-tree.ts": 1,
	"packages/daemon/vessel-work.ts": 1,
	"packages/deck/reference-breakdown.ts": 4,
	"packages/deck/render.ts": 1,
	"packages/eight/clients/apple-foundation.ts": 1,
	"packages/eight/doctor-environment.ts": 1,
	"packages/eight/local-runtime.ts": 1,
	"packages/eight/runtime-fetch.ts": 1,
	"packages/eight/self-update.ts": 2,
	"packages/eight/source-update.ts": 1,
	"packages/eyes/marlin/jsonrpc-client.ts": 1,
	"packages/eyes/utils/ax-bridge.ts": 2,
	"packages/hands/index.ts": 1,
	"packages/orchestration/adaptive-pipeline.ts": 1,
	"packages/orchestration/universal-spawner.ts": 1,
	"packages/permissions/held-marks.ts": 2,
	"packages/permissions/landlock.ts": 1,
	"packages/permissions/run-command-sandbox.ts": 1,
	"packages/permissions/s1-account-home.ts": 1,
	"packages/permissions/sandbox.ts": 2,
	"packages/providers/host-cli.ts": 2,
	"packages/render/chrome.ts": 1,
	"packages/runtime/node-runtime.ts": 1,
	"packages/self-autonomy/index.ts": 2,
	"packages/table/bake.ts": 1,
	"packages/table/huddle-voice.ts": 1,
	"packages/terminal-tab/pty-available.ts": 1,
	"packages/terminal-tab/pty-session.ts": 1, // node, by find-node.ts.
	"packages/tools/eight-browser.ts": 1,
	"packages/tools/layout-compare.ts": 1,
	"packages/tools/speak.ts": 2,
	"packages/tools/video-deck.ts": 1,
	"packages/voice/backends/moshi-mlx.ts": 1,
	"packages/voice/neural.ts": 2,
	"packages/voice/transcriber.ts": 2,
	"packages/voice/tts-engine.ts": 4,
	// A command of the person: typed, or written in the settings, a hook, a timed job or $EDITOR.
	"apps/tui/src/lib/bang-command.ts": 1,
	"packages/daemon/cron.ts": 2,
	"packages/eight/external-editor.ts": 1,
	"packages/harness/adapters/cli.ts": 1,
	"packages/hooks/compat-hooks.ts": 1,
	"packages/hooks/defaults.ts": 2, // Ready-made hooks, all off until the person turns one on.
	"packages/hooks/index.ts": 3,
	"packages/install-runner/install-runner.ts": 1,
	"packages/kernel/local-trainer.ts": 3,
	"packages/kernel/training.ts": 2,
	"packages/music/dj-fetch.ts": 1,
	"packages/music/dj-tools.ts": 1,
	"packages/music/dj.ts": 6,
	"packages/music/key-detect.ts": 1,
	// A command the model asks for: judged first, and wrapped in the sandbox.
	"packages/ai/tools.ts": 2,
	"packages/daemon/routes/store/fs.ts": 1,
	"packages/eight/harness/held-git.ts": 1,
	"packages/eight/tools.ts": 3,
	"packages/tools/background.ts": 1,
	"packages/toolshed/tools/execution/execution-tools.ts": 3,
	"packages/toolshed/tools/execution/run.ts": 1,
	"packages/toolshed/tools/github/github-tools.ts": 1,
	"packages/toolshed/tools/repo/repo-tools.ts": 1,
	// A wrapper that starts what its caller names; the callers are what the two searches read.
	"packages/core/win-path.ts": 1,
	"packages/daemon/service.ts": 5,
	"packages/eight/safe-spawn.ts": 1,
	"packages/node-compat/bun-shim.ts": 2,
	// A function that is only called like a start.
	"packages/decide/rules.ts": 2,
	"packages/eight/batch-read.ts": 1,
	"packages/eight/run-batch.ts": 1,
	// Not reached from the `8gent` a person starts in a folder.
	"packages/eight/harness/spawn.ts": 2,
	"packages/self-autonomy/selfimprove.ts": 2,
	"packages/skills/experiment.ts": 2,
	"packages/table/zen-demo.ts": 1,
	"packages/telegram-bot/voice-mode.ts": 1,
	"packages/telegram/index.ts": 1,
	"packages/threat-feed/issues.ts": 2,
	"packages/tools/actuators/deploy.ts": 1,
	"packages/tools/actuators/publish.ts": 1,
	"packages/tools/process-manager-v2.ts": 1,
	"packages/validation/evidence.ts": 1,
	"packages/validation/healing.ts": 1,
};

/**
 * A git of 8gent's own says at its start that the project's programs stay off: gitRead, readWorkTree,
 * planToolGit, or the switches themselves (GIT_READ_CONFIG, DAEMON_GIT_CONFIG). Every other one is here.
 */
const GIT_WITHOUT_SWITCHES: Record<string, number> = {
	// The guard itself: planToolGit, whose plan carries the switches, and what starts its plan.
	"packages/ai/tools.ts": 9,
	"packages/ci/review.ts": 1,
	"packages/eight/harness/held-git.ts": 1,
	"packages/eight/harness/tool-git.ts": 1,
	"packages/eight/tools.ts": 1,
	"packages/self-autonomy/index.ts": 1,
	// Reads the settings themselves, or the person's own name, from the home folder. Starts nothing.
	"packages/permissions/command-policy.ts": 1,
	"packages/permissions/owner-identity.ts": 1,
	"packages/self-autonomy/onboarding.ts": 2,
	// 8gent's own checkout, when it was installed from source: only where the program is.
	"packages/eight/source-update.ts": 2,
	"packages/eight/update-notice.ts": 1,
	// Carries the switches in its environment, in folders of its own.
	"packages/daemon/vessel-work.ts": 1,
	// Fetches an address the person typed.
	"packages/quarantine/index.ts": 1,
	// Not reached from the `8gent` a person starts in a folder.
	"packages/executor/autonomous.ts": 5,
	"packages/extensions/crafter.ts": 1,
	"packages/orchestration/worktree-pool.ts": 4,
	"packages/self-autonomy/selfimprove.ts": 1,
	"packages/tools/actuators/publish.ts": 3,
	"packages/toolshed/tools/github/github-tools.ts": 10,
	"packages/validation/checkpoint.ts": 1,
};

/**
 * Who else searches the PATH by hand. What such a search finds is started by its full path, so the
 * three searches above cannot see where it lies: it has to leave the project out itself.
 */
const OWN_LOOKUPS: Record<string, number> = {
	// The rule itself, and the launcher's own copy of it.
	"bin/find-bun.js": 1,
	"packages/core/outside-project.ts": 2,
	"packages/eight/welcome.ts": 1,
	"packages/voice/termux.ts": 1,
	// Searches a list that has already lost the project.
	"apps/tui/src/lib/herdr.ts": 1,
	"packages/deck/reference-breakdown.ts": 1,
	"packages/music/dj-fetch.ts": 1,
	"packages/music/dj.ts": 2,
	"packages/tools/layout-compare.ts": 1,
	"packages/tools/video-deck.ts": 1,
	"packages/voice/neural.ts": 1,
	// Searches both: the found program is started outside the project only, the other is for the message.
	"apps/tui/src/lib/external-agent-runner.ts": 1,
	"packages/providers/host-cli.ts": 2,
	// Looks, and starts nothing.
	"packages/decide/rules.ts": 1,
	"packages/eight/module-hint.ts": 1,
	"packages/eight/harness/tool-git.ts": 1, // The text of a hook, to compare with.
	"packages/permissions/pre-spawn-backstops.ts": 1,
	"packages/permissions/run-command-sandbox.ts": 1,
	"packages/permissions/runtime-protection.ts": 1,
	"packages/permissions/s1-deck-render.ts": 2,
	"packages/providers/index.ts": 1,
	// Finds what its caller names; the callers are read by the searches above.
	"bin/termux-exec.js": 1,
	"packages/node-compat/bun-shim.ts": 1,
	// A command line for the sandbox, or for the system's own shell.
	"packages/daemon/service.ts": 1,
	"packages/eight/agent.ts": 1,
	// Not reached from the `8gent` a person starts in a folder.
	"packages/eight/scripts/cua-setup.ts": 1,
	"packages/gamedev/harness.ts": 1,
};

const STARTS = "spawn|spawnSync|spawnShell|execFile|execFileSync|exec|execSync";

/**
 * A start under another name gets its own name back, so that the searches see it: `spawn as x`,
 * `{ spawn: x }`, `x = spawn`, `x = given ?? spawn`, `x = promisify(execFile)`, and the module itself
 * as `x`. `/update` on the screen was such a place (`spawn: spawnProc`), and stood on no list.
 */
function ownNames(src: string): string {
	let out = src
		.replace(/(?<![.\w])bun\.(?=spawn)/g, "Bun.")
		.replace(
			/(?:\(\s*await import|\brequire)\(["'](?:node:)?child_process["']\)\)?\s*\./g,
			"child_process.",
		);
	for (const [, a, b] of src.matchAll(
		/\bimport (?:\* as )?(\w+) from ["'](?:node:)?child_process["']|\b(\w+)\s*=\s*(?:await import|require)\(["'](?:node:)?child_process["']\)/g,
	))
		out = out.replace(new RegExp(String.raw`(?<![.\w])${a ?? b}\.(?=(?:${STARTS})\b)`, "g"), "cp.");
	out = out.replace(new RegExp(String.raw`\(\s*cp\.(${STARTS}) as \w+\s*\)\(`, "g"), "cp.$1(");
	const renamed = [
		String.raw`\b(${STARTS})\s*(?:\bas\b|:)\s*(\w+)\s*(?=[,}])`,
		String.raw`(?<![.\w])(?<to>\w+)\s*(?:\??:[^=;\n]+)?=\s*(?:[^;\n=]*(?:\?\?|\|\||[?:(])\s*)?(?:[)\w.?]+\.)?(?<from>${STARTS})\)?(?:\s+as[^;,\n]*)?\s*(?=[;,)\n])`,
	];
	for (const form of renamed)
		for (const m of src.matchAll(new RegExp(form, "g"))) {
			const from = m.groups?.from ?? m[1];
			const to = m.groups?.to ?? m[2];
			if (from !== to)
				out = out.replace(new RegExp(String.raw`(?<![.\w]|function )${to}\(`, "g"), `${from}(`);
		}
	return out;
}

/** The places `form` finds, by file: comments, tests and built files left out. */
function places(form: RegExp): Record<string, number> {
	const root = path.resolve(import.meta.dirname, "..", "..");
	const found: Record<string, number> = {};
	const all = ["packages", "apps/tui/src", "bin"].flatMap((d) =>
		[...new Bun.Glob("**/*.{ts,tsx,js}").scanSync({ cwd: path.join(root, d) })].map(
			(f) => `${d}/${f}`,
		),
	);
	for (const f of all) {
		const file = f.split(path.sep).join("/");
		if (/(^|\/)(node_modules|dist|__tests__|eval)\/|\.(test|fixture)\.|testkit/.test(file))
			continue;
		const src = fs.readFileSync(path.join(root, f), "utf8");
		const code = ownNames(src.replace(/^[ \t]*(?:\/\*[\s\S]*?\*\/|\/\/.*)/gm, ""));
		const n = code.match(form)?.length ?? 0;
		if (n) found[file] = n;
	}
	return found;
}

test("no other file starts a program by its bare name", () => {
	const bare =
		/\b(?:spawn|spawnSync|execFile|execFileSync|execFileAsync|nodeSpawn|spawnChild|spawnAsync)\(\s*\[?\s*["'`](?!\/)|\bcmd:\s*\[\s*["'`](?!\/)|(?<![.\w])(?:exec|execSync|execAsync)\(\s*["'`]/g;
	expect(places(bare)).toEqual(BARE_STARTS);
	expect('spawn("git", ["status"])'.match(bare)).not.toBeNull();
	expect('Bun.spawn(["which", x])'.match(bare)).not.toBeNull();
});

test("no other file starts a program whose name stands in a variable", () => {
	const START =
		"spawn|spawnSync|spawnShell|spawnAsync|spawnChild|nodeSpawn|execFile|execFileSync|execFileAsync|execFileP|exec|execSync|execAsync";
	const held = new RegExp(
		String.raw`(?<![.\w]|function |async )(?:(?:Bun|cp|childProcess|child_process)\.)?(?:${START})\((?!\s*\)|\w+\??:\s)\s*(?:\{\s*cmd:\s*)?(?:\[\s*)?(?!\s|\[|\{|["'\x60]|process\.execPath|(?:ownProgram|ownFile|systemProgram)\()`,
		"g",
	);
	expect(places(held)).toEqual(HELD_STARTS);
	for (const planted of [
		"spawnShell(command, { cwd })",
		"Bun.spawn([bin, ...args], {})",
		"spawn({ cmd: argv })",
		"execFileSync(\n\tcmd,",
		"cp.spawnSync(tool)",
	])
		expect(planted.match(held), planted).not.toBeNull();
	for (const fine of ["spawn(ownFile(cmd), args)", "Bun.spawn([ownProgram(x)])", "spawn()"])
		expect(fine.match(held), fine).toBeNull();
});

test("no other file starts a git that does not say the project's programs stay off", () => {
	const git =
		/\b(?:ownProgram|ownFile|systemProgram|findOutside|resolveExecutable|wrapRunCommandArgv|ask|output|run\w*|exec\w*|spawn\w*)\(\s*\[?\s*["'`]git(?:["'`]|\s)(?![^;]*?(?:GIT_READ_CONFIG|DAEMON_GIT_CONFIG))/g;
	expect(places(git)).toEqual(GIT_WITHOUT_SWITCHES);
	for (const planted of [
		'spawnSync(ownProgram("git", dir), ["status"]);',
		"execSync(`git diff ${a}`);",
		'await this.runCommand("git log -1");',
		'spawn("git", args);',
	])
		expect(planted.match(git), planted).not.toBeNull();
	expect('spawnSync(ownProgram("git"), [...GIT_READ_CONFIG, "log"]);'.match(git)).toBeNull();
});

test("a start under another name is read by its own", () => {
	for (const [planted, read] of [
		['import { spawn as x } from "node:child_process"; x(cmd, args)', "spawn(cmd, args)"],
		["const [{ spawn: x }] = await Promise.all([a]); x(cmd, args)", "spawn(cmd, args)"],
		["const x = given ?? spawn; x(cmd)", "spawn(cmd)"],
		["let x: Start = spawn; x(cmd)", "spawn(cmd)"],
		["const x = promisify(execFile); await x(cmd)", "await execFile(cmd)"],
		['import * as x from "child_process"; x.spawn(cmd)', "cp.spawn(cmd)"],
		['const x = require("node:child_process"); x.execSync(`git a`)', "cp.execSync(`git a`)"],
		['(await import("node:child_process")).spawn(cmd)', "child_process.spawn(cmd)"],
		['require("child_process").execSync(cmd)', "child_process.execSync(cmd)"],
	] as const)
		expect(ownNames(planted), planted).toContain(read);
	expect(ownNames("this.spawn(x); function x(a) {}")).toBe("this.spawn(x); function x(a) {}");
});

test("no other file searches the PATH by hand", () => {
	const lookup =
		/split\((?:path\.)?delimiter\)|command -v|Bun\.which\(|\/usr\/bin\/which|where\.exe"/g;
	expect(places(lookup)).toEqual(OWN_LOOKUPS);
	expect("(env.PATH ?? '').split(path.delimiter)".match(lookup)).not.toBeNull();
});

test("what the sandbox wraps is found outside the project first", () => {
	const wrapped = /wrapRunCommandArgv\((?:["'\x60]|bin,)/g;
	// The boundary check of a vessel hands on /bin/sh.
	expect(places(wrapped)).toEqual({ "packages/daemon/vessel-work.ts": 1 });
	expect('wrapRunCommandArgv("git", a)'.match(wrapped)).not.toBeNull();
});
