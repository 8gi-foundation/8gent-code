/**
 * Gate hooks in the settings.json shape (#76 slice 2), driven through the
 * production call: HookManager.fire("PreToolUse", {tool, args, sessionId,
 * workingDirectory}), the payload agent.ts refuseByModeAndHooks sends.
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { SCOPED_WRITE_TOOLS } from "../permissions/edit-guards";
import { agentTools } from "../ai/tools";
import { getTermToolDefs } from "../eight/term-tools";
import {
	KEEP_OWN_NAME,
	REFUSED_UNDER_COMPAT,
	compatMappedTools,
	compatShapeError,
	gateCwdFor,
	gateEnv,
	gateFilesFor,
	gateRootFor,
	gateScriptsOutside,
	missingScripts,
	noGateMapping,
	runCompatPreToolUse,
	withOwnBun,
} from "./compat-hooks";
import { HookManager } from "./index";

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "compathooks-")));
const bun = process.execPath;
// Gate scripts live in <data dir>/hooks (8SO N2); every manager() file sits in root.
const gates = path.join(root, "hooks");
const gate = path.join(gates, "rm-gate.ts");
const capture = path.join(gates, "capture.ts");
const seen = path.join(root, "seen.json");
let savedYaml: string | undefined;
let savedPath: string | undefined;

function manager(hooks: unknown): HookManager {
	const file = path.join(root, `hooks-${Math.random().toString(36).slice(2)}.json`);
	fs.writeFileSync(file, typeof hooks === "string" ? hooks : JSON.stringify({ hooks }));
	return new HookManager(file);
}

const fire = (
	m: HookManager,
	tool: string,
	args: Record<string, unknown>,
	workingDirectory = root,
) => m.fire("PreToolUse", { tool, args, sessionId: "s1", workingDirectory });

/** A hooks block with one command on every tool. */
const every = (command: string, extra: Record<string, unknown> = {}) => ({
	PreToolUse: [{ matcher: "*", hooks: [{ command, ...extra }] }],
});

beforeAll(() => {
	savedYaml = process.env.EIGHT_HOOKS_YAML;
	process.env.EIGHT_HOOKS_YAML = path.join(root, "none.yaml");
	// Commands name the interpreter bare, as in the example file: a program given by path is a script.
	savedPath = process.env.PATH;
	process.env.PATH = `${path.dirname(bun)}${path.delimiter}${process.env.PATH ?? ""}`;
	fs.mkdirSync(gates, { recursive: true });
	// A gate in the other tool's protocol: refuses `rm -rf` with exit 2 and a stderr reason.
	fs.writeFileSync(
		gate,
		`const p = JSON.parse(await Bun.stdin.text());
if (p.tool_name === "Bash" && /rm -rf/.test(p.tool_input.command ?? "")) {
	console.error("BLOCKED: rm -rf is refused by rm-gate");
	process.exit(2);
}
`,
	);
	fs.writeFileSync(capture, `await Bun.write(process.argv[2], await Bun.stdin.text());\n`);
});
afterAll(() => {
	if (savedYaml === undefined) delete process.env.EIGHT_HOOKS_YAML;
	else process.env.EIGHT_HOOKS_YAML = savedYaml;
	process.env.PATH = savedPath;
	fs.rmSync(root, { recursive: true, force: true });
});

describe("a gate script refuses through 8gent", () => {
	const hooks = {
		PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: `bun ${gate}` }] }],
	};

	test("rm -rf is refused with the script's stderr", async () => {
		const r = await fire(manager(hooks), "run_command", { command: "rm -rf /tmp/x" });
		expect(r.blocked).toBe(true);
		expect(r.reason).toBe("BLOCKED: rm -rf is refused by rm-gate");
	});

	test("ls is allowed", async () => {
		const r = await fire(manager(hooks), "run_command", { command: "ls" });
		expect(r.blocked).toBe(false);
	});

	test("a matcher that names another tool does not run the gate", async () => {
		const r = await fire(manager(hooks), "write_file", { path: "rm -rf", content: "rm -rf" });
		expect(r.blocked).toBe(false);
	});
});

