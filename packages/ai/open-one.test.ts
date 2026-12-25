/**
 * #199: `open` from a chat on macOS. One web link is asked about, with the
 * whole link shown; everything else, a file included, is refused with no question. Both tool paths, in Infinite mode.
 * Nothing opens on this machine: the opener is a stand-in.
 */

import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { ToolExecutor } from "../eight/tools";
import { getHookManager } from "../hooks";
import { heldCallText } from "../permissions/held-call";
import { ImportedNotesGate } from "../permissions/imported-notes";
import * as openModule from "../permissions/open-one";
import { createPermissionHolder, runWithPermissionHolder } from "../permissions/permission-mode";
import {
	installRefusedNote,
	refreshSecurityEnvForTests,
	runCommandSandboxStatus,
} from "../permissions/run-command-sandbox";
import {
	_resetTuiApprovalChannel,
	registerTuiApprovalHandler,
} from "../permissions/tui-approval-channel";
import { agentTools, setToolContext } from "./tools";

let opened: string[][] = [];
const KEYS = [
	"HOME",
	"EIGHT_FAKE_HOME",
	"EIGHT_HOME",
	"EIGHT_DATA_DIR",
	"EIGHT_UNATTENDED",
	"EIGHT_VET_RULES",
	"EIGHT_IMPORTED_NOTES_OFF_DEVICE",
] as const;
const saved = KEYS.map((k) => [k, process.env[k]] as const);
const homes: string[] = [];
let home = "";
let work = "";
let asked: string[] = [];

const answer = (a: "approve" | "deny") =>
	registerTuiApprovalHandler(async (r) => {
		asked.push(`${r.details} ${r.command}`);
		return a;
	});

beforeEach(() => {
	home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "open199-")));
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

const live = process.platform === "darwin" && runCommandSandboxStatus().applied;

beforeEach(() => {
	opened = [];
	openModule._setOpenerForTests(async (args) => {
		opened.push(args);
		return { ok: true, error: "" };
	});
	answer("approve");
});
afterAll(() => openModule._setOpenerForTests());

