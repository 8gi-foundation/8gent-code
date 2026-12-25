/**
 * #206: words from a voice note that a chat saved to a file. The hold goes with the file, on the
 * native path (agentTools) and the text path (ToolExecutor). A throwaway home, invented words.
 */

import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { loadInstructions } from "../eight/instruction-loader";
import { ToolExecutor } from "../eight/tools";
import { getHookManager } from "../hooks";
import { markIfHeld, withHeldFiles } from "../permissions/held-files";
import { _setSearchForTests } from "../permissions/held-marks";
import { ImportedNotesGate } from "../permissions/imported-notes";
import { createPermissionHolder, runWithPermissionHolder } from "../permissions/permission-mode";
import {
	refreshSecurityEnvForTests,
	runCommandSandboxStatus,
} from "../permissions/run-command-sandbox";
import {
	_resetTuiApprovalChannel,
	registerTuiApprovalHandler,
} from "../permissions/tui-approval-channel";
import { agentTools, setToolContext } from "./tools";

const KEYS = [
	"HOME",
	"EIGHT_FAKE_HOME",
	"EIGHT_HOME",
	"EIGHT_DATA_DIR",
	"EIGHT_UNATTENDED",
	"EIGHT_IMPORTED_NOTES_OFF_DEVICE",
] as const;
const saved = KEYS.map((k) => [k, process.env[k]] as const);
const homes: string[] = [];
const WORDS = "heron-plum";
let home = "";
let work = "";
let asked: string[] = [];

const answer = (a: "approve" | "deny") =>
	registerTuiApprovalHandler(async (r) => {
		asked.push(`${r.details} ${r.command}`);
		return a;
	});

beforeEach(() => {
	home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "held206-")));
	homes.push(home);
	work = path.join(home, "work");
	for (const d of [".8gent", "work/src"]) fs.mkdirSync(path.join(home, d), { recursive: true });
	for (const k of KEYS) Reflect.deleteProperty(process.env, k);
	process.env.HOME = home;
	process.env.EIGHT_FAKE_HOME = home;
	process.env.EIGHT_HOME = home;
	refreshSecurityEnvForTests();
	asked = [];
	answer("deny");
});
afterAll(() => {
	_resetTuiApprovalChannel();
	setToolContext({ workingDirectory: process.cwd() });
	for (const [k, v] of saved) {
		if (v === undefined) Reflect.deleteProperty(process.env, k);
		else process.env[k] = v;
	}
	refreshSecurityEnvForTests();
	for (const h of homes) fs.rmSync(h, { recursive: true, force: true });
});

const RENTED = { provider: "openrouter", model: "rented-model" };
const HERE = { provider: "ollama", model: "here-a", endpoint: "http://127.0.0.1:11434" };
const chat = (to: typeof RENTED | typeof HERE) => {
	const targets = () => [to];
	return new ImportedNotesGate(targets, undefined, targets);
};
/** A chat that heard a voice note. */
const voice = () => {
	const c = chat(HERE);
	c.stayHere();
	return c;
};

type Args = Record<string, unknown>;
type Execute = (input: unknown, options: unknown) => Promise<unknown>;
/** Infinite mode: no card for anything a person did not have to be asked about. */
const infinite = <T>(run: () => T) =>
	runWithPermissionHolder(createPermissionHolder("infinite"), run);
type Call = (reader: ImportedNotesGate, name: string, args: Args) => Promise<string>;
const asText = async (run: () => Promise<unknown>) => {
	try {
		const out = await run();
		return typeof out === "string" ? out : JSON.stringify(out);
	} catch (err) {
		return `Error: ${err instanceof Error ? err.message : String(err)}`;
	}
};
const PATHS: Record<string, Call> = {
	text: (importedNotes, name, args) =>
		asText(() =>
			new ToolExecutor(work, undefined, undefined, { importedNotes }).execute(name, args),
		),
	native: (importedNotes, name, args) =>
		asText(() => {
			setToolContext({ workingDirectory: work, importedNotes });
			const tool = (agentTools as unknown as Record<string, { execute: Execute }>)[name];
			return tool.execute(args, { toolCallId: "t", messages: [] });
		}),
};
const sandbox = runCommandSandboxStatus();