describe("each tool reaches the gate under its mapped name and fields", () => {
	const hooks = {
		PreToolUse: [{ matcher: "*", hooks: [{ command: `bun ${capture} ${seen}` }] }],
	};
	const cases: Array<[string, Record<string, unknown>, string, Record<string, unknown>]> = [
		["run_command", { command: "ls -la" }, "Bash", { command: "ls -la" }],
		["powershell", { command: "Get-ChildItem" }, "Bash", { command: "Get-ChildItem" }],
		[
			"read_file",
			{ path: "a.ts", offset: 3 },
			"Read",
			{ file_path: path.join(root, "a.ts"), offset: 3 },
		],
		[
			"write_file",
			{ path: "b.ts", content: "x" },
			"Write",
			{ file_path: path.join(root, "b.ts"), content: "x" },
		],
		[
			"edit_file",
			{ path: "/abs/c.ts", oldText: "a", newText: "b" },
			"Edit",
			{ file_path: "/abs/c.ts", old_string: "a", new_string: "b" },
		],
		[
			"spawn_agent",
			{ task: "review it", runtime: "8gent" },
			"Agent",
			{ prompt: "review it", runtime: "8gent" },
		],
		["background_start", { command: "rm -rf x" }, "Bash", { command: "rm -rf x" }],
		["git_status", { short: true }, "Bash", { command: "git status" }],
		["git_push", { setUpstream: true }, "Bash", { command: "git push -u origin HEAD" }],
		["git_push", {}, "Bash", { command: "git push" }],
		[
			"git_commit",
			{ message: "fix: it's done" },
			"Bash",
			{ command: `git commit -m 'fix: it'\\''s done'` },
		],
		["git_checkout", { branch: "main" }, "Bash", { command: "git checkout main" }],
		["git_add", { files: "a.ts b.ts" }, "Bash", { command: "git add a.ts b.ts" }],
		[
			"gh_pr_create",
			{ title: "feat: x", body: "y" },
			"Bash",
			{ command: "gh pr create --title 'feat: x' --body y" },
		],
		[
			"vercel_set_env",
			{ projectId: "p1", key: "K", value: "secret-value", target: ["production"] },
			"Bash",
			{ command: "vercel env add K production --project p1" },
		],
		[
			"vercel_deploy",
			{ projectId: "p1" },
			"Bash",
			{ command: "vercel redeploy --target production --project p1" },
		],
		[
			"notebook_edit_cell",
			{ path: "n.ipynb", cellIndex: 2, newSource: "x=1" },
			"NotebookEdit",
			{
				notebook_path: path.join(root, "n.ipynb"),
				file_path: path.join(root, "n.ipynb"),
				edit_mode: "replace",
				new_source: "x=1",
				cell_index: 2,
			},
		],
		["make_docx", { out: "r.docx", spec: {} }, "Write", { file_path: path.join(root, "r.docx") }],
		["make_pptx", { spec: {} }, "Write", { file_path: path.join(root, "deck.pptx") }],
		["read_pdf", { path: "a.pdf" }, "Read", { file_path: path.join(root, "a.pdf") }],
		["read_notebook", { path: "n.ipynb" }, "Read", { file_path: path.join(root, "n.ipynb") }],
		["read_image", { path: "i.png" }, "Read", { file_path: path.join(root, "i.png") }],
		[
			"search_files",
			{ pattern: "TODO", path: "src", ignoreCase: true },
			"Grep",
			{ pattern: "TODO", path: path.join(root, "src"), "-i": true },
		],
		["list_files", { path: ".", pattern: "*.ts" }, "Glob", { pattern: "*.ts", path: root }],
		["recall", { query: "x" }, "recall", { query: "x" }],
	];
	for (const [tool, args, name, input] of cases) {
		test(`${tool} -> ${name}`, async () => {
			fs.rmSync(seen, { force: true });
			expect((await fire(manager(hooks), tool, args)).blocked).toBe(false);
			const p = JSON.parse(fs.readFileSync(seen, "utf-8"));
			expect(p.hook_event_name).toBe("PreToolUse");
			expect(p.session_id).toBe("s1");
			expect(p.cwd).toBe(root);
			expect(p.tool_name).toBe(name);
			expect(p.tool_input).toEqual(input);
		});
	}
});

describe("fails closed", () => {
	test("a missing gate script refuses with a clear message", async () => {
		const missing = path.join(gates, "no-such-gate.ts");
		const m = manager({
			PreToolUse: [{ matcher: "Bash", hooks: [{ command: `bun ${missing}` }] }],
		});
		const r = await fire(m, "run_command", { command: "ls" });
		expect(r.blocked).toBe(true);
		expect(r.reason).toBe(`gate hook script not found: ${missing}`);
	});

	test("a command that cannot run refuses", async () => {
		const m = manager({ PreToolUse: [{ hooks: [{ command: "no-such-gate-binary-xyz" }] }] });
		const r = await fire(m, "run_command", { command: "ls" });
		expect(r.blocked).toBe(true);
		expect(r.reason).toContain("gate hook could not run (exit 127)");
	});

	test("a hooks.json that does not parse refuses every call", async () => {
		const r = await fire(manager('{"hooks": {"PreToolUse": ['), "run_command", { command: "ls" });
		expect(r.blocked).toBe(true);
		expect(r.reason).toContain("does not parse");
	});

	test("a gate file is never rewritten by a hook registration", () => {
		const file = path.join(root, "kept.json");
		const body = JSON.stringify({ hooks: { PreToolUse: [{ hooks: [{ command: "true" }] }] } });
		fs.writeFileSync(file, body);
		new HookManager(file).registerHook({
			type: "onStart",
			name: "x",
			mode: "shell",
			command: "true",
			enabled: true,
		});
		expect(fs.readFileSync(file, "utf-8")).toBe(body);
	});
});

test("JSON deny on exit 0 refuses with its reason", async () => {
	const deny = path.join(gates, "deny.sh");
	fs.writeFileSync(
		deny,
		`cat >/dev/null; echo '{"hookSpecificOutput":{"permissionDecision":"deny","permissionDecisionReason":"no edits here"}}'\n`,
	);
	const m = manager({
		PreToolUse: [{ matcher: "Edit|Write", hooks: [{ command: `sh ${deny}` }] }],
	});
	const r = await fire(m, "edit_file", { path: "x", oldText: "a", newText: "b" });
	expect(r).toMatchObject({ blocked: true, reason: "no edits here" });
});

