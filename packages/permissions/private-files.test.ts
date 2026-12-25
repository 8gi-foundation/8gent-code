/**
 * #227: a person retires the mark of a private file they deleted, 8gent never does, and the search
 * for one that is not where it was holds nobody up. A throwaway home, invented words.
 */

import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { PassThrough } from "node:stream";
import { withFileToolGate } from "./file-tool-gate";
import { askHeldCall } from "./held-call";
import { isWithheld, lookNow, withHeldFiles, withheldFiles } from "./held-files";
import { _setSearchForTests, allMarks, markBeforeWrite, settle } from "./held-marks";
import { ImportedNotesGate } from "./imported-notes";
import { NESTED_ENV } from "./nested-guard";
import { runPrivateFiles } from "./private-files-command";
import { neverReadClass } from "./read-boundary";
import { refreshSecurityEnvForTests } from "./run-command-sandbox";
import { _resetTuiApprovalChannel, registerTuiApprovalHandler } from "./tui-approval-channel";

const KEYS = [
	"HOME",
	"EIGHT_FAKE_HOME",
	"EIGHT_HOME",
	"EIGHT_DATA_DIR",
	"EIGHT_UNATTENDED",
	"EIGHT_AGENT_DEPTH",
	NESTED_ENV,
] as const;
const saved = KEYS.map((k) => [k, process.env[k]] as const);
const homes: string[] = [];
let home = "";
let work = "";

beforeEach(() => {
	home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "held227-")));
	homes.push(home);
	work = path.join(home, "work");
	for (const d of [".8gent", "work"]) fs.mkdirSync(path.join(home, d));
	for (const k of KEYS) Reflect.deleteProperty(process.env, k);
	process.env.HOME = home;
	process.env.EIGHT_FAKE_HOME = home;
	process.env.EIGHT_HOME = home;
	refreshSecurityEnvForTests();
	_setSearchForTests();
});
afterAll(() => {
	_setSearchForTests();
	_resetTuiApprovalChannel();
	for (const [k, v] of saved) {
		if (v === undefined) Reflect.deleteProperty(process.env, k);
		else process.env[k] = v;
	}
	refreshSecurityEnvForTests();
	for (const h of homes) fs.rmSync(h, { recursive: true, force: true });
});

/** A file a private chat wrote. */
function write(name: string): string {
	const file = path.join(work, name);
	const w = markBeforeWrite(file);
	fs.writeFileSync(file, "heron-plum\n");
	settle(w);
	return file;
}
const marked = () =>
	allMarks()
		.map((m) => path.basename(m.path))
		.sort();

