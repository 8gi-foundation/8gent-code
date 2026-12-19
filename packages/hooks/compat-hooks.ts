/**
 * Gate hooks in the settings.json shape (#76 slice 2).
 *
 * ~/.8gent/hooks.json may hold `{"hooks": {"PreToolUse": [{matcher, hooks: [{command}]}]}}`,
 * the same block the gate scripts are listed in for Claude Code. Each command
 * gets that tool's protocol, so one gate script decides the same way in both:
 * stdin JSON with tool_name and tool_input, exit 2 refuses with stderr as the
 * reason. The scripts are called, never copied.
 *
 * Fails closed where a gate cannot answer: a missing script, a command that
 * cannot start (exit 126/127), a timeout. Other non-zero exits allow, as there.
 */

import type { ChildProcessWithoutNullStreams } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { killProcessTree, spawnShell } from "../core/shell";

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

/** 8gent tool name to the name the gate scripts match on. Unknown tools keep their own. */
export const COMPAT_TOOL_NAMES: Readonly<Record<string, string>> = {
	run_command: "Bash",
	powershell: "Bash",
	read_file: "Read",
	write_file: "Write",
	edit_file: "Edit",
	spawn_agent: "Agent",
};

/** 8gent argument name to the gate's field, per tool. Unmapped fields pass through. */
const FIELD_NAMES: Readonly<Record<string, Readonly<Record<string, string>>>> = {
	Read: { path: "file_path" },
	Write: { path: "file_path" },
	Edit: { path: "file_path", oldText: "old_string", newText: "new_string" },
	Agent: { task: "prompt" },
};

export function toCompatToolCall(
	tool: string,
	args: Record<string, unknown> | undefined,
	cwd: string,
): { tool_name: string; tool_input: Record<string, unknown> } {
	const tool_name = COMPAT_TOOL_NAMES[tool] ?? tool;
	const fields = FIELD_NAMES[tool_name] ?? {};
	const tool_input: Record<string, unknown> = {};
	for (const [key, value] of Object.entries(args ?? {})) tool_input[fields[key] ?? key] = value;
	// The gates see absolute paths, as they do there.
	if (typeof tool_input.file_path === "string" && !path.isAbsolute(tool_input.file_path)) {
		tool_input.file_path = path.resolve(cwd, tool_input.file_path);
	}
	return { tool_name, tool_input };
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

const SCRIPT_EXT = /\.(?:[cm]?[jt]s|sh|bash|py)$/;

/** Script paths a command names (absolute, ~/ or $HOME/) that do not exist. */
export function missingScripts(command: string): string[] {
	const home = os.homedir();
	const missing: string[] = [];
	for (const raw of command.split(/\s+/)) {
		const token = raw.replace(/^["']|["']$/g, "").replace(/^(?:~|\$HOME|\$\{HOME\})(?=\/)/, home);
		if (path.isAbsolute(token) && SCRIPT_EXT.test(token) && !fs.existsSync(token)) {
			missing.push(token);
		}
	}
	return missing;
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
): Promise<{ blocked: boolean; reason?: string }> {
	if (!payload.tool) return { blocked: false };
	const cwd = payload.workingDirectory;
	const call = toCompatToolCall(payload.tool, payload.args, cwd);
	const input = JSON.stringify({
		session_id: payload.sessionId ?? "",
		transcript_path: "",
		cwd,
		hook_event_name: "PreToolUse",
		...call,
	});
	for (const group of hooks.PreToolUse ?? []) {
		if (!compatMatcherMatches(group.matcher, call.tool_name)) continue;
		for (const hook of group.hooks ?? []) {
			if (!hook?.command) continue;
			const missing = missingScripts(hook.command);
			if (missing.length > 0) {
				return { blocked: true, reason: `gate hook script not found: ${missing.join(", ")}` };
			}
			const verdict = await runOne(hook.command, input, cwd, (hook.timeout ?? 60) * 1000);
			if (verdict.blocked) return verdict;
		}
	}
	return { blocked: false };
}

function runOne(
	command: string,
	input: string,
	cwd: string,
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
				env: { ...process.env, CLAUDE_PROJECT_DIR: cwd },
				stdio: ["pipe", "pipe", "pipe"],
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
		proc.on("close", (code) => {
			if (code === 2)
				return finish({ blocked: true, reason: stderr.trim() || "blocked by gate hook" });
			if (code === 126 || code === 127) {
				return finish({
					blocked: true,
					reason: `gate hook could not run (exit ${code}): ${stderr.trim()}`,
				});
			}
			if (code !== 0) {
				console.warn(
					`[hooks] gate hook exited ${code}, allowed as a non-blocking error: ${command}`,
				);
				return finish({ blocked: false });
			}
			finish(jsonVerdict(stdout));
		});
		proc.stdin.on("error", () => {
			/* a gate may exit without reading stdin; its exit code still decides */
		});
		proc.stdin.end(input);
	});
}

/** Exit 0 may still refuse in JSON: permissionDecision "deny" or decision "block". */
function jsonVerdict(stdout: string): { blocked: boolean; reason?: string } {
	try {
		const out = JSON.parse(stdout.trim());
		const specific = out?.hookSpecificOutput;
		if (specific?.permissionDecision === "deny") {
			return {
				blocked: true,
				reason: String(specific.permissionDecisionReason ?? "denied by gate hook"),
			};
		}
		if (out?.decision === "block")
			return { blocked: true, reason: String(out.reason ?? "blocked by gate hook") };
	} catch {
		/* plain text or nothing: allowed */
	}
	return { blocked: false };
}