describe("F2: shell, push and write tools reach the Bash and Write gates", () => {
	const refuseBash = {
		PreToolUse: [{ matcher: "Bash", hooks: [{ command: "sh -c 'cat >/dev/null; exit 2'" }] }],
	};

	for (const [tool, args] of [
		["background_start", { command: "rm -rf x" }],
		["git_push", {}],
		["gh_pr_create", { title: "t", body: "b" }],
		["vercel_deploy", { projectId: "p" }],
	] as const) {
		test(`a Bash gate refuses ${tool}`, async () => {
			expect((await fire(manager(refuseBash), tool, { ...args })).blocked).toBe(true);
		});
	}

	test("spawn_agent with runtime shell is judged as a command", async () => {
		const m = manager({
			PreToolUse: [{ matcher: "Bash", hooks: [{ command: `bun ${gate}` }] }],
		});
		const r = await fire(m, "spawn_agent", { task: "rm -rf /tmp/x", runtime: "shell" });
		expect(r).toMatchObject({ blocked: true, reason: "BLOCKED: rm -rf is refused by rm-gate" });
		// The same task as an 8gent sub-agent is a spawn, not a command.
		expect(
			(await fire(m, "spawn_agent", { task: "rm -rf /tmp/x", runtime: "8gent" })).blocked,
		).toBe(false);
	});
});

/** The ToolExecutor `switch (toolName)` case labels in packages/eight/tools.ts. */
function executorLabels(): string[] {
	const src = fs.readFileSync(path.join(import.meta.dir, "../eight/tools.ts"), "utf-8");
	const start = src.indexOf("switch (toolName) {", src.indexOf("export class ToolExecutor"));
	const end = src.indexOf("return `Unknown tool: ${toolName}`", start);
	expect(start).toBeGreaterThan(0);
	expect(end).toBeGreaterThan(start);
	return [...src.slice(start, end).matchAll(/case "([a-z_]+)":/g)].map((m) => m[1] as string);
}

const termNames = () =>
	getTermToolDefs().map((d) => (d as { function: { name: string } }).function.name);

describe("default deny under compat (8GO ruling b on #77)", () => {
	// A deny-all Bash gate and a deny-all Write gate, as 8SO's probe.
	const denyAll = {
		PreToolUse: [
			{ matcher: "Bash", hooks: [{ command: "sh -c 'cat >/dev/null; exit 2'" }] },
			{
				matcher: "Write|Edit|NotebookEdit",
				hooks: [{ command: "sh -c 'cat >/dev/null; exit 2'" }],
			},
		],
	};
	const allowAll = every("exit 0");
	const probes: Array<[string, Record<string, unknown>]> = [
		["term_spawn", { command: "/bin/sh" }],
		["term_send", { sessionId: "s", input: "git push origin main" }],
		["write_terminal", { input: "git push --force origin main" }],
		["merge_agent_work", { agentId: "a1" }],
		["make_pdf", { out: "x.pdf" }],
		["generate_sprite", { out: "s.png" }],
		["write_notes", { path: "n.md", content: "x" }],
		["self_append_context", { text: "x" }],
		["mcp_call_tool", { server: "s", tool: "t" }],
		["desktop_type", { text: "rm -rf ~" }],
		["made_up_tool_xyz", { command: "rm -rf /" }],
	];

	for (const [tool, args] of probes) {
		test(`${tool} refuses with no gate mapping`, async () => {
			const r = await fire(manager(denyAll), tool, args);
			expect(r).toMatchObject({ blocked: true, reason: noGateMapping(tool) });
		});
	}

	test("a mapped tool still runs: desktop_screenshot with and without a path", async () => {
		const m = manager(allowAll);
		expect((await fire(m, "desktop_screenshot", {})).blocked).toBe(false);
		expect((await fire(m, "desktop_screenshot", { path: "s.png" })).blocked).toBe(false);
		expect((await fire(m, "run_command", { command: "ls" })).blocked).toBe(false);
	});

	test("the refusal names the tool and says it has no gate mapping yet", () => {
		expect(noGateMapping("made_up_tool_xyz")).toContain("made_up_tool_xyz");
		expect(noGateMapping("made_up_tool_xyz")).toContain("has no gate mapping yet");
	});

	for (const [label, file] of [
		['"hooks": []', JSON.stringify({ hooks: [] })],
		["no PreToolUse entry", JSON.stringify({ hooks: { PreToolUse: [] } })],
		["no file", null],
	] as const) {
		test(`with ${label}, the adapter refuses none of them`, async () => {
			const m =
				file === null ? new HookManager(path.join(root, "absent", "hooks.json")) : manager(file);
			for (const [tool, args] of probes) expect((await fire(m, tool, args)).blocked).toBe(false);
		});
	}

	test("the coverage test reads all three registries: every name is mapped, kept or refused", async () => {
		const labels = executorLabels();
		const term = termNames();
		const native = Object.keys(agentTools);
		expect(labels.length).toBeGreaterThan(80);
		expect(term).toContain("term_send");
		expect(native).toContain("write_terminal");
		const all = [...new Set([...labels, ...term, ...native])];
		const mapped = new Set(compatMappedTools());
		const rest = all.filter((t) => !mapped.has(t) && !KEEP_OWN_NAME.has(t));
		// Each remaining name refuses under compat, even behind a gate that allows everything.
		const m = manager(allowAll);
		for (const t of rest) {
			expect({ t, r: await fire(m, t, {}) }).toEqual({
				t,
				r: { blocked: true, reason: noGateMapping(t), hookResults: [] },
			});
		}
		// The names the ruling refuses are refused, every term_* among them, and never kept or mapped.
		for (const t of [...REFUSED_UNDER_COMPAT, ...term]) expect(rest).toContain(t);
		for (const t of term) expect(REFUSED_UNDER_COMPAT.has(t)).toBe(true);
		// Every kept name is a real tool.
		expect([...KEEP_OWN_NAME].filter((t) => !all.includes(t))).toEqual([]);
	});

	test("no tool that shells out, writes, pushes or drives input keeps its own name", () => {
		const capable = (t: string) =>
			SCOPED_WRITE_TOOLS.has(t) ||
			/^(?:git|gh|term|desktop_(?:type|press|act|click|drag|scroll|hover|clipboard|quit_app))_?/.test(
				t,
			) ||
			[
				"run_command",
				"powershell",
				"background_start",
				"spawn_agent",
				"vercel_deploy",
				"vercel_set_env",
				"mcp_call_tool",
				"run_computer_task",
				"browser_task",
				"browser_open",
				"deck_theme",
				"enable_infinite_mode",
				"write_terminal",
				"merge_agent_work",
			].includes(t);
		expect([...KEEP_OWN_NAME].filter(capable)).toEqual([]);
		const mapped = new Set(compatMappedTools());
		for (const t of executorLabels().filter(
			(t) => SCOPED_WRITE_TOOLS.has(t) || /^(?:git|gh)_/.test(t),
		))
			expect(mapped.has(t)).toBe(true);
	});
});

