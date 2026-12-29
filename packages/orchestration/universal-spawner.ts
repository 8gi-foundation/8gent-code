/**
 * Universal CLI Agent Spawner
 *
 * Spawns background agents using different runtimes:
 * - "8gent": spawns an internal 8gent Agent instance (default)
 * - "claude": spawns `claude --print --dangerously-skip-permissions "<task>"` as a subprocess
 * - "shell": spawns `sh -c "<task>"` for simple commands
 */

import { type ChildProcess, spawn } from "node:child_process";
import { outsideEnv, ownProgram } from "../core/outside-project";
import { newModelId } from "../core/model-id";
import { killProcessTree, shellInvocation } from "../core/shell";
import { buildChildEnv, envPassList, runCommandEnv } from "../eight/harness/child-env";
import { type SandboxedCommand, sandboxedCommand } from "../permissions/sandboxed-command";

// ============================================
// Types
// ============================================

export type AgentRuntime = "8gent" | "claude" | "shell";

export interface CLIAgentOptions {
	workingDirectory?: string;
	timeout?: number; // ms, default 5 minutes
	model?: string; // only used for 8gent runtime
	env?: Record<string, string>;
	/** Shell runtime: a person said yes to this command on a card. */
	approved?: boolean;
}

export interface CLIAgentResult {
	runtime: AgentRuntime;
	exitCode: number | null;
	stdout: string;
	stderr: string;
	timedOut: boolean;
	durationMs: number;
	workingDirectory: string;
}

export interface RunningCLIAgent {
	id: string;
	runtime: AgentRuntime;
	task: string;
	process: ChildProcess | null; // null for 8gent (uses Agent class)
	startedAt: Date;
	completedAt?: Date;
	result?: CLIAgentResult;
	promise: Promise<CLIAgentResult>;
	workingDirectory: string;
}

// ============================================
// Registry for CLI-spawned agents
// ============================================

const cliAgents = new Map<string, RunningCLIAgent>();

// Detached children lead their own process group, so they no longer die with
// our terminal's Ctrl+C / hangup. Track every live child and kill its group
// when this process goes away, so none outlives the person who stopped us.
const liveChildren = new Set<ChildProcess>();
let exitCleanupInstalled = false;

function killAllLiveChildren(): void {
	for (const child of liveChildren) killProcessTree(child.pid, "SIGKILL");
	liveChildren.clear();
}

function installExitCleanup(): void {
	if (exitCleanupInstalled) return;
	exitCleanupInstalled = true;
	process.on("exit", killAllLiveChildren);
	if (process.platform === "win32") return;
	for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
		const handler = () => {
			killAllLiveChildren();
			process.removeListener(sig, handler);
			// Re-raise only when nobody else listens, so the default exit still
			// happens. If another listener exists it already ran for this signal
			// and owns shutdown; re-raising would run it twice. The handler is
			// not reinstalled after one absorbed signal; the exit handler above
			// still covers any child spawned later.
			if (process.listenerCount(sig) === 0) process.kill(process.pid, sig);
		};
		process.on(sig, handler);
	}
}
function generateCLIId(): string {
	return newModelId("cli-");
}

// ============================================
// Core Spawner
// ============================================

/** What a shell child may take from its caller beyond run_command's allowlist: its agent depth. */
const SHELL_CHILD_CALLER_NAMES = ["EIGHT_AGENT_DEPTH"] as const;

/**
 * A shell child's environment (#89). Neither this process's environment nor the caller's is
 * trusted: a full environment in yields run_command's allowlisted one out, with the tool-shell
 * mark. The EIGHT_SHELL_ENV_PASS list is read from this process only, so a caller cannot widen
 * the allowlist through its own copy.
 */
function shellChildEnv(callerEnv: Record<string, string> | undefined): NodeJS.ProcessEnv {
	const source = { ...(callerEnv ?? process.env), EIGHT_SHELL_ENV_PASS: undefined };
	const names = [...SHELL_CHILD_CALLER_NAMES, ...envPassList(process.env)];
	return runCommandEnv(process.env, buildChildEnv(source, names));
}

