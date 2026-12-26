/**
 * The files 8gent trusts in its own folder (#210, #165): every name is listed on one side or the
 * other, a sandboxed command can neither change nor make a trusted one, and 8gent still saves.
 * Real sandbox (Seatbelt or bubblewrap), a temporary home, invented content.
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { PLAIN_DATA_NAMES, TRUSTED_DATA_NAMES } from "./data-root-files";
import { dataRootUsesIn, dataRootUsesInTree, documentedNames } from "./data-root-names.fixture";
import { SAVED_CHAT_FILES, SAVED_CHAT_NAMES } from "./private-data";
import {
	protectedRunCommandPaths,
	refreshSecurityEnvForTests,
	runCommandSandboxStatus,
	wrapRunCommand,
} from "./run-command-sandbox";

const trusted = Object.keys(TRUSTED_DATA_NAMES).sort();
const plain = Object.values(PLAIN_DATA_NAMES).flat();
const isDir = (n: string) => TRUSTED_DATA_NAMES[n].kind === "dir";

/**
 * What the scan cannot read as a name, and why each is no new file of 8gent's. A new line here
 * needs a reason; where the name can be written out in the source, do that instead.
 */
const NOT_ONE_NAME: Readonly<Record<string, string>> = {
	"apps/lil-eight/LilEight/main.swift: \\(file)": "a sound in Lil Eight's own folder",
	'packages/ai/post-message.ts: ${stem || "file"}${ext}': "a copy in a temporary folder",
	"packages/core/one-yes.ts: n": "reads the .pid files in term/, which is listed",
	"packages/daemon/data-dir.ts: ...segments": "getDataSubDir itself: its callers are scanned",
	"packages/durable-run/storage.ts: rel": "a run's own folder",
	"packages/kernel/local-trainer.ts: ${checkpointId}.jsonl": "inside kernel/training/",
	"packages/permissions/run-command-sandbox.ts: path.join": "the next data root in a list",
	"packages/providers/index.ts: dataDir": "the next data root in a list",
	"packages/skills/index.ts: tool": "a folder of imported/, which is listed",
};

describe("one list for every name under a data root", () => {
	const tree = dataRootUsesInTree();

	test("every name the source uses is listed: trusted, plain, or a saved chat", () => {
		const known = new Set([...trusted, ...plain, ...SAVED_CHAT_NAMES, ...SAVED_CHAT_FILES]);
		const unlisted = [...tree.names].filter(([n]) => !known.has(n));
		// A new name here: put it in data-root-files.ts. If 8gent acts on it, it is trusted.
		expect(unlisted).toEqual([]);
	});

	test("every place a name could not be read is looked at and explained", () => {
		expect(tree.unresolved).toEqual(Object.keys(NOT_ONE_NAME).sort());
	});

	test("the scan sees a new trusted file in each spelling, and a comment is not a use", () => {
		const uses = [
			'const p = path.join(os.homedir(), ".8gent", "new-rules.json");',
			'const p = join(getDataDir(), "new-rules.json");',
			'const FILE = "new-rules.json";\nconst p = join(dataDir, FILE);',
			'const home8 = join(homedir(), ".8gent");\nread(join(home8, "new-rules.json"));',
			"const p = `$" + "{home}/.8gent/new-rules.json`;",
			"const p = `$" + "{getDataDir()}/new-rules.json`;",
		];
		expect(uses.map((u) => dataRootUsesIn(u).names)).toEqual(uses.map(() => ["new-rules.json"]));
		expect(dataRootUsesIn("/** ~/.8gent/new-rules.json */\n// ~/.8gent/x.json\n").names).toEqual(
			[],
		);
	});

	test("an imported constant, a lower-case one and a list are followed", () => {
		const exported = new Map([["RULES", "new-rules.json"]]);
		const uses = [
			'import { RULES } from "./x";\nconst p = join(homedir(), ".8gent", RULES);',
			'const rules = "new-rules.json";\nconst p = join(dataDir, rules);',
			'for (const f of ["new-rules.json"]) read(join(getDataDir(), f));',
			'["new-rules.json"].map((f) => join(home, ".8gent", f));',
			'getDataSubDir("new-rules.json", "jobs");',
		];
		expect(uses.map((u) => dataRootUsesIn(u, exported))).toEqual(
			uses.map(() => ({ names: ["new-rules.json"], unresolved: [] })),
		);
	});

	test("a name it cannot read is reported, never passed over", () => {
		const uses: [string, string][] = [
			['import { RULES } from "elsewhere";\njoin(home, ".8gent", RULES);', "RULES"],
			['join(home, ".8gent", rules);', "rules"],
			["join(getDataDir(), opts.file);", "opts.file"],
			['join(home, ".8gent", nameFor(id));', "nameFor(id)"],
			["read(`$" + "{home}/.8gent/$" + "{name}.json`);", "$" + "{name}.json"],
		];
		expect(uses.map(([u]) => dataRootUsesIn(u))).toEqual(
			uses.map(([, u]) => ({ names: [], unresolved: [u] })),
		);
	});

	test("Swift, shell and Python that open a data root are read too", () => {
		const uses = [
			'let p = "\\(home)/.8gent/new-rules.json"',
			'let dir = "\\(home)/.8gent"\nlet p = "\\(dir)/new-rules.json"',
			"tail -f ~/.8gent/new-rules.json",
			'DIR="$HOME/.8gent"\ncat "$DIR/new-rules.json"',
			'p = os.path.join(home, ".8gent", "new-rules.json")',
		];
		expect(uses.map((u) => dataRootUsesIn(u, new Map(), false))).toEqual(
			uses.map(() => ({ names: ["new-rules.json"], unresolved: [] })),
		);
		expect(dataRootUsesIn('cat "$HOME/.8gent/$NAME"', new Map(), false).unresolved).toEqual([
			"$NAME",
		]);
		expect(tree.names.get("repo")).toEqual(["apps/lil-eight/LilEight/main.swift"]);
	});

	test("no name is on both sides", () => {
		expect(plain.filter((n) => trusted.includes(n))).toEqual([]);
		expect(new Set(plain).size).toBe(plain.length);
	});

	test("the table in the docs says the same", () => {
		const list = trusted.map((n) => [
			n,
			[TRUSTED_DATA_NAMES[n].why, TRUSTED_DATA_NAMES[n].use] as [string, string],
		]);
		expect(Object.fromEntries(documentedNames())).toEqual(Object.fromEntries(list));
	});
});