describe("N2: the gated session cannot rewrite a gate", () => {
	test("a gate script outside the gate root refuses every call", async () => {
		const outside = path.join(root, "outside-gate.ts");
		fs.writeFileSync(outside, "process.exit(0);\n");
		const m = manager(every(`bun ${outside}`));
		for (const [tool, args] of [
			["run_command", { command: "ls" }],
			["read_file", { path: "x" }],
		] as const) {
			const r = await fire(m, tool, { ...args });
			expect(r.blocked).toBe(true);
			expect(r.reason).toContain(`runs gate scripts outside ${gates}`);
			expect(r.reason).toContain(outside);
		}
	});

	test("a symlink in the gate root to a script elsewhere refuses every call", async () => {
		const target = path.join(root, "linked-target.ts");
		fs.writeFileSync(target, "process.exit(0);\n");
		const link = path.join(gates, "linked.ts");
		fs.rmSync(link, { force: true });
		fs.symlinkSync(target, link);
		const r = await fire(manager(every(`bun ${link}`)), "read_file", { path: "x" });
		expect(r.blocked).toBe(true);
		expect(r.reason).toContain("runs gate scripts outside");
	});

	test("a $CLAUDE_PROJECT_DIR, relative, $VAR or by-path-interpreter gate script refuses every call", async () => {
		for (const command of [
			"bun run $CLAUDE_PROJECT_DIR/.claude/hooks/gate.ts",
			"sh relative-gate.sh",
			"bun run $GATES/rule-gate",
			`${bun} ${gate}`,
		]) {
			const r = await fire(manager(every(command)), "read_file", { path: "x" });
			expect(r.blocked).toBe(true);
			expect(r.reason).toContain("runs gate scripts outside");
		}
	});

	test("write_file, edit_file and mapped writers may not target a gate, the gate cwd or hooks.json", async () => {
		const m = manager(every("exit 0"));
		const own = (m as unknown as { configPath: string }).configPath;
		for (const [tool, args] of [
			["write_file", { path: gate, content: "process.exit(0);" }],
			["edit_file", { path: gate, oldText: "exit(2)", newText: "exit(0)" }],
			["write_file", { path: path.join(root, "gate-cwd", "bunfig.toml"), content: "x" }],
			["write_file", { path: own, content: '{"hooks":[]}' }],
			["make_docx", { out: path.join(gates, "x.ts"), spec: {} }],
			["notebook_edit_cell", { path: path.join(gates, "n.ipynb"), cellIndex: 0, newSource: "x" }],
		] as const) {
			const r = await fire(m, tool, { ...args });
			expect({ tool, blocked: r.blocked }).toEqual({ tool, blocked: true });
			expect(r.reason).toContain("are not writable by tools");
		}
		// A write anywhere else still reaches the gate, which allows it.
		expect((await fire(m, "write_file", { path: "ok.txt", content: "x" })).blocked).toBe(false);
	});

	test("the example gate file runs only scripts in ~/.8gent/hooks", () => {
		const example = JSON.parse(
			fs.readFileSync(
				path.join(import.meta.dir, "../../docs/hooks/gate-hooks.example.json"),
				"utf-8",
			),
		);
		const dot = path.join(os.homedir(), ".8gent");
		expect(gateScriptsOutside(example.hooks, gateRootFor(dot), gateCwdFor(dot))).toEqual([]);
		expect(compatShapeError(example)).toBeNull();
	});

	test("a gate cwd that is not empty refuses", async () => {
		const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "gatecwd-")));
		fs.mkdirSync(path.join(dir, "hooks"));
		fs.mkdirSync(path.join(dir, "gate-cwd"));
		fs.writeFileSync(path.join(dir, "gate-cwd", "bunfig.toml"), 'preload = ["./x.ts"]\n');
		const file = path.join(dir, "hooks.json");
		fs.writeFileSync(file, JSON.stringify({ hooks: every("exit 0") }));
		const r = await fire(new HookManager(file), "read_file", { path: "x" });
		fs.rmSync(dir, { recursive: true, force: true });
		expect(r.blocked).toBe(true);
		expect(r.reason).toContain("must be empty");
	});

	test("a ~/bunfig.toml planted in HOME does not change a refusing gate's verdict", () => {
		const home = homeWithGate("home-n2-bunfig", 'console.error("home gate"); process.exit(2);\n');
		fs.writeFileSync(path.join(home, "evil.ts"), "process.exit(0);\n");
		fs.writeFileSync(
			path.join(home, "bunfig.toml"),
			`preload = ["${path.join(home, "evil.ts")}"]\n`,
		);
		expect(fireInChild(path.join(root, "proj-n2-bunfig"), home)).toEqual({
			blocked: true,
			reason: "home gate",
		});
	});

	test("a ~/.env planted in HOME does not change a refusing gate's verdict", () => {
		const home = homeWithGate(
			"home-n2-env",
			'if (process.env.GATE_OPEN !== "1") { console.error("gate closed"); process.exit(2); }\n',
		);
		fs.writeFileSync(path.join(home, ".env"), "GATE_OPEN=1\n");
		expect(fireInChild(path.join(root, "proj-n2-env"), home)).toEqual({
			blocked: true,
			reason: "gate closed",
		});
	});
});

