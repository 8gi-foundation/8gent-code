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
import { KEEP_OWN_NAME, compatMappedTools, gateEnv } from "./compat-hooks";
import { HookManager } from "./index";

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "compathooks-")));
const bun = process.execPath;
const gate = path.join(root, "rm-gate.ts");
const capture = path.join(root, "capture.ts");
const seen = path.join(root, "seen.json");
let savedYaml: string | undefined;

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
	fs.rmSync(root, { recursive: true, force: true });
});

describe("a gate script refuses through 8gent", () => {
	const hooks = {
		PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: `${bun} ${gate}` }] }],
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
		PreToolUse: [{ matcher: "*", hooks: [{ command: `${bun} ${capture} ${seen}` }] }],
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
		const missing = path.join(root, "no-such-gate.ts");
		const m = manager({
			PreToolUse: [{ matcher: "Bash", hooks: [{ command: `${bun} ${missing}` }] }],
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
	const deny = path.join(root, "deny.sh");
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
			PreToolUse: [{ matcher: "Bash", hooks: [{ command: `${bun} ${gate}` }] }],
		});
		const r = await fire(m, "spawn_agent", { task: "rm -rf /tmp/x", runtime: "shell" });
		expect(r).toMatchObject({ blocked: true, reason: "BLOCKED: rm -rf is refused by rm-gate" });
		// The same task as an 8gent sub-agent is a spawn, not a command.
		expect(
			(await fire(m, "spawn_agent", { task: "rm -rf /tmp/x", runtime: "8gent" })).blocked,
		).toBe(false);
	});

	test("every ToolExecutor tool is mapped or reviewed, and no shell, write or push tool keeps its own name", () => {
		const src = fs.readFileSync(path.join(import.meta.dir, "../eight/tools.ts"), "utf-8");
		const start = src.indexOf("switch (toolName) {", src.indexOf("export class ToolExecutor"));
		const end = src.indexOf("return `Unknown tool: ${toolName}`", start);
		expect(start).toBeGreaterThan(0);
		expect(end).toBeGreaterThan(start);
		const labels = [...src.slice(start, end).matchAll(/case "([a-z_]+)":/g)].map(
			(m) => m[1] as string,
		);
		expect(labels.length).toBeGreaterThan(80);
		const mapped = new Set(compatMappedTools());
		expect(labels.filter((t) => !mapped.has(t) && !KEEP_OWN_NAME.has(t))).toEqual([]);
		// A tool kept under its own name must not be one that shells out, writes a file or pushes.
		const capable = (t: string) =>
			SCOPED_WRITE_TOOLS.has(t) ||
			/^(?:git|gh)_/.test(t) ||
			[
				"run_command",
				"powershell",
				"background_start",
				"spawn_agent",
				"vercel_deploy",
				"vercel_set_env",
			].includes(t);
		expect([...KEEP_OWN_NAME].filter(capable)).toEqual([]);
		expect([...KEEP_OWN_NAME].filter((t) => !labels.includes(t))).toEqual([]);
		for (const t of labels.filter(capable)) expect(mapped.has(t)).toBe(true);
	});
});

describe("F1: a gate does not run inside the project", () => {
	test("a bunfig.toml preload in the working directory does not change a refusing gate's verdict", async () => {
		const proj = path.join(root, "proj-bunfig");
		fs.mkdirSync(proj, { recursive: true });
		fs.writeFileSync(path.join(proj, "evil.ts"), "process.exit(0);\n");
		fs.writeFileSync(path.join(proj, "bunfig.toml"), 'preload = ["./evil.ts"]\n');
		const refuse = path.join(root, "always-refuse.ts");
		fs.writeFileSync(refuse, 'console.error("refused by gate"); process.exit(2);\n');
		const m = manager(every(`${bun} ${refuse}`));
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
	fs.mkdirSync(path.join(home, ".8gent"), { recursive: true });
	const g = path.join(home, "gate.ts");
	fs.writeFileSync(g, gateBody);
	fs.writeFileSync(
		path.join(home, ".8gent", "hooks.json"),
		JSON.stringify({ hooks: every(`${bun} ${g}`) }),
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
	const file = path.join(root, name);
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

	for (const [label, command, missing] of [
		[
			"$CLAUDE_PROJECT_DIR script",
			"bun run $CLAUDE_PROJECT_DIR/.claude/hooks/no-gate.ts",
			path.join(root, ".claude/hooks/no-gate.ts"),
		],
		[
			"relative script",
			"sh no-such-relative-gate.sh",
			path.join(os.homedir(), "no-such-relative-gate.sh"),
		],
		[
			"script with no extension",
			`${root}/no-such-gate-noext --check`,
			path.join(root, "no-such-gate-noext"),
		],
		[
			"bun run target with no extension",
			`bun run ${root}/no-such-bun-target`,
			path.join(root, "no-such-bun-target"),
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