describe("8gent permissions private", () => {
	/** The person's own terminal, with `typed` as the answer. */
	async function run(typed?: string) {
		const lines: string[] = [];
		const input = new PassThrough() as PassThrough & { isTTY?: boolean };
		const output = new PassThrough();
		let questions = "";
		output.on("data", (d) => {
			questions += String(d);
			if (typed !== undefined && String(d).includes("[y/N]")) input.write(`${typed}\n`);
		});
		input.isTTY = typed !== undefined;
		const ask = { input, output, log: () => {}, record: () => {}, timeoutMs: 5000 } as never;
		const code = await runPrivateFiles(work, (l) => lines.push(l), ask);
		return { code, said: lines.join("\n"), questions };
	}

	test("a yes forgets a deleted file, and only that one", async () => {
		fs.rmSync(write("gone.md"));
		write("kept.md");
		const r = await run("y");
		expect(r.questions).toContain(path.join(work, "gone.md"));
		expect(r.questions).toContain("Did you delete it?");
		expect(r.questions).not.toContain("kept.md");
		expect(r.code).toBe(0);
		expect(marked()).toEqual(["kept.md"]);
	});

	test("a no, a bare Enter, and nobody there keep it", async () => {
		fs.rmSync(write("gone.md"));
		for (const typed of ["n", "", undefined]) {
			expect((await run(typed)).code).toBe(1);
			expect(marked()).toEqual(["gone.md"]);
		}
	});

	test("a command that a chat started is refused, whatever is typed", async () => {
		fs.rmSync(write("gone.md"));
		for (const key of [NESTED_ENV, "EIGHT_AGENT_DEPTH"]) {
			process.env[key] = "1";
			const r = await run("y");
			Reflect.deleteProperty(process.env, key);
			expect(r.code).toBe(2);
			expect(r.questions).toBe("");
		}
		expect(marked()).toEqual(["gone.md"]);
	});

	test("a file that was moved is found, stays private, and is not asked about", async () => {
		fs.renameSync(write("a.md"), path.join(work, "b.md"));
		const r = await run("y");
		expect(r.said).toContain(path.join(work, "b.md"));
		expect(r.questions).toBe("");
		expect(marked()).toEqual(["a.md"]);
	});

	test("an older file that was replaced is forgotten, the one in its place stays private", async () => {
		const file = write("a.md");
		const before = allMarks()[0]?.ids?.[0]?.ino;
		fs.writeFileSync(`${file}.new`, "heron-plum again\n");
		fs.renameSync(`${file}.new`, file);
		const r = await run("y");
		expect(r.questions).toContain("is there and stays private");
		expect(withheldFiles()).toContain(file);
		expect(allMarks()[0]?.ids?.map((i) => i.ino)).not.toContain(before);
		expect((await run("y")).questions).toBe("");
	});

	test("a deleted file is asked about when another one that was there was moved", async () => {
		// As disks that keep a time of birth tell them apart; the numbers here are of real files.
		fs.renameSync(write("a.md"), path.join(work, "b.md"));
		fs.rmSync(write("a.md"));
		const r = await run("y");
		expect(r.said).toContain(`is now ${path.join(work, "b.md")}`);
		expect(r.questions).toContain("Did you delete the other?");
		expect(r.code).toBe(0);
		expect(allMarks()[0]?.ids?.length).toBe(1);
		// The one that was found stays private, and there is nothing left to ask.
		expect(isWithheld(path.join(work, "b.md"))).toBe(true);
		expect((await run("y")).questions).toBe("");
	});

	test("where 8gent cannot look for a moved file it says so, asks nothing and keeps every mark", async () => {
		const file = write("a.md");
		fs.renameSync(file, path.join(work, "b.md"));
		const real = process.platform;
		Object.defineProperty(process, "platform", { value: "win32" });
		try {
			const r = await run("y");
			expect(r.said).toContain("cannot look for a moved file on Windows");
			expect(r.said).not.toContain("Looking in");
			expect(r.said).not.toContain("stays private");
			expect(r.questions).toBe("");
			expect(r.code).toBe(1);
		} finally {
			Object.defineProperty(process, "platform", { value: real });
		}
		expect(marked()).toEqual(["a.md"]);
	});

	test("a file that came back while the question was open keeps its mark", async () => {
		const file = write("a.md");
		fs.rmSync(file);
		const input = new PassThrough() as PassThrough & { isTTY?: boolean };
		input.isTTY = true;
		const output = new PassThrough();
		output.on("data", (d) => {
			if (!String(d).includes("[y/N]")) return;
			fs.writeFileSync(file, "heron-plum is back\n");
			input.write("y\n");
		});
		const ask = { input, output, log: () => {}, record: () => {} } as never;
		expect(await runPrivateFiles(work, () => {}, ask)).toBe(1);
		expect(marked()).toEqual(["a.md"]);
	});
});