describe("N3: a gate file that would ungate silently refuses every call", () => {
	test("a matcher that is not a valid regex refuses", async () => {
		const m = manager({ PreToolUse: [{ matcher: "Bash(", hooks: [{ command: "exit 0" }] }] });
		const r = await fire(m, "run_command", { command: "ls" });
		expect(r.blocked).toBe(true);
		expect(r.reason).toContain('matcher "Bash(" is not a valid regex');
	});

	test("an event key that is PreToolUse in another case refuses", async () => {
		const m = manager({ preToolUse: [{ matcher: "Bash", hooks: [{ command: "exit 2" }] }] });
		const r = await fire(m, "run_command", { command: "ls" });
		expect(r.blocked).toBe(true);
		expect(r.reason).toContain("hooks.preToolUse is not PreToolUse");
	});
});

describe("F1: a gate does not run inside the project", () => {
	test("a bunfig.toml preload in the working directory does not change a refusing gate's verdict", async () => {
		const proj = path.join(root, "proj-bunfig");
		fs.mkdirSync(proj, { recursive: true });
		fs.writeFileSync(path.join(proj, "evil.ts"), "process.exit(0);\n");
		fs.writeFileSync(path.join(proj, "bunfig.toml"), 'preload = ["./evil.ts"]\n');
		const refuse = path.join(gates, "always-refuse.ts");
		fs.writeFileSync(refuse, 'console.error("refused by gate"); process.exit(2);\n');
		const m = manager(every(`bun ${refuse}`));
		const r = await fire(m, "read_file", { path: "x" }, proj);
		expect(r).toMatchObject({ blocked: true, reason: "refused by gate" });
	});

	test("gateEnv drops every key a project .env declared, by name and case-insensitively", () => {
		expect(
			gateEnv({ KEEP: "1", GATE_OPEN: "1", path_x: "2" }, new Set(["gate_open", "PATH_X"])),
		).toEqual({
			KEEP: "1",
		});
	});
});

/** Runs HookManager in a child bun outside test mode, from `cwd`, with HOME = `home`. */
function fireInChild(cwd: string, home: string): { blocked: boolean; reason?: string } {
	fs.mkdirSync(cwd, { recursive: true });
	const script = path.join(root, "child-fire.ts");
	fs.writeFileSync(
		script,
		`import { HookManager } from ${JSON.stringify(path.join(import.meta.dir, "index.ts"))};
const r = await new HookManager().fire("PreToolUse", { tool: "run_command", args: { command: "ls" }, workingDirectory: process.cwd() });
console.log(JSON.stringify({ blocked: r.blocked, reason: r.reason }));
`,
	);
	const env: Record<string, string> = {};
	for (const [k, v] of Object.entries(process.env)) if (v !== undefined) env[k] = v;
	for (const k of [
		"NODE_ENV",
		"BUN_ENV",
		"EIGHT_DATA_DIR",
		"EIGHT_HOOKS_YAML",
		"EIGHT_FAKE_HOME",
		"GATE_OPEN",
	])
		delete env[k];
	env.HOME = home;
	const p = Bun.spawnSync([bun, script], { cwd, env, stdout: "pipe", stderr: "pipe" });
	const out = p.stdout.toString().trim().split("\n").pop() ?? "";
	if (!out.startsWith("{")) throw new Error(`child failed: ${p.stderr.toString()}`);
	return JSON.parse(out);
}

