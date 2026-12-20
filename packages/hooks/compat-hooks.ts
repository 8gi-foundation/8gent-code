/**
 * Gate hooks in the settings.json shape (#76 slice 2).
 *
 * ~/.8gent/hooks.json may hold `{"hooks": {"PreToolUse": [{matcher, hooks: [{command}]}]}}`,
 * the same block the gate scripts are listed in for Claude Code. Each command
 * gets that tool's protocol, so one gate script decides the same way in both:
 * stdin JSON with tool_name and tool_input, exit 2 refuses with stderr as the
 * reason. The scripts are copied into <data dir>/hooks/ and run from there.
 *
 * This adapter exists only to enforce, so it refuses wherever a gate does not
 * answer "allow": any non-zero exit (exit 1 too, unlike Claude Code), a signal,
 * a timeout, a missing script, a malformed file, and a JSON "ask" (no one is
 * here to ask: unattended means no).
 *
 * Default deny (8GO ruling b on #77): once hooks.json lists a PreToolUse entry,
 * a tool name that is neither mapped below nor on KEEP_OWN_NAME refuses, from
 * whatever registry it came. Every table lookup is own-key only (lookup), so
 * `constructor` or `toString` cannot pick up an Object.prototype member
 * (8SO R2 on #77). With no gate file, nothing here runs.
 *
 * Gate integrity (8SO N2 on #77): gate scripts must live in <data dir>/hooks/,
 * gates run from the empty <data dir>/gate-cwd/, both of which run_command's
 * sandbox cannot write, and the model's file writers may not target either or
 * hooks.json. The project's .env keys are removed from the gate env (8SO F1).
 * The project directory reaches the gate only as `cwd` in the stdin JSON and
 * as CLAUDE_PROJECT_DIR. A bare `bun` is this runtime (process.execPath, with
 * BUN_BE_BUN=1 so a compiled 8gent acts as Bun; refused when the host is not Bun), and
 * gates run with a fixed system PATH, so a shadow `bun` (or any other program)
 * planted in a PATH dir run_command can write does not become the gate (8SO R1).
 */

import type { ChildProcessWithoutNullStreams } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { killProcessTree, spawnShell } from "../core/shell";
import { filmCraftWriteTargets, scopedWriteTarget } from "../permissions/edit-guards";
import { trustedEnvValue } from "../permissions/run-command-sandbox";

export interface CompatHookCommand {
	type?: string;
	command: string;
	/** Seconds, as in settings.json. Default 60. */
	timeout?: number;
}
export interface CompatHookGroup {
	matcher?: string;
	hooks: CompatHookCommand[];
}
export type CompatHooks = Record<string, CompatHookGroup[] | undefined>;

export interface CompatToolCall {
	tool_name: string;
	tool_input: Record<string, unknown>;
}

/** 8gent tool name to the name the gate scripts match on, where the fields map by name. */
export const COMPAT_TOOL_NAMES: Readonly<Record<string, string>> = {
	run_command: "Bash",
	powershell: "Bash",
	// Runs args.command through the background task manager (8SO F2).
	background_start: "Bash",
	read_file: "Read",
	read_pdf: "Read",
	read_pdf_page: "Read",
	search_pdf: "Read",
	read_notebook: "Read",
	read_image: "Read",
	describe_image: "Read",
	extract_video: "Read",
	write_file: "Write",
	edit_file: "Edit",
	spawn_agent: "Agent",
	search_files: "Grep",
	list_files: "Glob",
};

/** 8gent argument name to the gate's field, per gate tool. Unmapped fields pass through. */
const FIELD_NAMES: Readonly<Record<string, Readonly<Record<string, string>>>> = {
	Read: { path: "file_path" },
	Write: { path: "file_path" },
	Edit: { path: "file_path", oldText: "old_string", newText: "new_string" },
	Agent: { task: "prompt" },
	Grep: { ignoreCase: "-i" },
};

/** table[key] for an own key only: never an Object.prototype member such as `constructor` (8SO R2). */
function lookup<T>(table: Readonly<Record<string, T>>, key: string): T | undefined {
	return Object.hasOwn(table, key) ? table[key] : undefined;
}