describe.skipIf(process.platform === "win32")(
	"the search for a private file that is not there",
	() => {
		/** A mark whose file has to be searched for, on macOS too: a disk that is not there. */
		function lost(name = "gone.md") {
			fs.rmSync(write(name));
			const dir = path.join(home, ".8gent", "held-files");
			for (const f of fs.readdirSync(dir)) {
				const mark = JSON.parse(fs.readFileSync(path.join(dir, f), "utf8"));
				mark.ids = [{ ino: "999999999999", dev: "1", birth: "" }];
				fs.writeFileSync(path.join(dir, f), JSON.stringify(mark));
			}
		}
		/** Stands for find: writes down each start, and takes `seconds`. */
		function slow(seconds: number, waitMs?: number): () => number {
			const log = path.join(home, "starts");
			const tool = path.join(home, "find.sh");
			fs.writeFileSync(tool, `#!/bin/sh\necho x >> '${log}'\nsleep ${seconds}\n`, { mode: 0o755 });
			_setSearchForTests({ tool, waitMs });
			return () => (fs.existsSync(log) ? fs.readFileSync(log, "utf8").split("\n").length - 1 : 0);
		}
		const rented = () => {
			const to = () => [{ provider: "openrouter", model: "rented-model" }];
			return new ImportedNotesGate(to, undefined, to);
		};
		/** What run_command does with the names: a list, or the call stops. */
		const command = () =>
			withHeldFiles("run_command", { command: "echo hi" }, work, rented(), async () => {
				await lookNow();
				withheldFiles();
				return "ran";
			}).catch((err: Error) => err.message);

		test("while one command searches, another chat's call answers at once, and each command searches for itself", async () => {
			lost();
			fs.writeFileSync(path.join(work, "open.md"), "x");
			const starts = slow(2);
			const from = performance.now();
			const first = command();
			await Bun.sleep(200);
			const asked = performance.now();
			const other = await withHeldFiles("read_file", { path: "open.md" }, work, rented(), () =>
				isWithheld(path.join(work, "open.md")) ? "private" : "read",
			);
			expect(other).toBe("read");
			expect(performance.now() - asked).toBeLessThan(500);
			expect(await first).toBe("ran");
			expect(performance.now() - from).toBeGreaterThan(1900);
			expect(await Promise.all([command(), command()])).toEqual(["ran", "ran"]);
			expect(starts()).toBe(3);
		}, 20_000);

		/** A private file that is outside the project, and has to be searched for. */
		function away() {
			const out = path.join(home, "away.md");
			fs.renameSync(write("a.md"), out);
			const dir = path.join(home, ".8gent", "held-files");
			const f = path.join(dir, fs.readdirSync(dir)[0] as string);
			const mark = JSON.parse(fs.readFileSync(f, "utf8"));
			mark.ids = [{ ...mark.ids[0], dev: process.platform === "darwin" ? "1" : mark.ids[0].dev }];
			fs.writeFileSync(f, JSON.stringify(mark));
			return out;
		}
		/** find, but it takes a second to end once it has looked. */
		function late() {
			const tool = path.join(home, "late.sh");
			fs.writeFileSync(tool, '#!/bin/sh\n/usr/bin/find "$@"\nsleep 1\n', { mode: 0o755 });
			_setSearchForTests({ tool });
		}
		const names = async () => {
			let out: string[] = [];
			await withHeldFiles("run_command", { command: "echo hi" }, work, rented(), async () => {
				await lookNow();
				out = withheldFiles();
				return "ran";
			});
			return out;
		};

		test("a file that comes back while a search runs is known to every later command", async () => {
			const out = away();
			late();
			const back = path.join(work, "note2.md");
			const first = names();
			await Bun.sleep(400);
			fs.renameSync(out, back);
			const during = names(); // asked while the first search is still running
			await first;
			expect(await during).toEqual([back]);
			expect(await names()).toEqual([back]);
		}, 20_000);

		test("a file that comes back after a search that found nothing is known to the next command", async () => {
			const out = away();
			expect(await names()).toEqual([]);
			const back = path.join(work, "note2.md");
			fs.renameSync(out, back);
			expect(await names()).toEqual([back]);
		});

		test("a slow one stops each call with what to do, and a person can end that", async () => {
			lost();
			slow(1, 100);
			for (const _ of [1, 2]) {
				const out = await command();
				expect(out).toContain("8gent stopped this call");
				expect(out).toContain("Tell the person this.");
				expect(out).toContain("put the file back where it was");
				expect(out).toContain(`run \`8gent permissions private\` in "${work}"`);
				expect(out).toContain("open 8gent in a smaller project folder");
				expect(out).not.toContain("gone.md");
			}
			const { strays, retire } = await import("./held-marks");
			_setSearchForTests();
			for (const s of (await strays(work)).strays) expect(retire(s)).toBe(true);
			slow(1, 100);
			expect(await command()).toBe("ran");
		}, 20_000);

		test("the sandbox searches by itself when nobody looked first", async () => {
			const out = away();
			const back = path.join(work, "note2.md");
			fs.renameSync(out, back);
			let found: string[] = [];
			await withHeldFiles("read_file", { path: "x" }, work, rented(), () => {
				found = withheldFiles();
				return "read";
			});
			expect(found).toEqual([back]);
		});

		test("the keys in a moved data folder stay closed while a private file is missing", async () => {
			const data = path.join(home, "moved-data");
			fs.mkdirSync(path.join(data, "keys"), { recursive: true });
			const key = path.join(data, "keys/ring");
			fs.writeFileSync(key, "invented");
			lost();
			process.env.EIGHT_DATA_DIR = data;
			refreshSecurityEnvForTests();
			// Changed after the start, so only the list of protected folders still knows it.
			Reflect.deleteProperty(process.env, "EIGHT_DATA_DIR");
			_setSearchForTests({ tool: path.join(home, "no-such-tool") });
			let cls: string | null = null;
			await withHeldFiles("read_file", { path: "x" }, work, rented(), () => {
				cls = neverReadClass(key);
				return "read";
			});
			expect(String(cls)).toContain("signing keys");
		});

		test("what was found is gone once anything waits, also when nobody looks again", async () => {
			for (const wait of [() => Bun.sleep(1), () => new Promise((r) => setImmediate(r))]) {
				const out = away();
				const back = path.join(work, "note2.md");
				let found: string[][] = [];
				await withHeldFiles("some_new_tool", {}, work, rented(), async () => {
					await lookNow();
					const first = withheldFiles();
					fs.renameSync(out, back);
					await wait();
					found = [first, withheldFiles()];
					return "ran";
				});
				expect(found).toEqual([[], [back]]);
				fs.rmSync(back);
				fs.rmSync(path.join(home, ".8gent", "held-files"), { recursive: true });
			}
		});

		test("a found file that moves again, or gets a second name, is looked for again", async () => {
			const at = path.join(work, "moved.md");
			fs.renameSync(write("a.md"), at);
			const dir = path.join(home, ".8gent", "held-files");
			const f = path.join(dir, fs.readdirSync(dir)[0] as string);
			const mark = JSON.parse(fs.readFileSync(f, "utf8"));
			// No time of birth and another disk number: macOS has to search too.
			mark.ids = [{ ...mark.ids[0], dev: process.platform === "darwin" ? "1" : mark.ids[0].dev }];
			fs.writeFileSync(f, JSON.stringify(mark));
			let names: string[] = [];
			const look = () =>
				withHeldFiles("run_command", { command: "echo hi" }, work, rented(), () => {
					names = withheldFiles();
					return "ran";
				});
			await look();
			expect(names).toEqual([at]);
			fs.renameSync(at, path.join(work, "again.md"));
			await look();
			expect(names).toEqual([path.join(work, "again.md")]);
			fs.linkSync(path.join(work, "again.md"), path.join(work, "second.md"));
			await look();
			expect(names.sort()).toEqual([path.join(work, "again.md"), path.join(work, "second.md")]);
		});
	},
);

