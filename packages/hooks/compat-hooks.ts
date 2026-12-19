/**
 * Gate hooks in the settings.json shape (#76 slice 2).
 *
 * ~/.8gent/hooks.json may hold `{"hooks": {"PreToolUse": [{matcher, hooks: [{command}]}]}}`,
 * the same block the gate scripts are listed in for Claude Code. Each command
 * gets that tool's protocol, so one gate script decides the same way in both:
 * stdin JSON with tool_name and tool_input, exit 2 refuses with stderr as the
 * reason. The scripts are called, never copied.
 *
 * This adapter exists only to enforce, so it refuses wherever a gate does not
 * answer "allow": any non-zero exit (exit 1 too, unlike Claude Code), a signal,
 * a timeout, a missing script, a malformed file, and a JSON "ask" (no one is
 * here to ask: unattended means no).
 *
 * Gates run from the home directory with the project's .env keys removed, so
 * nothing in the project (bunfig.toml preload, .env) runs before or inside a
 * gate (8SO F1 on #77). The project directory reaches the gate only as `cwd`
 * in the stdin JSON and as CLAUDE_PROJECT_DIR.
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
 * Tools reviewed and left under their own name: they run no shell command,
 * write no file by path and push nothing, or are gated another way. A tool in
 * the ToolExecutor switch that is in neither this list nor a mapping fails
 * compat-hooks.test.ts, so a new tool cannot skip the gates silently.
 */
export const KEEP_OWN_NAME: ReadonlySet<string> = new Set([
	// Code reading and planning.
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
	// Messages: their own policy gate and the person, inside the tool.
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
	// MCP names wait for an MCP gate (8SO F9).
	"mcp_list_tools",
	"mcp_call_tool",
	"background_status",
	"background_output",
	"background_wait",
	"use_skill",
	"suggest_design",
	"deck_theme",
	"query_design_system",
	"enable_infinite_mode",
	"remember",
	"recall",
	// Desktop and browser control: no Bash or Write equivalent a gate could judge.
	"desktop_click",
	"desktop_type",
	"desktop_press",
	"desktop_scroll",
	"desktop_drag",
	"desktop_hover",
	"desktop_windows",
	"desktop_clipboard",
	"desktop_processes",
	"desktop_quit_app",
	"desktop_suggest_quit",
	"desktop_safe_list",
	"run_computer_task",
	"desktop_act",
	"browser_open",
	"browser_state",
	"browser_task",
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

/**
 * The calls a gate sees for one 8gent tool call. Usually one; spawn_agent with
 * runtime "shell" is both a spawn (Agent) and a command (Bash), and film_craft
 * one Write per file it writes. Unknown tools keep their own name.
 */
export function toCompatToolCalls(
	tool: string,
	args: Record<string, unknown> | undefined,
	cwd: string,
): CompatToolCall[] {
	const a = args ?? {};
	const shell = SHELL_EQUIVALENT[tool];
	if (shell) return [{ tool_name: "Bash", tool_input: { command: shell(a) } }];
	const out = OUT_DEFAULTS[tool];
	if (out) {
		const named = scopedWriteTarget(tool, a);
		const file = typeof named === "string" && named.trim() ? named.trim() : (out() as string);
		return [{ tool_name: "Write", tool_input: { file_path: abs(file, cwd) } }];
	}
	const mode = NOTEBOOK_MODE[tool];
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
	if (
		(tool === "desktop_screenshot" || tool === "browser_screenshot") &&
		typeof a.path === "string" &&
		a.path
	) {
		return [{ tool_name: "Write", tool_input: { file_path: abs(a.path, cwd) } }];
	}
	const tool_name = COMPAT_TOOL_NAMES[tool] ?? tool;
	const fields = FIELD_NAMES[tool_name] ?? {};
	const tool_input: Record<string, unknown> = {};
	for (const [key, value] of Object.entries(a)) tool_input[fields[key] ?? key] = value;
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

/** The first call a gate sees for a tool call (see toCompatToolCalls). */
export function toCompatToolCall(
	tool: string,
	args: Record<string, unknown> | undefined,
	cwd: string,
): CompatToolCall {
	return toCompatToolCalls(tool, args, cwd)[0] ?? { tool_name: tool, tool_input: {} };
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
 * Script paths a command names that do not exist (8SO F6). Expands ~, $HOME and
 * $CLAUDE_PROJECT_DIR; checks absolute and relative paths (relative to `cwd`,
 * where the gate runs), scripts with no extension, and the target of
 * `bun <file>` / `bun run <file>`.
 */
export function missingScripts(
	command: string,
	opts: { projectDir?: string; cwd?: string } = {},
): string[] {
	const home = os.homedir();
	const cwd = opts.cwd ?? home;
	const missing: string[] = [];
	const words = command.split(/\s+/).filter(Boolean);
	for (const [i, raw] of words.entries()) {
		let token = raw.replace(/^["']|["']$/g, "").replace(/^(?:~|\$HOME|\$\{HOME\})(?=\/)/, home);
		if (opts.projectDir)
			token = token.replace(
				/^(?:\$CLAUDE_PROJECT_DIR|\$\{CLAUDE_PROJECT_DIR\})(?=\/|$)/,
				opts.projectDir,
			);
		if (!PATH_WORD.test(token) || token.startsWith("-")) continue;
		const prev = words[i - 1];
		if (token === "run" && /(?:^|\/)bun$/.test(prev ?? "")) continue;
		const bunTarget =
			/(?:^|\/)bun$/.test(prev ?? "") ||
			(prev === "run" && /(?:^|\/)bun$/.test(words[i - 2] ?? ""));
		// A script by extension anywhere; with none, only as the program itself or bun's target.
		const program = i === 0 && token.includes("/");
		if (!bunTarget && !program && !SCRIPT_EXT.test(token)) continue;
		const file = path.resolve(cwd, token);
		if (!fs.existsSync(file)) missing.push(file);
	}
	return missing;
}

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

/** Runs every matching PreToolUse command in order; the first refusal wins. */
export async function runCompatPreToolUse(
	hooks: CompatHooks,
	payload: CompatPayload,
	opts: { gateCwd?: string } = {},
): Promise<{ blocked: boolean; reason?: string }> {
	if (!payload.tool) return { blocked: false };
	const projectDir = payload.workingDirectory;
	// A fixed, trusted directory: never the project's, whose bunfig.toml and .env Bun would load.
	const gateCwd = opts.gateCwd ?? os.homedir();
	const env = { ...gateEnv(), CLAUDE_PROJECT_DIR: projectDir };
	for (const call of toCompatToolCalls(payload.tool, payload.args, projectDir)) {
		const input = JSON.stringify({
			session_id: payload.sessionId ?? "",
			transcript_path: "",
			cwd: projectDir,
			hook_event_name: "PreToolUse",
			...call,
		});
		for (const group of hooks.PreToolUse ?? []) {
			if (!compatMatcherMatches(group.matcher, call.tool_name)) continue;
			for (const hook of group.hooks) {
				const missing = missingScripts(hook.command, { projectDir, cwd: gateCwd });
				if (missing.length > 0) {
					return { blocked: true, reason: `gate hook script not found: ${missing.join(", ")}` };
				}
				const verdict = await runOne(
					hook.command,
					input,
					gateCwd,
					env,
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