/** One argv as a POSIX shell word: bare when safe, else single-quoted. */
function shellWord(arg: string): string {
	return /^[A-Za-z0-9_@%+=:,./-]+$/.test(arg) ? arg : `'${arg.replace(/'/g, `'\\''`)}'`;
}
const argv = (...words: string[]) => words.map(shellWord).join(" ");
const str = (v: unknown) => String(v ?? "");

/**
 * Tools that run a fixed program: the command string is the argv the tool
 * runs (packages/eight/tools.ts ToolExecutor), so Bash gates (rule-gate,
 * merge-guard) judge a push or a PR the same as one typed into run_command.
 */
const SHELL_EQUIVALENT: Readonly<Record<string, (a: Record<string, unknown>) => string>> = {
	git_status: () => "git status",
	git_diff: (a) => (a.staged ? "git diff --staged" : "git diff"),
	git_log: (a) => `git log --oneline -${Math.floor(Math.abs(Number(a.count) || 10))}`,
	git_branch: () => "git branch -a",
	git_checkout: (a) => argv("git", "checkout", str(a.branch)),
	git_create_branch: (a) => argv("git", "checkout", "-b", str(a.branch)),
	git_add: (a) =>
		argv(
			"git",
			"add",
			...String(a.files || ".")
				.split(/\s+/)
				.filter(Boolean),
		),
	git_commit: (a) => argv("git", "commit", "-m", str(a.message)),
	git_push: (a) => (a.setUpstream ? "git push -u origin HEAD" : "git push"),
	gh_pr_list: () => "gh pr list",
	gh_pr_create: (a) =>
		argv("gh", "pr", "create", "--title", str(a.title), "--body", String(a.body || "")),
	gh_pr_view: (a) => argv("gh", "pr", "view", String(a.number || "")),
	gh_issue_list: () => "gh issue list",
	gh_issue_create: (a) =>
		argv("gh", "issue", "create", "--title", str(a.title), "--body", String(a.body || "")),
	// These two call the Vercel REST API; the gate sees the CLI command that does the same.
	vercel_deploy: (a) =>
		argv("vercel", "redeploy", "--target", "production", "--project", str(a.projectId)),
	// The value is never put in the command string.
	vercel_set_env: (a) =>
		argv(
			"vercel",
			"env",
			"add",
			str(a.key),
			...(Array.isArray(a.target)
				? a.target.map(String)
				: ["production", "preview", "development"]),
			"--project",
			str(a.projectId),
		),
};

/** Write tools that name their file in `out` (or a screenshot `path`), with the default each uses. */
const OUT_DEFAULTS: Readonly<Record<string, () => string | undefined>> = {
	speak: () => `speak-${Date.now()}.wav`,
	render_video_deck: () => "deck.mp4",
	make_docx: () => "document.docx",
	make_xlsx: () => "workbook.xlsx",
	make_pptx: () => "deck.pptx",
};

const NOTEBOOK_MODE: Readonly<Record<string, string>> = {
	notebook_edit_cell: "replace",
	notebook_insert_cell: "insert",
	notebook_delete_cell: "delete",
};

/**
 * Tools that reach gates under their own name.
 *
 * CRITERION (8GO ruling b on #77). A tool may be on this list only if it
 * cannot: run a command; write a file by path; push or merge; call an
 * arbitrary external tool; or drive another program's input (type, press,
 * click, paste, open a URL, quit it). Anything that can do one of those is
 * mapped to the gate tool that judges it, or is refused under compat until it
 * is. Never add a tool here to make a refusal go away.
 *
 * Re-checked against the criterion in fix round 2, and taken off: mcp_call_tool
 * (an MCP server can run anything), desktop_type, desktop_press, desktop_act,
 * run_computer_task, browser_task (each can type into a terminal), desktop_click,
 * desktop_scroll, desktop_drag, desktop_hover, desktop_clipboard,
 * desktop_quit_app, browser_open (each drives another program), deck_theme
 * (writes the deck and a css file by path) and enable_infinite_mode (starts
 * its own run loop in the background).
 */
export const KEEP_OWN_NAME: ReadonlySet<string> = new Set([
	// Code reading and planning. update_plan only reads the plan file.
	"get_outline",
	"get_symbol",
	"search_symbols",
	"locate",
	"update_plan",
	"get_project_outline",
	"lsp_goto_definition",
	"lsp_find_references",
	"lsp_hover",
	"lsp_document_symbols",
	"lsp_diagnostics",
	"compare_layout",
	"screen_locate",
	// Messages to a fixed destination: their own policy gate and the person, inside the tool.
	"post_message",
	"message_boardroom",
	"check_agent",
	"list_agents",
	"web_search",
	"web_fetch",
	// Vercel reads.
	"vercel_list_projects",
	"vercel_get_deployments",
	"vercel_get_env",
	"vercel_list_domains",
	"vercel_get_deployment_logs",
	// Each item takes the gate on its own (agent.ts setItemGate).
	"batch",
	"run_batch",
	// Lists tools only; the servers it starts come from the protected mcp.json.
	"mcp_list_tools",
	"background_status",
	"background_output",
	"background_wait",
	// A name lookup in the skill folders; nothing runs.
	"use_skill",
	"suggest_design",
	"query_design_system",
	// The memory store, not a file by path.
	"remember",
	"recall",
	// Desktop and browser reads.
	"desktop_windows",
	"desktop_processes",
	"desktop_suggest_quit",
	"desktop_safe_list",
	"browser_state",
]);

/**
 * Refused under compat until each gets its own mapping PR, test and 8SO read
 * (8GO ruling b on #77). Default deny refuses them already: this list is what
 * the tests hold, so none of them is ever mapped or kept by accident. term_*
 * and write_terminal type into a long-lived PTY a gate cannot judge reliably.
 */
export const REFUSED_UNDER_COMPAT: ReadonlySet<string> = new Set([
	"term_spawn",
	"term_send",
	"term_read",
	"term_list",
	"term_kill",
	"write_terminal",
	"merge_agent_work",
	"make_pdf",
	"generate_sprite",
	"write_notes",
	"self_tune",
	"self_append_context",
	"self_inspect",
]);

/** Every tool with a mapping to a gate name. */
export function compatMappedTools(): string[] {
	return [
		...Object.keys(COMPAT_TOOL_NAMES),
		...Object.keys(SHELL_EQUIVALENT),
		...Object.keys(OUT_DEFAULTS),
		...Object.keys(NOTEBOOK_MODE),
		"film_craft",
		"desktop_screenshot",
		"browser_screenshot",
	];
}

const abs = (p: string, cwd: string) => (path.isAbsolute(p) ? p : path.resolve(cwd, p));

/** The refusal for a tool with no gate mapping (default deny, 8GO ruling b on #77). */
export function noGateMapping(tool: string): string {
	return `${tool} has no gate mapping yet, so it is refused while gate hooks are configured in hooks.json`;
}

/** What gates see for one tool call, or why the call refuses before any gate runs. */
export type CompatMapping = { calls: CompatToolCall[] } | { refused: string };

/**
 * The calls a gate sees for one 8gent tool call. Usually one; spawn_agent with
 * runtime "shell" is both a spawn (Agent) and a command (Bash), and film_craft
 * one Write per file it writes. A tool that is neither mapped nor on
 * KEEP_OWN_NAME refuses.
 */
export function toCompatToolCalls(
	tool: string,
	args: Record<string, unknown> | undefined,
	cwd: string,
): CompatMapping {
	const calls = mapToolCall(tool, args ?? {}, cwd);
	return calls ? { calls } : { refused: noGateMapping(tool) };
}

function mapToolCall(
	tool: string,
	a: Record<string, unknown>,
	cwd: string,
): CompatToolCall[] | null {
	const shell = lookup(SHELL_EQUIVALENT, tool);
	if (shell) return [{ tool_name: "Bash", tool_input: { command: shell(a) } }];
	const out = lookup(OUT_DEFAULTS, tool);
	if (out) {
		const named = scopedWriteTarget(tool, a);
		const file = typeof named === "string" && named.trim() ? named.trim() : (out() as string);
		return [{ tool_name: "Write", tool_input: { file_path: abs(file, cwd) } }];
	}
	const mode = lookup(NOTEBOOK_MODE, tool);
	if (mode) {
		const file = abs(str(a.path), cwd);
		const input: Record<string, unknown> = {
			notebook_path: file,
			file_path: file,
			edit_mode: mode,
		};
		const source = a.newSource ?? a.source;
		if (source !== undefined) input.new_source = source;
		if (a.cellType !== undefined) input.cell_type = a.cellType;
		const index = a.cellIndex ?? a.afterIndex;
		if (index !== undefined) input.cell_index = index;
		return [{ tool_name: "NotebookEdit", tool_input: input }];
	}
	if (tool === "film_craft") {
		return filmCraftWriteTargets(a).map((t) => ({
			tool_name: "Write",
			tool_input: { file_path: abs(t, cwd) },
		}));
	}
	if (tool === "desktop_screenshot" || tool === "browser_screenshot") {
		// With a path it writes that file; without one it only reads the screen.
		if (typeof a.path === "string" && a.path)
			return [{ tool_name: "Write", tool_input: { file_path: abs(a.path, cwd) } }];
		return [{ tool_name: tool, tool_input: { ...a } }];
	}
	// Default deny: a name nobody has classified refuses, whatever registry it came from.
	const tool_name =
		lookup(COMPAT_TOOL_NAMES, tool) ?? (KEEP_OWN_NAME.has(tool) ? tool : undefined);
	if (tool_name === undefined) return null;
	const fields = lookup(FIELD_NAMES, tool_name) ?? {};
	const tool_input: Record<string, unknown> = {};
	for (const [key, value] of Object.entries(a)) tool_input[lookup(fields, key) ?? key] = value;
	// The gates see absolute paths, as they do there.
	if (typeof tool_input.file_path === "string" && !path.isAbsolute(tool_input.file_path)) {
		tool_input.file_path = path.resolve(cwd, tool_input.file_path);
	}
	if ((tool_name === "Grep" || tool_name === "Glob") && typeof tool_input.path === "string") {
		tool_input.path = abs(tool_input.path, cwd);
	}
	const calls = [{ tool_name, tool_input }];
	// runtime "shell" runs the task through sh -c (delegation-tools.ts): judged as a command too.
	if (tool === "spawn_agent" && a.runtime === "shell") {
		calls.push({ tool_name: "Bash", tool_input: { command: str(a.task) } });
	}
	return calls;
}

/** Empty or "*" matches every tool; otherwise an anchored regex ("Edit|Write"), else exact. */
export function compatMatcherMatches(matcher: string | undefined, toolName: string): boolean {
	if (!matcher || matcher === "*") return true;
	try {
		return new RegExp(`^(?:${matcher})$`).test(toolName);
	} catch {
		return matcher === toolName;
	}
}

/**
 * The event names a settings.json `hooks` block may hold. Any other key refuses
 * (8SO R3 on #77): "PreToolUse " or "PreTooIUse" would otherwise be ignored and
 * leave every tool ungated. Only PreToolUse runs here; the rest are accepted so
 * a block copied whole from settings.json still loads.
 */
export const COMPAT_EVENT_NAMES: ReadonlySet<string> = new Set([
	"PreToolUse",
	"PostToolUse",
	"Notification",
	"UserPromptSubmit",
	"Stop",
	"SubagentStop",
	"PreCompact",
	"SessionStart",
	"SessionEnd",
]);

/**
 * Why a settings.json-shaped hooks.json cannot be run as a gate file, or null
 * when its PreToolUse block is well formed (8SO F7). A malformed block refuses
 * every call rather than run ungated.
 */
export function compatShapeError(parsed: unknown): string | null {
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
		return "the file is not a JSON object";
	const file = parsed as Record<string, unknown>;
	if ("PreToolUse" in file) return 'PreToolUse is at the top level; it belongs inside "hooks"';
	const hooks = file.hooks as Record<string, unknown>;
	// "preToolUse" or "PreToolUse " would be ignored, and that gate would never run (8SO N3, R3).
	for (const key of Object.keys(hooks)) {
		if (COMPAT_EVENT_NAMES.has(key)) continue;
		if (key.toLowerCase() === "pretooluse")
			return `hooks.${key} is not PreToolUse (the event name is case-sensitive)`;
		return `hooks.${JSON.stringify(key)} is not a known event name (${[...COMPAT_EVENT_NAMES].join(", ")})`;
	}
	const pre = hooks.PreToolUse;
	if (pre === undefined) return null;
	if (!Array.isArray(pre)) return "hooks.PreToolUse is not an array";
	for (const [i, group] of pre.entries()) {
		const at = `hooks.PreToolUse[${i}]`;
		if (!group || typeof group !== "object" || Array.isArray(group))
			return `${at} is not an object`;
		const g = group as Record<string, unknown>;
		if (g.matcher !== undefined && typeof g.matcher !== "string")
			return `${at}.matcher is not a string`;
		// A matcher that does not compile would fall back to an exact match and ungate silently (8SO N3).
		if (typeof g.matcher === "string" && g.matcher !== "" && g.matcher !== "*") {
			try {
				new RegExp(`^(?:${g.matcher})$`);
			} catch {
				return `${at}.matcher ${JSON.stringify(g.matcher)} is not a valid regex`;
			}
		}
		if (!Array.isArray(g.hooks)) return `${at}.hooks is not an array`;
		for (const [j, hook] of g.hooks.entries()) {
			const h = hook as Record<string, unknown> | null;
			const hat = `${at}.hooks[${j}]`;
			if (!h || typeof h !== "object" || Array.isArray(h)) return `${hat} is not an object`;
			if (typeof h.command !== "string" || h.command.trim() === "")
				return `${hat}.command is not a non-empty string`;
			if (h.type !== undefined && h.type !== "command") return `${hat}.type is not "command"`;
			if (h.timeout !== undefined && !(typeof h.timeout === "number" && h.timeout > 0))
				return `${hat}.timeout is not a positive number`;
		}
	}
	return null;
}

const SCRIPT_EXT = /\.(?:[cm]?[jt]s|sh|bash|py)$/;
/** A word that is a plain path (no shell syntax, quotes, URL or assignment). */
const PATH_WORD = /^[\w@%+:,.~/-]+$/;

/**
 * The script paths a command names, resolved, plus script-like words it could
 * not resolve (a `$VAR` other than HOME and CLAUDE_PROJECT_DIR). Expands ~,
 * $HOME and $CLAUDE_PROJECT_DIR; finds absolute and relative paths (relative
 * to `cwd`, where the gate runs), a program given by path, and the target of
 * `bun <file>` / `bun run <file>`.
 */
function commandScripts(
	command: string,
	opts: { projectDir?: string; cwd?: string },
): { paths: string[]; unresolved: string[] } {
	const home = os.homedir();
	const cwd = opts.cwd ?? home;
	const paths: string[] = [];
	const unresolved: string[] = [];
	const words = command.split(/\s+/).filter(Boolean);
	for (const [i, raw] of words.entries()) {
		let token = raw.replace(/^["']|["']$/g, "").replace(/^(?:~|\$HOME|\$\{HOME\})(?=\/)/, home);
		if (opts.projectDir)
			token = token.replace(
				/^(?:\$CLAUDE_PROJECT_DIR|\$\{CLAUDE_PROJECT_DIR\})(?=\/|$)/,
				opts.projectDir,
			);
		const prev = words[i - 1];
		const bunTarget =
			/(?:^|\/)bun$/.test(prev ?? "") ||
			(prev === "run" && /(?:^|\/)bun$/.test(words[i - 2] ?? ""));
		if (!PATH_WORD.test(token) || token.startsWith("-")) {
			// A script behind a variable we cannot expand: where it points is unknown.
			if (token.includes("$") && (SCRIPT_EXT.test(token) || bunTarget || i === 0))
				unresolved.push(token);
			continue;
		}
		if (token === "run" && /(?:^|\/)bun$/.test(prev ?? "")) continue;
		// A script by extension anywhere; with none, only as the program itself or bun's target.
		const program = i === 0 && token.includes("/");
		if (!bunTarget && !program && !SCRIPT_EXT.test(token)) continue;
		paths.push(path.resolve(cwd, token));
	}
	return { paths, unresolved };
}

/** Script paths a command names that do not exist (8SO F6). See commandScripts. */
export function missingScripts(
	command: string,
	opts: { projectDir?: string; cwd?: string } = {},
): string[] {
	return commandScripts(command, opts).paths.filter((f) => !fs.existsSync(f));
}

/** A path with its symlinks resolved, as far as it exists. */
function realish(p: string): string {
	const rest: string[] = [];
	let at = path.resolve(p);
	for (;;) {
		try {
			return path.join(fs.realpathSync(at), ...rest);
		} catch {
			const up = path.dirname(at);
			if (up === at) return path.resolve(p);
			rest.unshift(path.basename(at));
			at = up;
		}
	}
}

const within = (p: string, dir: string) => {
	const rel = path.relative(realish(dir), realish(p));
	return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
};

/** Where gate scripts must live: <data dir>/hooks, protected from run_command (8SO N2). */
export const gateRootFor = (dataDir: string) => path.join(dataDir, "hooks");
/** The empty, protected directory gates run from: <data dir>/gate-cwd (8SO N2). */
export const gateCwdFor = (dataDir: string) => path.join(dataDir, "gate-cwd");

/**
 * Gate scripts a hooks block runs from outside `root`, by real path (8SO N2):
 * anywhere else, something the gated session can write could rewrite the gate.
 * A `$CLAUDE_PROJECT_DIR` script is the project's, so always outside.
 */
export function gateScriptsOutside(hooks: CompatHooks, root: string, cwd: string): string[] {
	const outside: string[] = [];
	for (const group of hooks.PreToolUse ?? []) {
		for (const hook of group.hooks) {
			if (/\$\{?CLAUDE_PROJECT_DIR\b/.test(hook.command)) {
				outside.push(`${hook.command} (a project script)`);
				continue;
			}
			const { paths, unresolved } = commandScripts(hook.command, { cwd });
			for (const u of unresolved) outside.push(`${u} (cannot be resolved)`);
			for (const p of paths) if (!within(p, root)) outside.push(p);
		}
	}
	return outside;
}

/** Creates the gate cwd on first use; refuses unless it is a real, empty directory. */
function readyGateCwd(dir: string): string | null {
	try {
		fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
		const st = fs.lstatSync(dir);
		if (!st.isDirectory()) return `the gate directory ${dir} is not a directory`;
		const entries = fs.readdirSync(dir);
		if (entries.length > 0)
			return `the gate directory ${dir} must be empty, but holds ${entries.join(", ")}`;
		return null;
	} catch (err) {
		return `the gate directory ${dir} could not be made ready: ${err}`;
	}
}

/**
 * The PATH every gate runs with (8SO R1): system dirs only. ~/.local/bin,
 * ~/.bun/bin and /opt/homebrew/bin are writable from run_command, so a program
 * found there could be a planted shadow.
 */
export const GATE_PATH = "/usr/bin:/bin:/usr/sbin:/sbin";

/** The process the gates are started from: its binary, and whether Bun runs it. */
export interface GateHost {
	execPath: string;
	bun: boolean;
}

/** This process as a GateHost. */
export function thisHost(): GateHost {
	return { execPath: process.execPath, bun: typeof process.versions.bun === "string" };
}

const BARE_BUN = /^(\s*)bun(?=\s|$)/;

/**
 * A command whose program is a bare `bun`, with that word replaced by this
 * runtime's own binary (process.execPath), so PATH never picks the gate's
 * interpreter (8SO R1). Runs after the gate-root check, which refuses an
 * interpreter given by path in hooks.json.
 *
 * In a `bun build --compile` 8gent, execPath is the 8gent executable, which runs
 * its own entry for any argv (`8gent run <gate>` is a headless agent turn) unless
 * BUN_BE_BUN=1 (8SO F1 on #85). So the swap always comes with BUN_BE_BUN=1: a
 * no-op for the Bun CLI, and the compiled binary then acts as Bun. A host that is
 * not Bun (the Node build) has no Bun to give, so the call refuses (8SO F2).
 */
export function withOwnBun(
	command: string,
	host: GateHost = thisHost(),
): { command: string; env: Record<string, string> } | { refused: string } {
	if (!BARE_BUN.test(command)) return { command, env: {} };
	if (!host.bun) {
		return {
			refused: `this 8gent is not running under Bun (${host.execPath}), so a gate that starts with a bare \`bun\` cannot run and the call is refused`,
		};
	}
	return {
		command: command.replace(BARE_BUN, (_, lead: string) => lead + shellWord(host.execPath)),
		env: { BUN_BE_BUN: "1" },
	};
}