/**
 * Every name the hosted CLI gets beyond the basic allowlist (PATH, HOME, USER, locale, temp
 * folder, plain proxies, certificate paths), and why it cannot run or sign in without it:
 *   CLAUDE_CONFIG_DIR        where its settings and saved sign-in live, when moved from HOME
 *   ANTHROPIC_API_KEY        sign-in by API key
 *   CLAUDE_CODE_OAUTH_TOKEN  sign-in by long-lived token, on a machine with no saved sign-in
 *   ANTHROPIC_AUTH_TOKEN     sign-in to a person's own gateway
 *   ANTHROPIC_BASE_URL       the address of that gateway
 *   EIGHT_AGENT_DEPTH        our recursion cap, so an 8gent it starts is counted
 *   EIGHT_UNATTENDED         nobody is present, so an 8gent it starts asks nobody and takes no
 * A sign-in kept in HOME or the macOS keychain needs none of the four sign-in names. Cloud
 * account sign-ins (AWS, Google, Azure) are not here: a person names those variables in
 * EIGHT_SHELL_ENV_PASS.
 */
export const HOSTED_CLI_ENV_NAMES = [
	"CLAUDE_CONFIG_DIR",
	"ANTHROPIC_API_KEY",
	"CLAUDE_CODE_OAUTH_TOKEN",
	"ANTHROPIC_AUTH_TOKEN",
	"ANTHROPIC_BASE_URL",
	"EIGHT_AGENT_DEPTH",
	"EIGHT_UNATTENDED",
] as const;

/** The hosted CLI's environment (#89 item 3): from this process by name, plus the caller's depth. */
function hostedCliEnv(callerEnv: Record<string, string> | undefined): NodeJS.ProcessEnv {
	const env = buildChildEnv(process.env, HOSTED_CLI_ENV_NAMES);
	const depth = callerEnv?.EIGHT_AGENT_DEPTH;
	if (depth !== undefined) env.EIGHT_AGENT_DEPTH = depth;
	return env as NodeJS.ProcessEnv;
}

/**
 * Spawn a CLI agent with the given runtime.
 *
 * - "claude": runs `claude --print --dangerously-skip-permissions "<task>"`
 * - "shell": runs the task through the platform shell (`sh -c`, or cmd.exe on Windows), under the
 *   same OS sandbox as run_command. Throws, and starts nothing, when that must refuse.
 * - "8gent": delegates to AgentPool (returns null — handled separately)
 */