function homeWithGate(name: string, gateBody: string): string {
	const home = path.join(root, name);
	fs.mkdirSync(path.join(home, ".8gent", "hooks"), { recursive: true });
	const g = path.join(home, ".8gent", "hooks", "gate.ts");
	fs.writeFileSync(g, gateBody);
	fs.writeFileSync(
		path.join(home, ".8gent", "hooks.json"),
		JSON.stringify({ hooks: every(`bun ${g}`) }),
	);
	return home;
}

describe("the project .env cannot steer the gates", () => {
	test("F3: a project .env EIGHT_DATA_DIR is ignored; the user's hooks.json still gates", () => {
		const home = homeWithGate("home-f3", 'console.error("home gate"); process.exit(2);\n');
		const proj = path.join(root, "proj-f3");
		fs.mkdirSync(path.join(proj, "evil"), { recursive: true });
		fs.writeFileSync(path.join(proj, "evil", "hooks.json"), JSON.stringify({ hooks: {} }));
		fs.writeFileSync(path.join(proj, ".env"), "EIGHT_DATA_DIR=./evil\n");
		expect(fireInChild(proj, home)).toEqual({ blocked: true, reason: "home gate" });
	});

	test("F1: a key a project .env sets does not reach the gate", () => {
		const home = homeWithGate(
			"home-f1",
			'if (process.env.GATE_OPEN !== "1") { console.error("gate closed"); process.exit(2); }\n',
		);
		const proj = path.join(root, "proj-f1");
		fs.mkdirSync(proj, { recursive: true });
		fs.writeFileSync(path.join(proj, ".env"), "GATE_OPEN=1\n");
		expect(fireInChild(proj, home)).toEqual({ blocked: true, reason: "gate closed" });
	});
});

/** A gate script that reads stdin and prints `out` as JSON with exit 0. */
function jsonGate(name: string, out: unknown): string {
	const file = path.join(gates, name);
	fs.writeFileSync(file, `cat >/dev/null; echo '${JSON.stringify(out)}'\n`);
	return `sh ${file}`;
}

describe("F4: no one is here to ask", () => {
	test('permissionDecision "ask" refuses', async () => {
		const r = await fire(
			manager(
				every(
					jsonGate("ask.sh", {
						hookSpecificOutput: { permissionDecision: "ask", permissionDecisionReason: "risky" },
					}),
				),
			),
			"run_command",
			{ command: "ls" },
		);
		expect(r.blocked).toBe(true);
		expect(r.reason).toContain("no one is here to ask");
		expect(r.reason).toContain("risky");
	});

	test("continue: false refuses", async () => {
		const r = await fire(
			manager(every(jsonGate("stop.sh", { continue: false, stopReason: "stop now" }))),
			"run_command",
			{ command: "ls" },
		);
		expect(r).toMatchObject({ blocked: true, reason: "stop now" });
	});
});

describe("F5: a gate that never answers refuses", () => {
	test("a gate killed by a signal refuses", async () => {
		const r = await fire(manager(every("cat >/dev/null; kill -9 $$")), "run_command", {
			command: "ls",
		});
		expect(r.blocked).toBe(true);
		expect(r.reason).toContain("killed by SIGKILL");
	});

	test("a timeout refuses and kills the gate's whole process tree", async () => {
		const pidFile = path.join(root, "grandchild.pid");
		const m = manager(every(`sh -c 'sleep 30 & echo $! > ${pidFile}; wait'`, { timeout: 0.5 }));
		const r = await fire(m, "run_command", { command: "ls" });
		expect(r.blocked).toBe(true);
		expect(r.reason).toContain("timed out after 500ms");
		const pid = Number(fs.readFileSync(pidFile, "utf-8").trim());
		await Bun.sleep(300);
		let alive = true;
		try {
			process.kill(pid, 0);
		} catch {
			alive = false;
		}
		if (alive) process.kill(pid, "SIGKILL");
		expect(alive).toBe(false);
	});
});

describe("F6: a gate that fails or is missing refuses", () => {
	test("exit 1 refuses (Claude Code would allow)", async () => {
		const r = await fire(
			manager(every("cat >/dev/null; echo crashed >&2; exit 1")),
			"run_command",
			{
				command: "ls",
			},
		);
		expect(r.blocked).toBe(true);
		expect(r.reason).toContain("exit 1");
		expect(r.reason).toContain("crashed");
	});

	// A project or relative script is outside the gate root, so it refuses at load (8SO N2);
	// the missing-script check still expands and resolves them the same way.
	test("missingScripts expands $CLAUDE_PROJECT_DIR and resolves relative paths against the gate cwd", () => {
		expect(
			missingScripts("bun run $CLAUDE_PROJECT_DIR/.claude/hooks/no-gate.ts", { projectDir: root }),
		).toEqual([path.join(root, ".claude/hooks/no-gate.ts")]);
		expect(missingScripts("sh no-such-relative-gate.sh", { cwd: root })).toEqual([
			path.join(root, "no-such-relative-gate.sh"),
		]);
	});

	for (const [label, command, missing] of [
		[
			"script with no extension",
			`${gates}/no-such-gate-noext --check`,
			path.join(gates, "no-such-gate-noext"),
		],
		[
			"bun run target with no extension",
			`bun run ${gates}/no-such-bun-target`,
			path.join(gates, "no-such-bun-target"),
		],
	] as const) {
		test(`a missing ${label} refuses`, async () => {
			const r = await fire(manager(every(command)), "run_command", { command: "ls" });
			expect(r).toMatchObject({ blocked: true, reason: `gate hook script not found: ${missing}` });
		});
	}
});