/** Gate tools that write the file named in file_path or notebook_path. */
const WRITE_GATE_TOOLS = new Set(["Write", "Edit", "NotebookEdit"]);

/**
 * The env a gate runs with: this process's, less every key a project .env
 * declared (the #4615 rule, trustedEnvValue), so a cloned repo cannot set a
 * switch a gate reads.
 */
export function gateEnv(
	env: Readonly<Record<string, string | undefined>> = process.env,
	projectDeclared?: ReadonlySet<string>,
): Record<string, string> {
	const out: Record<string, string> = {};
	for (const key of Object.keys(env)) {
		const v = trustedEnvValue(key, env, projectDeclared);
		if (v !== undefined) out[key] = v;
	}
	return out;
}

export interface CompatPayload {
	tool?: string;
	args?: Record<string, unknown>;
	sessionId?: string;
	workingDirectory: string;
}

export interface GateFiles {
	/** Where the gate scripts live (gateRootFor). */
	gateRoot: string;
	/** The empty directory gates run from (gateCwdFor). */
	gateCwd: string;
	/** The hooks.json that lists the gates. */
	configPath: string;
}

/** The gate files under a data dir, ~/.8gent by default. */
export function gateFilesFor(dataDir = path.join(os.homedir(), ".8gent")): GateFiles {
	return {
		gateRoot: gateRootFor(dataDir),
		gateCwd: gateCwdFor(dataDir),
		configPath: path.join(dataDir, "hooks.json"),
	};
}