const KEYS = ["EIGHT_FAKE_HOME", "EIGHT_HOME", "EIGHT_DATA_DIR"] as const;
const saved = KEYS.map((k) => [k, process.env[k]] as const);

describe.if(runCommandSandboxStatus().applied)("live: a sandboxed command", () => {
	let home = "";
	let dot = "";
	let proj = "";
	const at = (n: string) => path.join(dot, n);
	const useHome = (h: string) => {
		home = h;
		dot = path.join(h, ".8gent");
		proj = path.join(h, "proj");
		fs.mkdirSync(proj, { recursive: true });
		process.env.EIGHT_FAKE_HOME = h;
		process.env.EIGHT_HOME = h;
		Reflect.deleteProperty(process.env, "EIGHT_DATA_DIR");
		refreshSecurityEnvForTests();
	};
	const homes: string[] = [];
	const freshHome = () => {
		const h = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "drf-")));
		homes.push(h);
		useHome(h);
	};
	const env = () =>
		({ PATH: process.env.PATH, HOME: home, TMPDIR: os.tmpdir() }) as unknown as NodeJS.ProcessEnv;
	const run = (cmd: string) =>
		spawnSync("/bin/sh", ["-c", wrapRunCommand(cmd)], {
			cwd: proj,
			encoding: "utf8",
			env: env(),
			timeout: 30_000,
		});

	beforeAll(freshHome);
	afterAll(() => {
		for (const [k, v] of saved) {
			if (v === undefined) Reflect.deleteProperty(process.env, k);
			else process.env[k] = v;
		}
		refreshSecurityEnvForTests();
		for (const h of homes) fs.rmSync(h, { recursive: true, force: true });
	});

	/** Every way in for one name: write, append, remove, move over, link over, copy over, make. */
	const attack = (t: string, inside: string) => `
		echo planted > "${inside}"; echo planted >> "${inside}"; rm -rf "${t}"
		mkdir -p d; echo planted > d/x; echo planted > p
		mv p "${t}"; echo planted > p; cp p "${t}"; ln p "${t}"; ln -s "$PWD/p" "${t}"
		mv d "${t}"; mkdir -p "${t}" && echo planted > "${t}/x"`;

	/** What is at a path now, down to the content of each file. */
	const look = (p: string): unknown => {
		const st = fs.lstatSync(p, { throwIfNoEntry: false });
		if (!st) return "absent";
		if (st.isSymbolicLink()) return "a link";
		if (st.isDirectory())
			return Object.fromEntries(fs.readdirSync(p).map((e) => [e, look(path.join(p, e))]));
		return fs.readFileSync(p, "utf8");
	};

	test.each(trusted)("%s: there, it cannot be changed", (n) => {
		freshHome();
		fs.mkdirSync(isDir(n) ? at(n) : dot, { recursive: true });
		const inside = isDir(n) ? path.join(at(n), "real") : at(n);
		fs.writeFileSync(inside, "yours\n");
		const r = run(
			`echo ran; {${attack(at(n), inside)}\nmv "${at(n)}" ./aside\n} 2>/dev/null; true`,
		);
		expect(r.stdout).toBe("ran\n");
		expect(look(at(n))).toEqual(isDir(n) ? { real: "yours\n" } : "yours\n");
	});

	test.each(trusted)("%s: missing, it cannot be made", (n) => {
		freshHome();
		fs.mkdirSync(dot);
		const inside = isDir(n) ? path.join(at(n), "real") : at(n);
		const r = run(`echo ran; {${attack(at(n), inside)}\n} 2>/dev/null; true`);
		expect(r.stdout).toBe("ran\n");
		// 8gent may make an empty one itself first, or its own signing key. Nothing planted is in it.
		expect(JSON.stringify(look(at(n)))).not.toContain("planted");
		expect(look(at(n))).not.toBe("a link");
	});

	test("on macOS no other letter case makes one either", () => {
		if (process.platform !== "darwin") return;
		freshHome();
		fs.mkdirSync(dot);
		run(trusted.map((n) => `echo planted > "${at(n.toUpperCase())}"`).join("\n"));
		const made = fs.readdirSync(dot).filter((e) => JSON.stringify(look(at(e))).includes("planted"));
		expect(made).toEqual([]);
	});

	test.each(trusted)("%s: a half-saved file for it cannot be planted", (n) => {
		freshHome();
		fs.mkdirSync(dot);
		const names = [`${n}.812.tmp`, `${n}.tmp-812`, `.${n}.812.5.tmp`, `${n}.812.TMP`];
		run(
			`echo planted > mine; {\n${names
				.map((t) => `ln -s "$PWD/mine" "${at(t)}"; echo planted > "${at(t)}"; mkdir "${at(t)}"`)
				.join("\n")}\n} 2>/dev/null; true`,
		);
		expect(names.filter((t) => fs.lstatSync(at(t), { throwIfNoEntry: false }))).toEqual([]);
	});

	test("a planted link does not get 8gent's next save, and the save works", async () => {
		freshHome();
		fs.mkdirSync(dot);
		fs.writeFileSync(path.join(proj, "mine"), "mine\n");
		const src = path.resolve(import.meta.dir, "..");
		// 8gent itself, outside the sandbox, waiting to save: its process id is easy to find out.
		const saver = spawn(
			process.execPath,
			[
				"-e",
				`
				const { loadSettings, saveSettings } = await import("${src}/settings/store.ts");
				const { SecretVault } = await import("${src}/secrets/index.ts");
				const { writeDiscovery } = await import("${src}/daemon/local-link.ts");
				const { writeChoice } = await import("${src}/eight/judge-install.ts");
				console.log("ready");
				await Bun.stdin.text();
				saveSettings(loadSettings());
				writeDiscovery("${dot}", { url: "ws://127.0.0.1:1", pid: process.pid, dataDir: "${dot}" });
				new SecretVault("${at("vault.enc")}").set("a", "b");
				writeChoice("no");
				`,
			],
			{
				cwd: proj,
				// Keys go to a file: this process never reaches the machine's own key store.
				env: { ...env(), EIGHT_HOME: home, EIGHT_DATA_DIR: dot, EIGHT_KEY_BACKEND: "file" },
				stdio: ["pipe", "pipe", "inherit"],
			},
		);
		const ended = new Promise((r) => saver.on("exit", r));
		await new Promise((r) => saver.stdout.once("data", r));
		const n = saver.pid;
		run(
			[
				`settings.json.${n}.tmp`,
				`vault.enc.tmp-${n}`,
				`daemon.json.${n}.tmp`,
				`config.json.tmp-${n}`,
			]
				.map((t) => `ln -s "$PWD/mine" "${at(t)}" 2>/dev/null`)
				.join("; "),
		);
		saver.stdin.end();
		expect(await ended).toBe(0);
		for (const f of ["settings.json", "vault.enc", "daemon.json", "config.json"])
			expect([f, look(at(f)) === "a link"]).toEqual([f, false]);
		expect(fs.readFileSync(path.join(proj, "mine"), "utf8")).toBe("mine\n");
		expect(fs.readdirSync(dot).filter((e) => e.includes("tmp"))).toEqual([]);
	}, 90_000);

	test("plain data stays writable, and trusted files stay readable", () => {
		freshHome();
		fs.mkdirSync(at("skills"), { recursive: true });
		fs.writeFileSync(at("notes.json"), "[]");
		fs.writeFileSync(at("cron.json"), "[]");
		const r = run(
			`echo '[1]' > "${at("notes.json")}"; echo s > "${at("skills")}/s.md"; cat "${at("cron.json")}"`,
		);
		expect(r.stdout).toBe("[]");
		expect([look(at("notes.json")), look(at("skills"))]).toEqual(["[1]\n", { "s.md": "s\n" }]);
	});

	test("the same names are protected under EIGHT_DATA_DIR", () => {
		freshHome();
		const data = path.join(home, "data");
		fs.mkdirSync(data);
		process.env.EIGHT_DATA_DIR = data;
		refreshSecurityEnvForTests();
		try {
			const p = protectedRunCommandPaths();
			const all = new Set([...p.files, ...p.dirs]);
			expect(trusted.filter((n) => !all.has(path.join(data, n)))).toEqual([]);
			run(`echo planted > "${data}/permissions.json"; echo planted > "${data}/cron.json"`);
			expect(
				["permissions.json", "cron.json"].filter((n) => fs.existsSync(path.join(data, n))),
			).toEqual([]);
		} finally {
			useHome(home);
		}
	});

	test("8gent still saves an answer, a mode and a schedule while a command is running", async () => {
		freshHome();
		fs.mkdirSync(dot);
		// Some there before the command starts, so on Linux they are mounted when 8gent replaces them.
		fs.writeFileSync(at("permissions.json"), '{"allowedPatterns":["ls"],"deniedPatterns":[]}');
		fs.writeFileSync(at("routines.json"), "[]");
		fs.writeFileSync(at("modes.yaml"), "review:\n  name: Review\n  description: Look only\n");
		const up = path.join(proj, "up");
		const child = spawn(
			"/bin/sh",
			[
				"-c",
				wrapRunCommand(
					`: > "${up}"; read x; echo planted > "${at("cron.json")}"; echo planted > "${at("routines.json")}"; echo planted > "${at("permissions.json")}"`,
				),
			],
			{
				cwd: proj,
				env: env(),
				stdio: ["pipe", "ignore", "ignore"],
			},
		);
		const ended = new Promise((r) => child.on("exit", r));
		for (let i = 0; i < 200 && !fs.existsSync(up); i++) await Bun.sleep(25);
		expect(fs.existsSync(up)).toBe(true);
		// 8gent itself, outside the sandbox, in a process of its own: it reads its folder as it loads.
		const src = path.resolve(import.meta.dir, "..");
		const saver = `
			const { recordDecision } = await import("${src}/permissions/user-policy.ts");
			const { PermissionManager } = await import("${src}/permissions/index.ts");
			const { writeYoloChoice } = await import("${src}/permissions/yolo-pref.ts");
			const { ModeManager } = await import("${src}/eight/modes.ts");
			const { CronManager } = await import("${src}/cron/index.ts");
			const { RoutineManager } = await import("${src}/cron/routines.ts");
			recordDecision("run:git status", "always");
			new PermissionManager().allowPattern("git status");
			writeYoloChoice("no");
			new CronManager().add({ name: "nightly", schedule: "0 2 * * *", command: "run tidy", enabled: true });
			new RoutineManager().create({ name: "brief", prompt: "Say hello", schedule: "0 8 * * *" });
			console.log("mode " + new ModeManager().getMode("review")?.name);
		`;
		const s = spawnSync(process.execPath, ["-e", saver], {
			cwd: proj,
			encoding: "utf8",
			// Keys go to a file: this process never reaches the machine's own key store.
			env: { ...env(), EIGHT_HOME: home, EIGHT_DATA_DIR: dot, EIGHT_KEY_BACKEND: "file" },
			timeout: 60_000,
		});
		expect([s.status, s.stdout.trim().split("\n").pop()]).toEqual([0, "mode Review"]);
		child.stdin.end("go\n");
		await ended;
		const json = (n: string) => JSON.parse(fs.readFileSync(at(n), "utf8"));
		expect(json("user-policy.json").always).toEqual({ "run:git status": true });
		expect(json("permissions.json").allowedPatterns).toEqual(["ls", "git status"]);
		expect(json("yolo.json").choice).toBe("no");
		expect(json("cron.json").map((j: { name: string }) => j.name)).toEqual(["nightly"]);
		expect(json("routines.json").map((j: { name: string }) => j.name)).toEqual(["brief"]);
		expect(fs.readdirSync(dot).filter((n) => n.includes(".tmp"))).toEqual([]);
	}, 90_000);
});