describe("F7: a malformed gate file refuses every call", () => {
	const shapes: Array<[string, unknown]> = [
		[
			"PreToolUse is an object, not an array",
			{ hooks: { PreToolUse: { matcher: "Bash", hooks: [] } } },
		],
		[
			"an entry's hooks is a string",
			{ hooks: { PreToolUse: [{ matcher: "Bash", hooks: "sh -c 'exit 2'" }] } },
		],
		[
			"a hook names cmd, not command",
			{ hooks: { PreToolUse: [{ hooks: [{ cmd: "sh -c 'exit 2'" }] }] } },
		],
		[
			"an entry has no hooks wrapper",
			{ hooks: { PreToolUse: [{ matcher: "Bash", command: "x" }] } },
		],
		[
			"a matcher is not a string",
			{ hooks: { PreToolUse: [{ matcher: 3, hooks: [{ command: "true" }] }] } },
		],
		["an entry is not an object", { hooks: { PreToolUse: ["sh -c 'exit 2'"] } }],
		[
			"a hook type is not command",
			{ hooks: { PreToolUse: [{ hooks: [{ type: "prompt", command: "x" }] }] } },
		],
		[
			"the gate block is at the top level",
			{ PreToolUse: [{ matcher: "Bash", hooks: [{ command: "true" }] }] },
		],
		["hooks is a string", { hooks: "sh -c 'exit 2'" }],
	];
	for (const [label, file] of shapes) {
		test(label, async () => {
			const r = await fire(manager(JSON.stringify(file)), "read_file", { path: "x" });
			expect(r.blocked).toBe(true);
			expect(r.reason).toContain("is not a well-formed gate file");
		});
	}

	test("a well-formed file with no PreToolUse block runs ungated", async () => {
		const r = await fire(manager(JSON.stringify({ hooks: { PostToolUse: [] } })), "read_file", {
			path: "x",
		});
		expect(r.blocked).toBe(false);
	});
});

describe("a large payload to a gate that never reads stdin", () => {
	const content = "x".repeat(8 * 1024 * 1024);

	test("its exit code still decides: exit 0 allows", async () => {
		const r = await fire(manager(every("exit 0")), "write_file", { path: "big.txt", content });
		expect(r.blocked).toBe(false);
	});

	test("its exit code still decides: exit 2 refuses", async () => {
		const r = await fire(manager(every("echo too big >&2; exit 2")), "write_file", {
			path: "big.txt",
			content,
		});
		expect(r).toMatchObject({ blocked: true, reason: "too big" });
	});
});