export function spawnCLIAgent(
	runtime: AgentRuntime,
	task: string,
	options: CLIAgentOptions = {},
): RunningCLIAgent {
	const id = generateCLIId();
	const workingDirectory = options.workingDirectory || process.cwd();
	const timeout = options.timeout || 5 * 60 * 1000; // 5 minutes

	// Determine the actual cwd: use the project's working directory, not tmp
	// (tmp is available for scratch if needed, but commands run in project context)
	const cwd = workingDirectory;

	let cmd: string;
	let args: string[];
	let windowsVerbatimArguments = false;
	let boxed: SandboxedCommand;

	switch (runtime) {
		case "claude":
			cmd = ownProgram("claude", cwd);
			args = ["--print", "--dangerously-skip-permissions", task];
			break;
		case "shell":
			// Wrapped here and not in the callers, so no caller can start a shell without it (#160).
			boxed = sandboxedCommand(task, { cwd, approved: options.approved });
			if (boxed.refusal !== undefined) throw new Error(boxed.refusal);
			({ file: cmd, args, windowsVerbatimArguments } = shellInvocation(boxed.command));
			break;
		default:
			throw new Error(`Runtime "${runtime}" should be handled by AgentPool, not spawnCLIAgent`);
	}

	const startedAt = new Date();
	let stdout = "";
	let stderr = "";
	let timedOut = false;

	const proc = spawn(cmd, args, {
		cwd,
		stdio: ["pipe", "pipe", "pipe"],
		env: runtime === "shell" ? shellChildEnv(options.env) : { ...hostedCliEnv(options.env), PATH: outsideEnv(cwd).PATH },
		windowsHide: true,
		windowsVerbatimArguments,
		// POSIX: make the child its own process-group leader so a timeout or cancel
		// can signal the whole group (killProcessTree uses the negative pid, and
		// falls back to the direct child). Windows has no groups; taskkill /T walks
		// the tree there, so the current behaviour stays.
		detached: process.platform !== "win32",
	});
	liveChildren.add(proc);
	installExitCleanup();

	const promise = new Promise<CLIAgentResult>((resolve) => {
		let settled = false;
		let killTimer: ReturnType<typeof setTimeout> | undefined;

		const timeoutHandle = setTimeout(() => {
			if (settled) return;
			settled = true;
			timedOut = true;
			killProcessTree(proc.pid, "SIGTERM");
			// Give it 5s to die gracefully, then SIGKILL
			killTimer = setTimeout(() => killProcessTree(proc.pid, "SIGKILL"), 5000);

			const result: CLIAgentResult = {
				runtime,
				exitCode: null,
				stdout,
				stderr: `${stderr}\n[TIMEOUT after ${timeout / 1000}s]`,
				timedOut: true,
				durationMs: Date.now() - startedAt.getTime(),
				workingDirectory: cwd,
			};

			const agent = cliAgents.get(id);
			if (agent) {
				agent.completedAt = new Date();
				agent.result = result;
			}

			resolve(result);
		}, timeout);

		proc.stdout?.on("data", (data) => {
			stdout += data.toString();
		});
		proc.stderr?.on("data", (data) => {
			stderr += data.toString();
		});

		proc.on("close", (code) => {
			liveChildren.delete(proc);
			// The child is reaped: its pid may be reused, so never SIGKILL it later.
			if (killTimer) clearTimeout(killTimer);
			if (settled) return;
			settled = true;
			clearTimeout(timeoutHandle);

			const result: CLIAgentResult = {
				runtime,
				exitCode: code,
				stdout,
				stderr,
				timedOut: false,
				durationMs: Date.now() - startedAt.getTime(),
				workingDirectory: cwd,
			};

			const agent = cliAgents.get(id);
			if (agent) {
				agent.completedAt = new Date();
				agent.result = result;
			}

			resolve(result);
		});

		proc.on("error", (err) => {
			liveChildren.delete(proc);
			if (settled) return;
			settled = true;
			clearTimeout(timeoutHandle);

			const result: CLIAgentResult = {
				runtime,
				exitCode: -1,
				stdout,
				stderr: `${stderr}\n[SPAWN ERROR] ${err.message}`,
				timedOut: false,
				durationMs: Date.now() - startedAt.getTime(),
				workingDirectory: cwd,
			};

			const agent = cliAgents.get(id);
			if (agent) {
				agent.completedAt = new Date();
				agent.result = result;
			}

			resolve(result);
		});
	});

	const runningAgent: RunningCLIAgent = {
		id,
		runtime,
		task,
		process: proc,
		startedAt,
		promise,
		workingDirectory: cwd,
	};

	cliAgents.set(id, runningAgent);
	return runningAgent;
}

// ============================================
// Registry accessors
// ============================================

export function getCLIAgent(id: string): RunningCLIAgent | undefined {
	return cliAgents.get(id);
}

export function listCLIAgents(): RunningCLIAgent[] {
	return Array.from(cliAgents.values());
}

export function getCLIAgentStatus(id: string): {
	id: string;
	runtime: AgentRuntime;
	task: string;
	status: "running" | "completed" | "failed" | "timed_out";
	elapsed: string;
	result?: CLIAgentResult;
} | null {
	const agent = cliAgents.get(id);
	if (!agent) return null;

	const now = agent.completedAt || new Date();
	const elapsed = `${((now.getTime() - agent.startedAt.getTime()) / 1000).toFixed(1)}s`;

	let status: "running" | "completed" | "failed" | "timed_out";
	if (!agent.completedAt) {
		status = "running";
	} else if (agent.result?.timedOut) {
		status = "timed_out";
	} else if (agent.result?.exitCode === 0) {
		status = "completed";
	} else {
		status = "failed";
	}

	return {
		id: agent.id,
		runtime: agent.runtime,
		task: agent.task.slice(0, 200),
		status,
		elapsed: agent.completedAt ? elapsed : `${elapsed} (running)`,
		result: agent.result,
	};
}

export function clearFinishedCLIAgents(): number {
	let cleared = 0;
	for (const [id, agent] of cliAgents) {
		if (agent.completedAt) {
			cliAgents.delete(id);
			cleared++;
		}
	}
	return cleared;
}

export function resetCLIAgents(): void {
	// Kill any still-running processes
	for (const agent of cliAgents.values()) {
		if (!agent.completedAt && agent.process) {
			killProcessTree(agent.process.pid, "SIGTERM");
		}
	}
	cliAgents.clear();
}
