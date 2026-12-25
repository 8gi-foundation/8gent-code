/**
 * #153: saved chats are on the one private list every layer uses, wherever a setting moved them.
 * Temp folders only. macOS runs the rule for real; the Linux rules are checked as plans, because
 * a plan is all this can prove on a machine without Landlock or bwrap.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { rmRetry } from "../../tests/rm-retry";
import { inPrivateDataSet } from "./landlock";
import { SAVED_CHAT_FILES, SAVED_CHAT_NAMES, savedChatDirs } from "./private-data";
import { ReadScope, addReadAllowDir, runInReadScope } from "./read-allow";
import { neverReadClass, outsideReads, savedChatCheck } from "./read-boundary";
import {
	buildBwrapArgs,
	buildRunCommandProfile,
	canApplySeatbelt,
	linuxReadPlan,
	ownPrivateFilters,
	protectedRunCommandPaths,
	refreshSecurityEnvForTests,
	wrapRunCommand,
} from "./run-command-sandbox";

const KEYS = [
	"HOME",
	"EIGHT_FAKE_HOME",
	"EIGHT_HOME",
	"EIGHT_DATA_DIR",
	"EIGHT_TIMETRAVEL_DIR",
	"EIGHT_INBOX_DIR",
	"EIGHT_JOBS_DIR",
	"EIGHT_OS_READ_BOUNDARY",
] as const;
const saved: Record<string, string | undefined> = {};
let base: string;
let home: string;
let ws: string;

/** A file with invented chat text in it. */
function chat(...rel: string[]): string {
	const f = path.join(base, ...rel);
	fs.mkdirSync(path.dirname(f), { recursive: true });
	fs.writeFileSync(f, "heron-plum-153\n");
	return f;
}

beforeEach(() => {
	for (const k of KEYS) {
		saved[k] = process.env[k];
		Reflect.deleteProperty(process.env, k);
	}
	base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "chats153-")));
	home = path.join(base, "home");
	ws = path.join(base, "ws");
	fs.mkdirSync(path.join(home, ".8gent"), { recursive: true });
	fs.mkdirSync(ws);
	process.env.HOME = home;
	process.env.EIGHT_FAKE_HOME = home;
	process.env.EIGHT_HOME = home;
	refreshSecurityEnvForTests();
});

afterEach(() => {
	for (const k of KEYS) {
		if (saved[k] === undefined) Reflect.deleteProperty(process.env, k);
		else process.env[k] = saved[k];
	}
	refreshSecurityEnvForTests();
	rmRetry(base);
});

/** Each saved-chat file under the usual data folder, holding invented text (#159). */
function chatFiles(): string[] {
	return SAVED_CHAT_FILES.map((n) => chat("home", ".8gent", n));
}

/** Move the stores: the whole data folder, and time travel, inbox and jobs on their own. */
function moveStores(): string[] {
	process.env.EIGHT_DATA_DIR = path.join(base, "data");
	process.env.EIGHT_TIMETRAVEL_DIR = path.join(ws, "tt");
	process.env.EIGHT_INBOX_DIR = path.join(base, "notes");
	process.env.EIGHT_JOBS_DIR = path.join(base, "loops");
	refreshSecurityEnvForTests();
	return [
		...SAVED_CHAT_NAMES.map((n) => chat("data", n, "a.json")),
		chat("ws", "tt", "blobs", "a.json"),
		chat("notes", "a.jsonl"),
		chat("loops", "a.json"),
		// The usual place stays covered: older chats are still in it.
		chat("home", ".8gent", "timetravel", "a.json"),
	];
}