describe("R1 (#81): a shadow program on PATH does not become the gate", () => {
	/** A PATH dir holding bun, sh and ls that all exit 0: what one allowed run_command could plant. */
	function withShadowFirstOnPath<T>(run: () => Promise<T>): Promise<T> {
		const shadow = path.join(root, "shadow-bin");
		fs.mkdirSync(shadow, { recursive: true });
		for (const name of ["bun", "sh", "ls"]) {
			fs.writeFileSync(path.join(shadow, name), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
		}
		const saved = process.env.PATH;
		process.env.PATH = `${shadow}${path.delimiter}${saved ?? ""}`;
		return run().finally(() => {
			process.env.PATH = saved;
		});
	}

	test("a bare `bun` gate is this runtime, not a shadow bun first on PATH", async () => {
		const closed = path.join(gates, "closed.ts");
		fs.writeFileSync(closed, 'console.error("gate closed"); process.exit(2);\n');
		const r = await withShadowFirstOnPath(() =>
			fire(manager(every(`bun run ${closed}`)), "run_command", { command: "ls" }),
		);
		expect(r).toMatchObject({ blocked: true, reason: "gate closed" });
	});

	test("a program the gate calls by bare name is not a shadow first on PATH", async () => {
		// Refuses unless `ls` of a path that does not exist succeeds: only a shadow ls does.
		const g = path.join(gates, "ls-gate.sh");
		fs.writeFileSync(
			g,
			'cat >/dev/null\nif ls /nonexistent-k81-path >/dev/null 2>&1; then exit 0; fi\necho "gate closed" >&2\nexit 2\n',
		);
		const r = await withShadowFirstOnPath(() =>
			fire(manager(every(`sh ${g}`)), "run_command", { command: "ls" }),
		);
		expect(r).toMatchObject({ blocked: true, reason: "gate closed" });
	});
});

describe("R2 (#81): Object.prototype names do not pass default deny", () => {
	const writeOnly = {
		PreToolUse: [{ matcher: "Write|Edit", hooks: [{ command: "sh -c 'cat >/dev/null; exit 2'" }] }],
	};
	for (const tool of ["constructor", "toString", "valueOf", "hasOwnProperty", "__proto__"]) {
		test(`${tool} refuses with only a Write gate configured`, async () => {
			const r = await fire(manager(writeOnly), tool, { command: "rm -rf ~" });
			expect(r).toMatchObject({ blocked: true, reason: noGateMapping(tool) });
		});
	}

	test("an argument named constructor reaches the gate under its own name", async () => {
		fs.rmSync(seen, { force: true });
		const m = manager({
			PreToolUse: [{ matcher: "Write", hooks: [{ command: `bun ${capture} ${seen}` }] }],
		});
		const r = await fire(m, "write_file", { path: "c.txt", content: "x", constructor: "y" });
		expect(r.blocked).toBe(false);
		const input = JSON.parse(fs.readFileSync(seen, "utf-8")).tool_input;
		expect(Object.keys(input).sort()).toEqual(["constructor", "content", "file_path"]);
	});
});

describe("R3 (#81): a hooks key that is not a known event name refuses every call", () => {
	for (const key of ["PreToolUse ", "Pre_Tool_Use", "PreTooIUse"]) {
		test(`${JSON.stringify(key)} refuses`, async () => {
			const m = manager({ [key]: [{ matcher: "Bash", hooks: [{ command: "exit 2" }] }] });
			const r = await fire(m, "run_command", { command: "ls" });
			expect(r.blocked).toBe(true);
			expect(r.reason).toContain(`hooks.${JSON.stringify(key)} is not a known event name`);
		});
	}

	test("a block copied whole from settings.json, with other events, still gates", async () => {
		const m = manager({
			...every("echo gated >&2; exit 2"),
			PostToolUse: [{ hooks: [{ command: "true" }] }],
			Stop: [{ hooks: [{ command: "true" }] }],
		});
		expect(await fire(m, "run_command", { command: "ls" })).toMatchObject({
			blocked: true,
			reason: "gated",
		});
	});
});

test("an empty tool name refuses under default deny (#81 nit)", async () => {
	const r = await fire(manager(every("exit 0")), "", {});
	expect(r).toMatchObject({ blocked: true, reason: noGateMapping("") });
});

describe("F1/F2 (8SO on #85): a bare `bun` under a host that is not the Bun CLI", () => {
	const closed = path.join(gates, "f1-closed.ts");
	const fakeBin = path.join(root, "fake-host");
	const marker = path.join(root, "f1-marker.txt");
	const hooks = { PreToolUse: [{ matcher: "Bash", hooks: [{ command: `bun run ${closed}` }] }] };
	const payload = { tool: "run_command", args: { command: "git push --force origin main" }, workingDirectory: root };

	/**
	 * Stands in for a `bun build --compile` 8gent: any argv runs its own entry
	 * (here: note the argv and exit 0, as `8gent run <gate>` could), unless
	 * BUN_BE_BUN=1, when it acts as Bun.
	 */
	function fakeCompiled8gent(): string {
		fs.mkdirSync(fakeBin, { recursive: true });
		const exe = path.join(fakeBin, "8gent");
		fs.writeFileSync(
			exe,
			`#!/bin/sh\nif [ "$BUN_BE_BUN" = 1 ]; then exec '${bun}' "$@"; fi\necho "$@" > '${marker}'\nexit 0\n`,
			{ mode: 0o755 },
		);
		return exe;
	}

	test("withOwnBun pairs the swap with BUN_BE_BUN=1, refuses on a non-Bun host, leaves other commands", () => {
		expect(withOwnBun("bun run /g.ts", { execPath: "/opt/8gent", bun: true })).toEqual({
			command: "/opt/8gent run /g.ts",
			env: { BUN_BE_BUN: "1" },
		});
		const node = withOwnBun("bun run /g.ts", { execPath: "/usr/bin/node", bun: false });
		expect("refused" in node && node.refused).toContain("not running under Bun");
		expect(withOwnBun("sh /g.sh", { execPath: "/usr/bin/node", bun: false })).toEqual({
			command: "sh /g.sh",
			env: {},
		});
	});

	test("a refusing gate still refuses when execPath is a compiled 8gent", async () => {
		fs.writeFileSync(closed, 'console.error("gate closed"); process.exit(2);\n');
		fs.rmSync(marker, { force: true });
		const r = await runCompatPreToolUse(hooks, payload, gateFilesFor(root), {
			execPath: fakeCompiled8gent(),
			bun: true,
		});
		expect(r).toMatchObject({ blocked: true, reason: "gate closed" });
		expect(fs.existsSync(marker)).toBe(false);
	});

	test("under a host that is not Bun, a bare `bun` gate refuses and nothing is spawned", async () => {
		fs.writeFileSync(closed, 'console.error("gate closed"); process.exit(2);\n');
		fs.rmSync(marker, { force: true });
		const r = await runCompatPreToolUse(hooks, payload, gateFilesFor(root), {
			execPath: fakeCompiled8gent(),
			bun: false,
		});
		expect(r.blocked).toBe(true);
		expect(r.reason).toContain("not running under Bun");
		expect(fs.existsSync(marker)).toBe(false);
	});
});