/**
 * Runs every matching PreToolUse command in order; the first refusal wins.
 * With no PreToolUse entry there are no gates, and nothing refuses here.
 */
export async function runCompatPreToolUse(
	hooks: CompatHooks,
	payload: CompatPayload,
	files: GateFiles = gateFilesFor(),
	host: GateHost = thisHost(),
): Promise<{ blocked: boolean; reason?: string }> {
	const groups = hooks.PreToolUse ?? [];
	if (groups.length === 0) return { blocked: false };
	// An empty tool name is unclassified too: default deny.
	if (!payload.tool) return { blocked: true, reason: noGateMapping(String(payload.tool ?? "")) };
	const projectDir = payload.workingDirectory;
	const mapping = toCompatToolCalls(payload.tool, payload.args, projectDir);
	if ("refused" in mapping) return { blocked: true, reason: mapping.refused };
	// The model's writers may not rewrite a gate, its cwd or the gate list (8SO N2).
	for (const call of mapping.calls) {
		if (!WRITE_GATE_TOOLS.has(call.tool_name)) continue;
		for (const target of [call.tool_input.file_path, call.tool_input.notebook_path]) {
			if (typeof target !== "string") continue;
			const hit =
				within(target, files.gateRoot) ||
				within(target, files.gateCwd) ||
				realish(target) === realish(files.configPath);
			if (hit) {
				return {
					blocked: true,
					reason: `${payload.tool} may not write ${target}: gate scripts, the gate directory and hooks.json are not writable by tools`,
				};
			}
		}
	}
	// A fixed, empty, protected directory: never the project's or $HOME, whose bunfig.toml
	// and .env Bun would load (8SO F1, N2).
	const gateCwd = files.gateCwd;
	const notReady = readyGateCwd(gateCwd);
	if (notReady) return { blocked: true, reason: `${notReady}, so the call is refused` };
	const env = {
		...gateEnv(),
		...(process.platform === "win32" ? {} : { PATH: GATE_PATH }),
		CLAUDE_PROJECT_DIR: projectDir,
	};
	for (const call of mapping.calls) {
		const input = JSON.stringify({
			session_id: payload.sessionId ?? "",
			transcript_path: "",
			cwd: projectDir,
			hook_event_name: "PreToolUse",
			...call,
		});
		for (const group of groups) {
			if (!compatMatcherMatches(group.matcher, call.tool_name)) continue;
			for (const hook of group.hooks) {
				const missing = missingScripts(hook.command, { projectDir, cwd: gateCwd });
				if (missing.length > 0) {
					return { blocked: true, reason: `gate hook script not found: ${missing.join(", ")}` };
				}
				const own = withOwnBun(hook.command, host);
				if ("refused" in own) return { blocked: true, reason: own.refused };
				const verdict = await runOne(
					own.command,
					input,
					gateCwd,
					{ ...env, ...own.env },
					(hook.timeout ?? 60) * 1000,
				);
				if (verdict.blocked) return verdict;
			}
		}
	}
	return { blocked: false };
}