describe.if(live).each(Object.entries(PATHS))("open from a chat, %s path", (_kind, call) => {
	const run = (command: string, by = chat(RENTED)) =>
		infinite(() => call(by, "run_command", { command }));

	test("one link: asked once with the whole link, then it opens", async () => {
		const url = "https://site.example/a?x=1&y=2#z";
		expect(await run(`open "${url}"`)).toContain(`Opened ${url}`);
		expect(asked).toEqual([expect.stringContaining(`open ${url}`)]);
		expect(asked[0]).toContain("Opens with your Mac's app for this link");
		expect(asked[0]).toContain("goes to site.example.");
		expect(opened).toEqual([["-u", url]]);
		// The yes was for that call only.
		await run(`open "${url}"`);
		expect(asked.length).toBe(2);
	});

	test("a file is refused with no question, and the person can open it in their own terminal", async () => {
		for (const f of ["page.html", "report.pdf", "notes.txt", "pic.png"])
			fs.writeFileSync(path.join(work, f), "x");
		for (const command of [
			"open page.html",
			"open report.pdf",
			"open ./notes.txt",
			"open 'pic.png'",
			`open ${path.join(work, "page.html")}`,
			"cd src && open ../page.html",
		])
			expect([command, await run(command)]).toEqual([
				command,
				expect.stringContaining("they can open it in their own terminal"),
			]);
		expect(asked).toEqual([]);
		expect(opened).toEqual([]);
	});

	test("a no, or nobody there, opens nothing", async () => {
		answer("deny");
		expect(await run("open https://site.example/")).toContain("[PERMISSION DENIED]");
		expect(asked.length).toBe(1);
		answer("approve");
		process.env.EIGHT_UNATTENDED = "1";
		expect(await run("open https://site.example/")).toContain("[PERMISSION DENIED]");
		expect(opened).toEqual([]);
	});

	test("every other use is refused, and nobody is asked", async () => {
		for (const rest of [
			"",
			"-a Calculator",
			"-a Safari https://site.example/",
			"-b com.apple.calculator",
			"-n page.html",
			"page.html run.sh",
			"https://a.example/ https://b.example/",
			"file:///etc/hosts",
			"x-apple.systempreferences:com.apple.preference",
			"vscode://file/etc/hosts",
			"javascript:alert",
			"mailto:a@site.example",
			"https://bank.example@other.example/",
			`https://site.example/${"a".repeat(2100)}`,
			".",
			"/Applications/Calculator.app",
			"run.command",
			"missing.html",
			"https:page.html",
			"https:///site.example",
			...["\u202e", "\u2066", "\u200b", "\u200f", "\u2028", "\ufeff", "\u00ad", "\u3164"].flatMap(
				(c) => [
					`"https://site.example/a${c}b"`,
					`"https://a${c}b.example/"`,
					`https://site.example/?q=${encodeURIComponent(c)}`,
				],
			),
		]) {
			const out = await run(`open ${rest}`.trim());
			expect([rest, out]).toEqual([rest, expect.not.stringContaining("Opened")]);
			expect([rest, out]).toEqual([rest, expect.stringMatching(/BLOCKED|DENIED|refused/)]);
		}
		expect(await run("open -a Calculator")).toContain("they can open it in their own terminal");
		expect(asked).toEqual([]);
		expect(opened).toEqual([]);
	});

	test("a plain link in another script shows as the address that opens", async () => {
		expect(await run('open "https://b\u00fccher.example/\u00e9t\u00e9"')).toContain("Opened");
		const shown = "https://xn--bcher-kva.example/%C3%A9t%C3%A9";
		expect(asked[0]).toContain(`open ${shown}`);
		expect(opened).toEqual([["-u", shown]]);
	});

	test("a rule that comes in while the hooks run still stops it", async () => {
		const hooks = getHookManager();
		const before = hooks.executeHooks;
		const rules = path.join(home, "vet-rules.json");
		process.env.EIGHT_VET_RULES = rules;
		const order: string[] = [];
		hooks.executeHooks = async (type) => {
			order.push(`${type} after ${asked.length} question`);
			fs.writeFileSync(rules, "not json"); // a rules file that cannot be read refuses all
			return [];
		};
		try {
			expect(await run("open https://site.example/")).toContain("[VET BLOCKED]");
		} finally {
			hooks.executeHooks = before;
		}
		expect(order).toEqual(["beforeCommand after 1 question"]);
		expect(opened).toEqual([]);
	});

	test("a chat that stays here: a yes to that exact link, asked once in all", async () => {
		const by = voice();
		answer("deny");
		const command = "open https://site.example/?q=heron";
		expect(await run(command, by)).toContain("[PERMISSION DENIED]");
		expect(asked[0]).toContain("a link can carry them out");
		expect(asked[0]).toContain("https://site.example/?q=heron");
		// What the held-call question leaves behind after a yes counts once, for this link only.
		by.noteYes(heldCallText("run_command", { command }));
		expect(await run("open https://site.example/?q=plum", by)).toContain("[PERMISSION DENIED]");
		expect(asked.length).toBe(2);
		expect(await run(command, by)).toContain("Opened");
		expect(asked.length).toBe(2);
		expect(await run(command, by)).toContain("[PERMISSION DENIED]");
	});

	test("the rest stay refused, and say the person can run it", async () => {
		for (const command of ["osascript -e 1", "launchctl list", "docker ps", "podman ps"]) {
			const out = await run(command);
			expect([command, out]).toEqual([
				command,
				expect.stringContaining("The person can run it in their own terminal."),
			]);
		}
	});
});

test("a refused install says the person can run it; another refusal does not", () => {
	const runtime = {
		files: ["/opt/x/bin/node", "/opt/x/Cellar/node/1/bin/node"],
		dirs: ["/opt/x/lib/node_modules/@8gi-foundation/8gent-code"],
		pinned: ["/opt", "/opt/x", "/opt/x/bin"],
		shadowDirs: ["/opt/x/bin"],
		missingDirs: [],
	};
	const says = (line: string) => installRefusedNote(`Exit code 1:\n${line}`, runtime);
	for (const line of [
		"Error: Operation not permitted @ rb_file_s_rename - (/tmp/n, /opt/x/bin/node)",
		"npm ERR! EPERM: operation not permitted, unlink '/opt/x/lib/node_modules/@8gi-foundation/8gent-code/a.js'",
		"ln: /opt/x/bin/gh: Read-only file system",
	])
		expect([line, says(line)]).toEqual([
			line,
			expect.stringContaining("The person can run it in their own terminal."),
		]);
	for (const line of [
		"cat: /opt/x/etc/secret: Permission denied",
		"cp: /opt/x/bin/nodemon: Permission denied",
		"/opt/x/bin/node: started",
	])
		expect([line, says(line)]).toEqual([line, undefined]);
});