describe("the one list", () => {
	test("holds every folder the card names", () => {
		for (const n of ["timetravel", "checkpoints", "inbox", "jobs", "sessions"])
			expect(SAVED_CHAT_NAMES as readonly string[]).toContain(n);
	});

	test("each name is private in the macOS filters, the Landlock set and the text check", () => {
		const root = path.join(home, ".8gent");
		const res = ownPrivateFilters(root).map(
			(f) => new RegExp((/^\(regex #"(.*)"\)$/.exec(f) as RegExpExecArray)[1] as string),
		);
		for (const n of SAVED_CHAT_NAMES) {
			const f = path.join(root, n, "a.json");
			expect({ n, macos: res.some((r) => r.test(f)) }).toEqual({ n, macos: true });
			expect({ n, linux: inPrivateDataSet(f, [root]) }).toEqual({ n, linux: true });
			expect({ n, text: neverReadClass(f) }).toEqual({ n, text: expect.any(String) });
		}
		// A name that only starts the same is not one of them.
		expect(inPrivateDataSet(path.join(root, "jobsite", "a"), [root])).toBe(false);
	});

	test("#159: runs.jsonl is a saved-chat file, and no file is on the folder list (bwrap would make it a folder)", () => {
		expect(SAVED_CHAT_FILES as readonly string[]).toContain("runs.jsonl");
		expect(SAVED_CHAT_NAMES as readonly string[]).toContain("runs");
		const p = protectedRunCommandPaths();
		for (const n of SAVED_CHAT_FILES) {
			const f = path.join(home, ".8gent", n);
			expect({ n, folder: (SAVED_CHAT_NAMES as readonly string[]).includes(n) }).toEqual({
				n,
				folder: false,
			});
			expect({
				n,
				file: p.savedChatFiles?.includes(f),
				notDir: !p.savedChats?.includes(f),
			}).toEqual({
				n,
				file: true,
				notDir: true,
			});
		}
	});

	test("#159: rotated run logs and the goal ledgers are private in the macOS filters, the Landlock set and the text check", () => {
		const root = path.join(home, ".8gent");
		const res = ownPrivateFilters(root).map(
			(f) => new RegExp((/^\(regex #"(.*)"\)$/.exec(f) as RegExpExecArray)[1] as string),
		);
		for (const f of [
			path.join(root, "runs.jsonl"),
			path.join(root, "runs.jsonl.1"),
			path.join(root, "runs", "r1", "ledger.jsonl"),
		]) {
			expect({ f, macos: res.some((r) => r.test(f)) }).toEqual({ f, macos: true });
			expect({ f, linux: inPrivateDataSet(f, [root]) }).toEqual({ f, linux: true });
			expect({ f, text: neverReadClass(f) }).toEqual({ f, text: expect.any(String) });
		}
	});

	test("a setting adds a folder and never takes the usual one away", () => {
		const dirs = savedChatDirs(["/d"], { EIGHT_TIMETRAVEL_DIR: " /tt ", EIGHT_INBOX_DIR: "" });
		expect(dirs).toEqual([...SAVED_CHAT_NAMES.map((n) => path.join("/d", n)), "/tt"]);
	});
});

describe("text checks on a command", () => {
	test("a moved store is refused, in the workspace, in a temp folder or under EIGHT_DATA_DIR", () => {
		for (const f of moveStores()) {
			expect({ f, named: outsideReads(`cat ${f}`, { root: ws }) }).toEqual({ f, named: [f] });
			expect({ f, never: neverReadClass(f) }).toEqual({ f, never: expect.any(String) });
		}
	});
});

describe("#159: the saved-chat files", () => {
	test("a command naming one is refused, from the workspace and with home as the root", () => {
		for (const f of chatFiles()) {
			expect({ f, named: outsideReads(`cat ${f}`, { root: ws }) }).toEqual({ f, named: [f] });
			expect({ f, home: outsideReads(`cat ${f}`, { root: home }) }).toEqual({ f, home: [f] });
			expect({ f, never: neverReadClass(f) }).toEqual({ f, never: expect.any(String) });
		}
	});

	test("the file tools refuse one by path and through a link", () => {
		const link = path.join(ws, "link");
		for (const f of chatFiles()) {
			expect({ f, refused: savedChatCheck()(f) }).toEqual({ f, refused: true });
			fs.symlinkSync(f, link);
			expect({ f, link: savedChatCheck()(link) }).toEqual({ f, link: true });
			fs.unlinkSync(link);
		}
	});
});

describe("the file tools", () => {
	test("a saved chat is refused by path and through a link; a project file is not", () => {
		const link = path.join(ws, "link");
		for (const f of moveStores()) {
			expect({ f, refused: savedChatCheck()(f) }).toEqual({ f, refused: true });
			fs.symlinkSync(path.dirname(f), link);
			expect(savedChatCheck()(path.join(link, path.basename(f)))).toBe(true);
			fs.unlinkSync(link);
		}
		expect(savedChatCheck()(path.join(ws, "main.ts"))).toBe(false);
	});

	test("naming the folder opens inbox and jobs notes, never a chat", () => {
		for (const n of SAVED_CHAT_NAMES) {
			const f = chat("home", ".8gent", n, "a.json");
			expect({ n, unnamed: savedChatCheck()(f) }).toEqual({ n, unnamed: true });
			const refused = runInReadScope(new ReadScope(), () => {
				addReadAllowDir(path.dirname(f), ws, home);
				return savedChatCheck()(f);
			});
			expect({ n, refused }).toEqual({ n, refused: n !== "inbox" && n !== "jobs" });
		}
	});
});

describe("Linux, as plans", () => {
	test("bwrap puts an empty folder over each saved-chat folder", () => {
		moveStores();
		const args = buildBwrapArgs(protectedRunCommandPaths());
		const empty = args.flatMap((a, i) => (args[i - 1] === "--tmpfs" ? [a] : []));
		for (const d of protectedRunCommandPaths().savedChats as string[])
			expect({ d, empty: empty.includes(d) }).toEqual({ d, empty: true });
	});

	test("#159: bwrap makes each missing saved-chat file a file (0600) and puts /dev/null over it, after every other bind", () => {
		const p = protectedRunCommandPaths();
		const files = SAVED_CHAT_FILES.map((n) => path.join(home, ".8gent", n));
		// One already there keeps its lines: the next appendRun adds to them.
		fs.writeFileSync(files[0] as string, "older line\n");
		for (const f of files.slice(1)) expect(fs.existsSync(f)).toBe(false);
		const args = buildBwrapArgs(p);
		const last = (pred: (i: number) => boolean) => args.findLastIndex((_, i) => pred(i));
		for (const f of files) {
			const st = fs.statSync(f);
			expect({ f, file: st.isFile(), mode: st.mode & 0o777 }).toEqual({
				f,
				file: true,
				mode: f === files[0] ? st.mode & 0o777 : 0o600,
			});
			const empty = last(
				(i) => args[i] === "--ro-bind" && args[i + 1] === "/dev/null" && args[i + 2] === f,
			);
			const other = last(
				(i) => args[i] === "--tmpfs" || (args[i] === "--ro-bind" && args[i + 1] !== "/dev/null"),
			);
			expect({ f, covered: empty > other }).toEqual({ f, covered: true });
			// A tmpfs mounts only on a folder: on a file it fails the command.
			expect({ f, tmpfs: args.some((a, i) => a === f && args[i - 1] === "--tmpfs") }).toEqual({
				f,
				tmpfs: false,
			});
		}
		expect(fs.readFileSync(files[0] as string, "utf8")).toBe("older line\n");
		fs.appendFileSync(files[0] as string, "next line\n");
		expect(fs.readFileSync(files[0] as string, "utf8")).toBe("older line\nnext line\n");
	});

	test("#159: the Landlock plan grants no saved-chat file", () => {
		const files = chatFiles();
		const { read } = linuxReadPlan(
			{ root: home, reads: [], homes: [home], dataRoots: [path.join(home, ".8gent")] },
			"",
		);
		for (const f of files) {
			const granted = read.some((g) => f === g || f.startsWith(`${g}/`));
			expect({ f, granted }).toEqual({ f, granted: false });
		}
	});

	test("the Landlock plan grants no saved chat, even when it was moved into the workspace", () => {
		const files = moveStores();
		const { read } = linuxReadPlan(
			{ root: ws, reads: [], homes: [home], dataRoots: [path.join(home, ".8gent")] },
			"",
		);
		fs.writeFileSync(path.join(ws, "main.ts"), "x");
		for (const f of files) {
			const granted = read.some((g) => f === g || f.startsWith(`${g}/`));
			expect({ f, granted }).toEqual({ f, granted: false });
		}
	});
});

describe("macOS, as a profile", () => {
	test("the read deny is there with the read boundary setting off", () => {
		const line = buildRunCommandProfile()
			.split("\n")
			.find((l) => l.startsWith("(deny file-read-data "));
		expect(line).toContain(`(subpath "${path.join(home, ".8gent", "timetravel")}")`);
		for (const n of SAVED_CHAT_FILES)
			expect(line).toContain(`(literal "${path.join(home, ".8gent", n)}")`);
	});
});

describe.if(canApplySeatbelt())("macOS, for real, with the read boundary setting off", () => {
	const sh = (command: string) => {
		const r = spawnSync("/bin/sh", ["-c", wrapRunCommand(command)], { cwd: ws, encoding: "utf8" });
		return `${r.stdout}${r.stderr}`;
	};
	test("no reading, moving out, linking out or copying out", () => {
		fs.writeFileSync(path.join(ws, "main.ts"), "project text 153\n");
		expect(sh("cat main.ts")).toContain("project text 153");
		for (const f of moveStores()) {
			const d = path.dirname(f);
			for (const command of [
				`cat '${f}'`,
				`mv '${f}' out; cat out`,
				`mv '${d}' outdir; cat outdir/*`,
				`ln '${f}' out; cat out`,
				`ln -s '${f}' out; cat out`,
				`cp -R '${d}' outdir; cat outdir/*`,
			]) {
				expect({ command, leaked: sh(command).includes("heron-plum-153") }).toEqual({
					command,
					leaked: false,
				});
				for (const o of ["out", "outdir"])
					fs.rmSync(path.join(ws, o), { recursive: true, force: true });
				expect(fs.readFileSync(f, "utf8")).toContain("heron-plum-153");
			}
		}
	}, 60_000);

	test("#159: no reading, moving out, linking out or copying out a saved-chat file", () => {
		for (const f of chatFiles()) {
			for (const command of [
				`cat '${f}'`,
				`cat ~/.8gent/${path.basename(f)}`,
				`mv '${f}' out; cat out`,
				`ln '${f}' out; cat out`,
				`ln -s '${f}' out; cat out`,
				`cp '${f}' out; cat out`,
			]) {
				expect({ command, leaked: sh(command).includes("heron-plum-153") }).toEqual({
					command,
					leaked: false,
				});
				fs.rmSync(path.join(ws, "out"), { force: true });
				expect(fs.readFileSync(f, "utf8")).toContain("heron-plum-153");
			}
		}
	}, 60_000);
});