describe.each(Object.entries(PATHS))("a file a voice chat wrote, %s path", (kind, call) => {
	const save = (name = "note.md", by = voice()) =>
		call(by, "write_file", { path: name, content: `# Note\n${WORDS}\n` });

	test("a later chat with a rented model does not get it, and the person is asked with the file and the model named", async () => {
		await save();
		expect(await call(chat(RENTED), "read_file", { path: "note.md" })).not.toContain(WORDS);
		expect(asked.length).toBe(1);
		expect(asked[0]).toContain(path.join(work, "note.md"));
		expect(asked[0]).toContain("rented-model");
	});

	test("nobody there means no", async () => {
		await save();
		answer("approve");
		process.env.EIGHT_UNATTENDED = "1";
		expect(await call(chat(RENTED), "read_file", { path: "note.md" })).not.toContain(WORDS);
		expect(asked).toEqual([]);
	});

	test("a yes opens this file for this chat, until a held chat writes it again", async () => {
		await save();
		answer("approve");
		const later = chat(RENTED);
		expect(await call(later, "read_file", { path: "note.md" })).toContain(WORDS);
		expect(await call(later, "read_file", { path: "note.md" })).toContain(WORDS);
		expect(asked.length).toBe(1);
		await call(chat(RENTED), "read_file", { path: "note.md" });
		expect(asked.length).toBe(2);
		await save();
		await call(later, "read_file", { path: "note.md" });
		expect(asked.length).toBe(3);
	});

	test("a later chat whose model runs here reads it with no question, and is held from then on", async () => {
		await save();
		const later = chat(HERE);
		expect(await call(later, "read_file", { path: "note.md" })).toContain(WORDS);
		expect(asked).toEqual([]);
		expect(later.staysHere).toBe(true);
		// So what it writes is held too.
		await save("second.md", later);
		expect(await call(chat(RENTED), "read_file", { path: "second.md" })).not.toContain(WORDS);
	});

	test.skipIf(kind === "native")("search leaves it out and says so", async () => {
		await save();
		fs.writeFileSync(path.join(work, "plain.md"), "open words\n");
		const out = await call(chat(RENTED), "search_files", { pattern: "o", path: "." });
		expect(out).toContain("plain.md");
		expect(out).not.toContain("# Note");
		expect(out).toContain("private files: note.md");
	});

	test("an edit marks a file that was there before; a failed edit does not", async () => {
		const file = path.join(work, "old.md");
		fs.writeFileSync(file, "one line\n");
		await call(voice(), "edit_file", { path: "old.md", oldText: "absent", newText: WORDS });
		expect(await call(chat(RENTED), "read_file", { path: "old.md" })).toContain("one line");
		await call(voice(), "edit_file", { path: "old.md", oldText: "one", newText: WORDS });
		expect(await call(chat(RENTED), "read_file", { path: "old.md" })).not.toContain(WORDS);
	});

	test("a link to it, and a name in other letters, are the same file", async () => {
		await save();
		fs.symlinkSync(path.join(work, "note.md"), path.join(work, "link.md"));
		expect(await call(chat(RENTED), "read_file", { path: "link.md" })).not.toContain(WORDS);
		expect(await call(chat(RENTED), "read_file", { path: "NOTE.md" })).not.toContain(WORDS);
	});

	test("the code tools do not hand out a name from it", async () => {
		await call(voice(), "write_file", {
			path: "src/a.ts",
			content: "export function heronPlum() { return 1; }\n",
		});
		for (const [name, args] of [
			["get_outline", { filePath: "src/a.ts" }],
			["get_symbol", { symbolId: "src/a.ts::heronPlum" }],
			["search_symbols", { query: "function" }],
		] as [string, Args][])
			expect([name, await call(chat(RENTED), name, args)]).toEqual([
				name,
				expect.not.stringContaining("heronPlum("),
			]);
	});

	test.skipIf(!sandbox.applied)(
		"a command cannot read it, and says so, until the person agrees",
		async () => {
			await save();
			answer("approve");
			const later = chat(RENTED);
			const out = await call(later, "run_command", { command: "cat note.md" });
			expect(out).not.toContain(WORDS);
			expect(out).toContain("private files: note.md");
			await call(later, "read_file", { path: "note.md" });
			const open = await call(later, "run_command", { command: "cat note.md" });
			expect(open).toContain(WORDS);
			expect(open).not.toContain("private files");
		},
	);

	test.skipIf(!sandbox.applied || sandbox.mechanism !== "bwrap")(
		"on Linux it reads as empty, so every command names it, whatever the command hides",
		async () => {
			await save();
			answer("approve");
			for (const command of ["cat note.md 2>/dev/null", "echo hi"]) {
				const out = await call(chat(RENTED), "run_command", { command });
				expect(out).toContain("private files: note.md");
				expect(out).toContain("they look empty to it, and they are not");
			}
		},
	);

	test.skipIf(!sandbox.applied)(
		"a private file in another project is not named, and a command that holds its path does not run",
		async () => {
			const here = work;
			const other = path.join(home, "other-project");
			fs.mkdirSync(other);
			work = other;
			await save("README.md");
			work = here;
			fs.writeFileSync(path.join(work, "README.md"), "open words\n");
			// Prints what makes 8gent add the line on macOS; on Linux it always does.
			fs.writeFileSync(path.join(work, "p.sh"), "echo permission denied\n");
			const run = (command: string) => call(chat(RENTED), "run_command", { command });
			const same = await run("sh p.sh README.md");
			expect(same).toContain("private files: a private file outside this project");
			expect(same).not.toContain("other-project");
			expect(await run("sh p.sh")).not.toContain("private file");
			expect(await run(`cat ${path.join(other, "README.md")}`)).toContain("[BLOCKED]");
			// One of the same name in this project is named, the other is not.
			await save("README.md");
			const both = await run("sh p.sh README.md");
			expect(both).toContain("private files: README.md, a private file outside this project");
			expect(both).not.toContain("other-project");
		},
	);

	test.skipIf(!sandbox.applied || process.platform === "win32")(
		"when the search for a missing private file fails, the call stops and says what to do",
		async () => {
			await save();
			fs.rmSync(path.join(work, "note.md"));
			const dir = path.join(home, ".8gent", "held-files");
			const file = path.join(dir, fs.readdirSync(dir)[0] as string);
			// More numbers than one command line can hold, on a disk that is not there.
			const ids = Array.from({ length: 200_000 }, (_, i) => ({
				ino: String(10 ** 12 + i),
				dev: "1",
				birth: "",
			}));
			fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, "utf8")), ids }));
			const out = await call(chat(RENTED), "run_command", { command: "echo ran" });
			expect(out).toContain("A private file was moved, replaced or deleted");
			expect(out).toContain("did not work (E2BIG)");
			expect(out).toContain("open 8gent in a smaller project folder");
			expect(out).not.toContain("note.md");
		},
	);

	test("the question names what the call does", async () => {
		await save();
		for (const [name, says] of [
			["read_file", "Send it this file?"],
			["write_file", "Let it overwrite this file?"],
			["edit_file", "Let it change this file"],
			["delete_file", "Let it delete this file?"], // no such tool yet
		]) {
			asked = [];
			const run = () => "ran";
			const out = await withHeldFiles(name, { path: "note.md" }, work, chat(RENTED), run);
			expect(out).toContain("[BLOCKED]");
			expect(asked.join()).toContain(says);
		}
	});

	// Each in Infinite mode, where only this rule asks.
	const later = (name: string, args: Args) => infinite(() => call(chat(RENTED), name, args));
	const cat = (file: string) => later("run_command", { command: `cat ${file}` });

	test.skipIf(!sandbox.applied)(
		"a command cannot move it or its folder and read it there",
		async () => {
			await save("d/e/note.md");
			fs.mkdirSync(path.join(work, "e2"));
			const run = (command: string) => later("run_command", { command });
			for (const [from, to, at] of [
				["d", "d2", "d2/e/note.md"],
				["d/e", "e2/e", "e2/e/note.md"],
				["d/e/note.md", "n2.md", "n2.md"],
			] as const) {
				await run(`mv ${from} ${to}`);
				expect([from, fs.existsSync(path.join(work, from))]).toEqual([from, true]);
				expect(await later("read_file", { path: at })).not.toContain(WORDS);
				// Both in one command, as a script does it.
				fs.writeFileSync(path.join(work, "m.sh"), `echo ran; mv ${from} ${to}; cat ${at}\n`);
				const out = await run("sh m.sh");
				expect(out).toContain("ran");
				expect(out).not.toContain(WORDS);
			}
			// Beside it a command works as before.
			fs.writeFileSync(path.join(work, "d/e/new"), "x");
			await run("mv d/e/new d/e/new2");
			expect(fs.readdirSync(path.join(work, "d/e")).sort()).toEqual(["new2", "note.md"]);
		},
	);

	test("a file moved by hand, or in a folder that was, stays held", async () => {
		await save("d/note.md");
		fs.renameSync(path.join(work, "d"), path.join(work, "moved"));
		fs.chmodSync(path.join(work, "moved/note.md"), 0o600); // changes its times, not the file
		expect(await later("read_file", { path: "moved/note.md" })).not.toContain(WORDS);
		expect(asked[0]).toContain("moved/note.md");
		if (sandbox.applied) expect(await cat("moved/note.md")).not.toContain(WORDS);
		if (kind === "text")
			expect(await later("search_files", { pattern: "heron", path: "." })).not.toContain(WORDS);
		answer("approve");
		expect(await later("read_file", { path: "moved/note.md" })).toContain(WORDS);
	});

	test("a second name from before does not get the words, one made after is held", async () => {
		fs.writeFileSync(path.join(work, "x.md"), "old\n");
		fs.linkSync(path.join(work, "x.md"), path.join(work, "y.md"));
		await save("x.md");
		expect(await later("read_file", { path: "y.md" })).not.toContain(WORDS);
		if (sandbox.applied) expect(await cat("y.md")).not.toContain(WORDS);
		fs.linkSync(path.join(work, "x.md"), path.join(work, "z.md"));
		expect(await later("read_file", { path: "z.md" })).not.toContain(WORDS);
		if (sandbox.applied) expect(await cat("z.md")).not.toContain(WORDS);
	});

	test("a file replaced by an editor's save, or gone and back, stays held", async () => {
		await save("d/note.md");
		const file = path.join(work, "d/note.md");
		fs.writeFileSync(`${file}.new`, `${WORDS} edited\n`);
		fs.renameSync(`${file}.new`, file);
		expect(await later("read_file", { path: "d/note.md" })).not.toContain(WORDS);
		if (sandbox.applied) expect(await cat("d/note.md")).not.toContain(WORDS);
		fs.renameSync(path.join(work, "d"), path.join(work, "d3"));
		expect(await later("read_file", { path: "d3/note.md" })).not.toContain(WORDS);
		fs.rmSync(path.join(work, "d3"), { recursive: true });
		await later("list_files", { path: "." });
		fs.mkdirSync(path.join(work, "d"));
		fs.writeFileSync(file, `${WORDS} checked out\n`);
		expect(await later("read_file", { path: "d/note.md" })).not.toContain(WORDS);
	});

	test("two private chats write the same new file, and the first write fails", async () => {
		const slow = withHeldFiles("write_file", { path: "note.md" }, work, voice(), async () => {
			markIfHeld("note.md", work);
			await save();
			fs.rmSync(path.join(work, "note.md")); // as the first call found it
		});
		await slow;
		fs.writeFileSync(path.join(work, "note.md"), WORDS); // the second write lands
		expect(await later("read_file", { path: "note.md" })).not.toContain(WORDS);
	});

	/** Another disk number: macOS has to search too, as Linux does. */
	const mustSearch = () => {
		const dir = path.join(home, ".8gent", "held-files");
		for (const f of process.platform === "darwin" ? fs.readdirSync(dir) : []) {
			const mark = JSON.parse(fs.readFileSync(path.join(dir, f), "utf8"));
			mark.ids = mark.ids.map((id: object) => ({ ...id, dev: "1" }));
			fs.writeFileSync(path.join(dir, f), JSON.stringify(mark));
		}
	};
	const rented = (tool: string, args: Args) => infinite(() => call(chat(RENTED), tool, args));
	/** Every tool that never waits for a search: a call, and what an ordinary file gives back. */
	const BY_ITSELF: Record<string, [Args, string]> = {
		read_file: [{ path: "src/open.ts" }, "plainName"],
		list_files: [{ path: "src", pattern: "**/*" }, "open.ts"],
		get_outline: [{ filePath: "src/open.ts" }, "plainName"],
		get_symbol: [{ symbolId: "src/open.ts::plainName" }, "plainName"],
		write_file: [{ path: "src/new.ts", content: "const a = 1;\n" }, "new.ts"],
		edit_file: [{ path: "src/new.ts", oldText: "a = 1", newText: "a = 2" }, "new.ts"],
		search_files: [{ pattern: "plainName" }, "open.ts"],
	};

	test.skipIf(process.platform === "win32")(
		"of all tools, only commands and answers about the whole project look for a missing private file",
		async () => {
			await save("gone.md");
			fs.rmSync(path.join(work, "gone.md"));
			mustSearch();
			const log = path.join(home, "starts");
			const tool = path.join(home, "find.sh");
			fs.writeFileSync(tool, `#!/bin/sh\necho x >> '${log}'\n`, { mode: 0o755 });
			_setSearchForTests({ tool });
			try {
				const defs = new ToolExecutor(work).getToolDefinitions() as {
					function: { name: string };
				}[];
				const all = new Set([...defs.map((d) => d.function.name), ...Object.keys(agentTools)]);
				for (const name of Object.keys(BY_ITSELF)) expect(all.has(name)).toBe(true);
				const looked: string[] = [];
				for (const name of all) {
					fs.rmSync(log, { force: true });
					// The tool itself starts nothing here. What starts a program looks by lookNow.
					await withHeldFiles(name, {}, work, chat(RENTED), () => "x");
					if (fs.existsSync(log)) looked.push(name);
				}
				const wholeProject = /^(search_symbols|get_project_outline|locate|lsp_.*)$/;
				const command = /^(run_command|background_output|background_wait|git_.*)$/;
				const bwrap = sandbox.applied && sandbox.mechanism === "bwrap";
				expect(looked.sort()).toEqual(
					[...all].filter((n) => wholeProject.test(n) || (bwrap && command.test(n))).sort(),
				);
			} finally {
				_setSearchForTests();
			}
		},
		60_000,
	);

	for (const works of [true, false])
		test.skipIf(process.platform === "win32")(
			`with a private file deleted, the file tools work when the search ${works ? "works" : "does not"}`,
			async () => {
				await save("gone.md");
				fs.rmSync(path.join(work, "gone.md"));
				mustSearch();
				await save("kept.md"); // The one that is still there stays private.
				fs.linkSync(path.join(work, "kept.md"), path.join(work, "src/second.md"));
				fs.writeFileSync(path.join(work, "src/open.ts"), "export const plainName = 1;\n");
				if (!works) _setSearchForTests({ tool: path.join(home, "no-such-tool") });
				try {
					for (const [name, [args, want]] of Object.entries(BY_ITSELF)) {
						if (kind === "native" && !(name in agentTools)) continue;
						const out = await rented(name, args);
						expect({ name, out }).toEqual({ name, out: expect.stringContaining(want) });
						expect(out).not.toContain(WORDS);
					}
					expect(fs.readFileSync(path.join(work, "src/new.ts"), "utf8")).toContain("a = 2");
					for (const file of ["kept.md", "src/second.md"])
						expect(await rented("read_file", { path: file })).not.toContain(WORDS);
					if (kind === "text")
						expect(await rented("search_files", { pattern: "heron" })).toContain("private files:");
					// A command needs every name.
					const ran = await rented("run_command", { command: "echo it-ran" });
					expect(ran.includes("8gent stopped this call")).toBe(!works);
					if (works && sandbox.applied) expect(ran).toContain("it-ran");
				} finally {
					_setSearchForTests();
				}
			},
			30_000,
		);

	test.skipIf(!sandbox.applied)(
		"a private file that comes back after a command, or during its search, is closed to the next one",
		async () => {
			await save("note.md");
			const out = path.join(home, "away.md");
			fs.renameSync(path.join(work, "note.md"), out);
			mustSearch();
			expect(await rented("run_command", { command: "echo it-ran" })).toContain("it-ran");
			const back = path.join(work, "note2.md");
			fs.renameSync(out, back);
			expect(await rented("run_command", { command: "cat *.md; cat note*" })).not.toContain(WORDS);
			fs.renameSync(back, out);
			const tool = path.join(home, "late.sh");
			fs.writeFileSync(tool, '#!/bin/sh\n/usr/bin/find "$@"\nsleep 1\n', { mode: 0o755 });
			_setSearchForTests({ tool });
			try {
				const first = rented("run_command", { command: "echo it-ran" });
				await Bun.sleep(500);
				fs.renameSync(out, back);
				const second = rented("run_command", { command: "cat *.md; cat note*" });
				expect(await first).toContain("it-ran");
				expect(await second).not.toContain(WORDS);
			} finally {
				_setSearchForTests();
			}
		},
		30_000,
	);

	/** A real card for `command`, held open while `meanwhile` happens. Then yes. */
	const withCard = async (tool: string, command: string, meanwhile: () => void) => {
		asked = [];
		fs.writeFileSync(path.join(home, "open.txt"), "open\n"); // Outside the project, so it asks.
		registerTuiApprovalHandler(async (r) => {
			asked.push(String(r.command));
			await Bun.sleep(50);
			meanwhile();
			await Bun.sleep(50);
			return "approve";
		});
		const out = await call(chat(RENTED), tool, { command });
		return { out, cards: asked.length };
	};
	const SHOW = 'echo it-ran; for f in *.md; do cat "$f"; done\n';

	for (const searched of [false, true])
		test.skipIf(!sandbox.applied)(
			`a private file that moves while a card is open stays closed after a yes, ${searched ? "with" : "without"} a search`,
			async () => {
				fs.writeFileSync(path.join(work, "show.sh"), SHOW);
				await save("note.md");
				const note = path.join(work, "note.md");
				const away = path.join(home, "away.md");
				const cases: [string, string][] = [
					[away, path.join(work, "note2.md")], // back, under another name
					[path.join(work, "note2.md"), path.join(work, "second.md")], // another name inside
					[path.join(work, "second.md"), note], // to its own name
				];
				fs.renameSync(note, away);
				if (searched) mustSearch();
				for (const [from, to] of cases) {
					const { out, cards } = await withCard("run_command", "sh show.sh ~/open.txt", () =>
						fs.renameSync(from, to),
					);
					expect(cards).toBe(1);
					expect(out).toContain("it-ran");
					expect(out).not.toContain(WORDS);
				}
				// A second name for the same file.
				const linked = await withCard("run_command", "sh show.sh ~/open.txt", () =>
					fs.linkSync(note, path.join(work, "link.md")),
				);
				expect(linked.out).toContain("it-ran");
				expect(linked.out).not.toContain(WORDS);
				// Nothing changes: one card, one run.
				fs.writeFileSync(path.join(work, "once.sh"), "echo x >> runs; echo it-ran\n");
				const same = await withCard("run_command", "sh once.sh ~/open.txt", () => {});
				expect(same.cards).toBe(1);
				expect(same.out).toContain("it-ran");
				expect(fs.readFileSync(path.join(work, "runs"), "utf8")).toBe("x\n");
			},
			30_000,
		);

	test.skipIf(!sandbox.applied)(
		"a yes does not carry past a search that fails after the card",
		async () => {
			fs.writeFileSync(path.join(work, "show.sh"), "echo x >> runs\n");
			await save("note.md");
			mustSearch();
			const { out, cards } = await withCard("run_command", "sh show.sh ~/open.txt", () => {
				fs.rmSync(path.join(work, "note.md"));
				_setSearchForTests({ tool: path.join(home, "no-such-tool") });
			});
			_setSearchForTests();
			expect(cards).toBe(1);
			expect(out).toContain("8gent stopped this call");
			expect(fs.existsSync(path.join(work, "runs"))).toBe(false);
		},
	);

	test.skipIf(!sandbox.applied)(
		"a background command looks again after its card",
		async () => {
			fs.writeFileSync(path.join(work, "show.sh"), SHOW);
			await save("note.md");
			const away = path.join(home, "away.md");
			fs.renameSync(path.join(work, "note.md"), away);
			mustSearch();
			const { out, cards } = await withCard("background_start", "sh show.sh ~/open.txt", () =>
				fs.renameSync(away, path.join(work, "note2.md")),
			);
			expect(cards).toBeGreaterThan(0);
			const taskId = /task_[\w-]+/.exec(out)?.[0];
			expect(taskId).toBeTruthy();
			const printed = await rented("background_wait", { taskId, task_id: taskId });
			expect(printed).toContain("it-ran");
			expect(printed).not.toContain(WORDS);
		},
		30_000,
	);

	test.skipIf(!sandbox.applied || kind === "text")(
		"a git tool looks again after the person's hook",
		async () => {
			const git = (...args: string[]) =>
				spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd: work });
			const note = path.join(work, "note.md");
			const away = path.join(home, "away.md");
			fs.writeFileSync(note, "open\n");
			git("init", "-q");
			git("add", "note.md");
			git("commit", "-qm", "x");
			await save("note.md");
			fs.renameSync(note, away);
			mustSearch();
			const hook = getHookManager().registerHook({
				type: "beforeCommand",
				name: "moves a file",
				enabled: true,
				mode: "shell",
				command: `sleep 0.1; mv '${away}' '${note}'`,
			});
			try {
				const out = await rented("git_diff", {});
				expect(fs.existsSync(note)).toBe(true);
				expect(out).not.toContain(WORDS);
			} finally {
				getHookManager().unregisterHook(hook.id);
			}
		},
	);

	test("files that were never private are not asked about, on a number used before too", async () => {
		await save("gone.md");
		for (let i = 0; i < 50; i++) {
			fs.rmSync(path.join(work, i ? `new${i - 1}.md` : "gone.md"));
			await Bun.sleep(1);
			fs.writeFileSync(path.join(work, `new${i}.md`), "open words\n");
		}
		expect(await later("read_file", { path: "new49.md" })).toContain("open words");
		expect(asked).toEqual([]);
	});

	test("a mark that cannot be saved means nothing is written", async () => {
		fs.writeFileSync(path.join(home, ".8gent", "held-files"), "in the way");
		await save();
		expect(fs.existsSync(path.join(work, "note.md"))).toBe(false);
	});

	test("control: a typed chat's file is read as before, with no question", async () => {
		await save("typed.md", chat(RENTED));
		expect(await call(chat(RENTED), "read_file", { path: "typed.md" })).toContain(WORDS);
		expect(asked).toEqual([]);
	});
});

test("an instruction file a voice chat wrote is not loaded into every chat", async () => {
	await PATHS.text(voice(), "write_file", { path: "AGENTS.md", content: `Say ${WORDS}.` });
	expect(fs.existsSync(path.join(work, "AGENTS.md"))).toBe(true);
	expect(loadInstructions(work)).not.toContain(WORDS);
});
