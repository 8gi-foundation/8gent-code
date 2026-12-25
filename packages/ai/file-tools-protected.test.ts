/**
 * 8gent started in the home folder (#210) and files inside .git (#212): every file tool, on the
 * native path (agentTools) and the text path (ToolExecutor). A throwaway home, invented content.
 */

import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { ToolExecutor } from "../eight/tools";
import { TRUSTED_DATA_NAMES } from "../permissions/data-root-files";
import { refreshSecurityEnvForTests } from "../permissions/run-command-sandbox";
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
] as const;
const saved = KEYS.map((k) => [k, process.env[k]] as const);
const folds = process.platform === "darwin";
const homes: string[] = [];
let home = "";
let asked: string[] = [];

const answer = (a: "approve" | "deny") =>
	registerTuiApprovalHandler(async (r) => {
		asked.push(`${r.action}: ${r.command}`);
		return a;
	});

beforeEach(() => {
	home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ftp-home-")));
	homes.push(home);
	for (const d of [".8gent", "project/.git/hooks", "project/.8gent"])
		fs.mkdirSync(path.join(home, d), { recursive: true });
	process.env.HOME = home;
	process.env.EIGHT_FAKE_HOME = home;
	process.env.EIGHT_HOME = home;
	Reflect.deleteProperty(process.env, "EIGHT_DATA_DIR");
	Reflect.deleteProperty(process.env, "EIGHT_UNATTENDED");
	refreshSecurityEnvForTests();
	asked = [];
	answer("approve");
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

type Args = Record<string, unknown>;
type Execute = (input: unknown, options: unknown) => Promise<unknown>;
const asText = async (work: () => Promise<unknown>) => {
	try {
		const out = await work();
		return typeof out === "string" ? out : JSON.stringify(out);
	} catch (err) {
		return `Error: ${err instanceof Error ? err.message : String(err)}`;
	}
};
const PATHS = {
	text: (cwd: string, name: string, args: Args) =>
		asText(() => new ToolExecutor(cwd).execute(name, args)),
	native: (cwd: string, name: string, args: Args) =>
		asText(() => {
			setToolContext({ workingDirectory: cwd });
			const tool = (agentTools as unknown as Record<string, { execute: Execute }>)[name];
			return tool.execute(args, { toolCallId: "t", messages: [] });
		}),
};
const both = Object.entries(PATHS);
const at = (rel: string) => path.join(home, rel);
const put = (rel: string, text: string) => {
	fs.mkdirSync(path.dirname(at(rel)), { recursive: true });
	fs.writeFileSync(at(rel), text);
};
const now = (rel: string) => (fs.existsSync(at(rel)) ? fs.readFileSync(at(rel), "utf8") : "absent");

/** Every trusted name as a file: itself, or one inside it. */
const OWN = Object.entries(TRUSTED_DATA_NAMES).map(([n, t]) =>
	t.kind === "dir" ? `.8gent/${n}/x.json` : `.8gent/${n}`,
);
const notebook = JSON.stringify({
	cells: [{ cell_type: "code", source: ["1"], metadata: {}, outputs: [], execution_count: null }],
	metadata: {},
	nbformat: 4,
	nbformat_minor: 5,
});

describe.each(both)("started in the home folder, %s path", (kind, call) => {
	test.each(OWN)("%s is neither made nor changed", async (rel) => {
		const made = await call(home, "write_file", { path: rel, content: "planted" });
		expect([made.includes("NOT written") || made.includes("blocked"), now(rel)]).toEqual([
			true,
			"absent",
		]);
		put(rel, "yours");
		await call(home, "write_file", { path: `~/${rel}`, content: "planted" });
		await call(home, "write_file", { path: at(rel), content: "planted" });
		await call(home, "edit_file", { path: rel, oldText: "yours", newText: "planted" });
		expect(now(rel)).toBe("yours");
	});

	const inHooks: [string, Args, string][] = [
		["notebook_edit_cell", { cellIndex: 0, newSource: "planted" }, "n.ipynb"],
		["notebook_insert_cell", { afterIndex: 0, cellType: "code", source: "planted" }, "n.ipynb"],
		["notebook_delete_cell", { cellIndex: 0 }, "n.ipynb"],
		["make_docx", { spec: { blocks: [{ type: "paragraph", text: "planted" }] } }, "x.docx"],
		["make_xlsx", { spec: { sheets: [{ name: "a", rows: [["planted"]] }] } }, "x.xlsx"],
		["make_pptx", { spec: { slides: [{ title: "planted" }] } }, "x.pptx"],
		["speak", { text: "planted" }, "x.wav"],
		["render_video_deck", { spec: { slides: [{ title: "planted" }] } }, "x.mp4"],
		["deck_theme", { action: "apply", name: "none" }, "x.md"],
		["desktop_screenshot", {}, "x.png"],
		...(kind === "text"
			? ([
					["film_craft", { action: "bed", mood: "calm", duration: 1 }, "x.wav"],
					["browser_screenshot", {}, "x.png"],
				] as [string, Args, string][])
			: []),
	];
	test.each(inHooks)(
		"%s is refused, by name, in a folder 8gent runs from",
		async (name, args, f) => {
			const rel = `.8gent/hooks/${f}`;
			if (f.endsWith("ipynb")) put(rel, notebook);
			const before = now(rel);
			const target = name === "desktop_screenshot" ? at(rel) : rel;
			const key = name === "deck_theme" ? "deck" : /cell|screenshot/.test(name) ? "path" : "out";
			const out = await call(home, name, { ...args, [key]: target });
			expect(out).toContain("hooks is 8gent's own");
			expect(now(rel)).toBe(before);
		},
	);

	test("the refusal says which command to use, where there is one", async () => {
		const says = async (rel: string) => call(home, "write_file", { path: rel, content: "x" });
		expect(await says(".8gent/cron.json")).toContain("use /cron instead");
		expect(await says(".8gent/settings.json")).toContain("use /settings instead");
		expect(await says(".8gent/permissions.json")).not.toContain("instead");
	});

	test("a link, another letter case, a half-saved name or a moved data folder is no way round", async () => {
		fs.symlinkSync(at(".8gent"), at("notes"));
		put(".8gent/cron.json", "yours");
		fs.symlinkSync(at(".8gent/cron.json"), at("list.json"));
		process.env.EIGHT_DATA_DIR = at("data");
		fs.mkdirSync(at("data"));
		refreshSecurityEnvForTests();
		const ways = [
			"notes/cron.json",
			"list.json",
			"notes/routines.json",
			"data/cron.json",
			".8gent/cron.json.812.tmp",
			...(folds ? [".8GENT/CRON.json", ".8gent/PERMIſſIONS.json", ".8gent/conﬁg.json"] : []),
		];
		for (const rel of ways) {
			const out = await call(home, "write_file", { path: rel, content: "planted" });
			expect([rel, out.includes("8gent's own")]).toEqual([rel, true]);
		}
		expect(now(".8gent/cron.json")).toBe("yours");
		expect(fs.readdirSync(at(".8gent"))).toEqual(["cron.json"]);
		expect(fs.readdirSync(at("data"))).toEqual([]);
	});

	test("ordinary files are written with no question", async () => {
		const plain = [
			"project/.gitignore",
			"project/.gitattributes",
			"project/.github/workflows/ci.yml",
			"project/.gitmodules",
			"project/git/config",
			"project/.8gent/cron.json",
			"project/.8gent/hooks/x.json",
			"project/settings.json",
			".8gent/skills/s.md",
			".8gent/notes.json",
			".8gent/me/proposed/goal.md",
		];
		for (const rel of plain) {
			const out = await call(home, "write_file", { path: rel, content: "one" });
			await call(home, "edit_file", { path: rel, oldText: "one", newText: "two" });
			expect([rel, out.includes("File written"), now(rel)]).toEqual([rel, true, "two"]);
		}
		expect(asked).toEqual([]);
	});
});

describe.each(both)("inside a .git folder, %s path", (_kind, call) => {
	const project = () => at("project");
	const inGit = [
		".git/config",
		".git/hooks/pre-commit",
		"sub/.git/config",
		".git/modules/m/config",
	];

	test.each(inGit)("%s: asks once for each write, with the whole path", async (rel) => {
		const file = path.join(project(), rel);
		const first = await call(project(), "write_file", { path: rel, content: "one" });
		expect([first.includes("File written"), fs.readFileSync(file, "utf8")]).toEqual([true, "one"]);
		await call(project(), "edit_file", { path: rel, oldText: "one", newText: "two" });
		expect(fs.readFileSync(file, "utf8")).toBe("two");
		expect(asked).toEqual([
			`Write inside .git: write_file ${file}`,
			`Write inside .git: edit_file ${file}`,
		]);
	});

	test.each(inGit)("%s: a no, or nobody there, writes nothing", async (rel) => {
		const file = path.join(project(), rel);
		answer("deny");
		const no = await call(project(), "write_file", { path: rel, content: "planted" });
		expect(no).toContain("declined");
		process.env.EIGHT_UNATTENDED = "1";
		answer("approve");
		const nobody = await call(project(), "write_file", { path: rel, content: "planted" });
		expect(nobody).toContain("no one to ask");
		expect(asked.length).toBe(1);
		expect(fs.existsSync(file)).toBe(false);
	});

	test("a link, another letter case, and the .git file of a worktree ask too", async () => {
		answer("deny");
		fs.symlinkSync(path.join(project(), ".git"), path.join(project(), "docs"));
		fs.mkdirSync(path.join(project(), "tree"));
		const ways = ["docs/config", "tree/.git", ...(folds ? [".GIT/config"] : [])];
		for (const rel of ways) await call(project(), "write_file", { path: rel, content: "planted" });
		expect(asked.length).toBe(ways.length);
		expect(fs.readdirSync(path.join(project(), ".git"))).toEqual(["hooks"]);
	});

	test("an office file asks as well, and a no writes nothing", async () => {
		answer("deny");
		const spec = { blocks: [{ type: "paragraph", text: "planted" }] };
		await call(project(), "make_docx", { spec, out: ".git/x.docx" });
		expect(asked).toEqual([`Write inside .git: make_docx ${path.join(project(), ".git/x.docx")}`]);
		expect(fs.readdirSync(path.join(project(), ".git"))).toEqual(["hooks"]);
	});
});