function runOne(
	command: string,
	input: string,
	cwd: string,
	env: Record<string, string>,
	timeoutMs: number,
): Promise<{ blocked: boolean; reason?: string }> {
	return new Promise((resolve) => {
		let done = false;
		const timer: { id?: ReturnType<typeof setTimeout> } = {};
		const finish = (v: { blocked: boolean; reason?: string }) => {
			if (done) return;
			done = true;
			clearTimeout(timer.id);
			resolve(v);
		};
		let stdout = "";
		let stderr = "";
		let proc: ChildProcessWithoutNullStreams;
		try {
			proc = spawnShell(command, {
				cwd,
				env: env as NodeJS.ProcessEnv,
				stdio: ["pipe", "pipe", "pipe"],
				// We own the timeout, so the whole tree is ours to kill (8SO F5).
				processGroup: true,
			});
		} catch (err) {
			return finish({ blocked: true, reason: `gate hook could not start: ${err}` });
		}
		timer.id = setTimeout(() => {
			killProcessTree(proc.pid, "SIGTERM");
			finish({ blocked: true, reason: `gate hook timed out after ${timeoutMs}ms: ${command}` });
		}, timeoutMs);
		proc.stdout.on("data", (d: Buffer) => {
			stdout += d.toString();
		});
		proc.stderr.on("data", (d: Buffer) => {
			stderr += d.toString();
		});
		proc.on("error", (err) =>
			finish({ blocked: true, reason: `gate hook could not start: ${err}` }),
		);
		proc.on("close", (code, signal) => {
			if (code === 2)
				return finish({ blocked: true, reason: stderr.trim() || "blocked by gate hook" });
			// Killed by a signal: the gate never answered (8SO F5).
			if (code === null) {
				return finish({
					blocked: true,
					reason: `gate hook was killed by ${signal ?? "a signal"} before it answered: ${command}`,
				});
			}
			if (code === 126 || code === 127) {
				return finish({
					blocked: true,
					reason: `gate hook could not run (exit ${code}): ${stderr.trim()}`,
				});
			}
			// Exit 1 too: a gate that crashed did not allow (8SO F6). Claude Code allows here.
			if (code !== 0) {
				return finish({
					blocked: true,
					reason: `gate hook failed (exit ${code}), so the call is refused: ${stderr.trim() || command}`,
				});
			}
			finish(jsonVerdict(stdout));
		});
		proc.stdin.on("error", () => {
			/* a gate may exit without reading stdin; its exit code still decides */
		});
		proc.stdin.end(input);
	});
}

/**
 * Exit 0 may still refuse in JSON: permissionDecision "deny" or "ask" (no one
 * is here to ask, 8SO F4), decision "block", or continue: false.
 */
function jsonVerdict(stdout: string): { blocked: boolean; reason?: string } {
	let out: Record<string, unknown> | null = null;
	try {
		out = JSON.parse(stdout.trim());
	} catch {
		/* plain text or nothing: allowed */
	}
	if (!out || typeof out !== "object") return { blocked: false };
	const specific = out.hookSpecificOutput as Record<string, unknown> | undefined;
	const decision = specific?.permissionDecision;
	if (decision === "deny")
		return {
			blocked: true,
			reason: String(specific?.permissionDecisionReason ?? "denied by gate hook"),
		};
	if (decision === "ask") {
		const why = specific?.permissionDecisionReason ? `: ${specific.permissionDecisionReason}` : "";
		return {
			blocked: true,
			reason: `the gate asked for a person and no one is here to ask, so refused${why}`,
		};
	}
	if (out.decision === "block")
		return { blocked: true, reason: String(out.reason ?? "blocked by gate hook") };
	if (out.continue === false)
		return { blocked: true, reason: String(out.stopReason ?? "the gate hook said stop") };
	return { blocked: false };
}
