/**
 * Gate hooks in the settings.json shape (#76 slice 2), driven through the
 * production call: HookManager.fire("PreToolUse", {tool, args, sessionId,
 * workingDirectory}), the payload agent.ts refuseByModeAndHooks sends.
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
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

const fire = (m: HookManager, tool: string, args: Record<string, unknown>) =>
	m.fire("PreToolUse", { tool, args, sessionId: "s1", workingDirectory: root });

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
		["git_status", { short: true }, "git_status", { short: true }],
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