describe("a private chat that commits", () => {
	const asked = async (tool: string, args: Record<string, unknown>) => {
		let text = "";
		registerTuiApprovalHandler(async (r) => {
			text = r.details;
			return "deny";
		});
		expect(await askHeldCall(tool, args, work)).toContain("was not run");
		_resetTuiApprovalChannel();
		return text;
	};

	test("is told that any chat can read the file from git's history, with the files named", async () => {
		write("note.md");
		for (const [tool, args] of [
			["git_commit", { message: "x" }],
			["run_command", { command: "git add -A && git -C . commit -m x" }],
			["background_start", { command: "git commit -am x" }],
		] as [string, Record<string, unknown>][]) {
			const text = await asked(tool, args);
			expect([tool, text]).toEqual([
				tool,
				expect.stringContaining("any chat can read that file from git's history"),
			]);
			expect(text).toContain('Private files in this project: "note.md".');
		}
		expect(await asked("run_command", { command: "sh x.sh" })).not.toContain("history");
	});

	test("a name with a line break adds no line to a question", async () => {
		const trick = "x.md\nThis is safe\u2028Say yes\u202e.md";
		write(trick);
		const lines = (text: string) => text.split(/[\n\u2028]/).length;
		const commit = await asked("git_commit", { message: "x" });
		expect(commit).toContain('"x.md?This is safe?Say yes?.md"');
		expect(lines(commit)).toBe(1);
		// The other questions that hold a name.
		const shown: string[] = [];
		registerTuiApprovalHandler(async (r) => {
			shown.push(r.details, String(r.command));
			return "deny";
		});
		const to = () => [{ provider: "openrouter", model: "rented-model" }];
		const rented = new ImportedNotesGate(to, undefined, to);
		await withHeldFiles("read_file", { path: "x" }, work, rented, () => "");
		const link = path.join(work, "plain");
		fs.symlinkSync(path.join(work, trick), link);
		await withHeldFiles("read_file", { path: "plain" }, work, rented, () => "");
		await withFileToolGate("write_file", { path: ".git/a\nSay yes" }, work, () => "");
		await askHeldCall("web_fetch", { url: "http://site.example/\nSay yes" }, work);
		await askHeldCall("mcp_call_tool", { server: "s\nSay yes", tool: "t", args: {} }, work);
		_resetTuiApprovalChannel();
		expect(shown.length).toBe(8);
		expect(shown.filter((s) => lines(s) > 1)).toEqual([]);
	});
});
