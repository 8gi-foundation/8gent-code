/**
 * Universal CLI Agent Spawner
 *
 * Spawns background agents using different runtimes:
 * - "8gent": spawns an internal 8gent Agent instance (default)
 * - "claude": spawns `claude --print --dangerously-skip-permissions "<task>"` as a subprocess
 * - "shell": spawns `sh -c "<task>"` for simple commands
 */

import { type ChildProcess, spawn } from "node:child_process";
import { killProcessTree, shellInvocation } from "../core/shell";
import { buildChildEnv, envPassList, runCommandEnv } from "../eight/harness/child-env";

// ============================================
// Types
// ============================================

export type AgentRuntime = "8gent" | "claude" | "shell";

export interface CLIAgentOptions {
	workingDirectory?: string;
	timeout?: number; // ms, default 5 minutes
	model?: string; // only used for 8gent runtime
	env?: Record<string, string>;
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
let cliIdCounter = 0;

function generateCLIId(): string {
	cliIdCounter++;
	return `cli-${Date.now()}-${cliIdCounter}`;
}

// ============================================
// Core Spawner
// ============================================

/** buildChildEnv reads EIGHT_SHELL_ENV_PASS from its source; a caller must not widen the allowlist through its own copy. */
function callerEnvWithoutPassList(
	env: Record<string, string | undefined>,
): Record<string, string | undefined> {
	const { EIGHT_SHELL_ENV_PASS: _ignored, ...rest } = env;
	return rest;
}

/** Names beyond the run_command allowlist that a shell child may receive from its caller: the agent depth. */
const SHELL_CHILD_CALLER_NAMES = ["EIGHT_AGENT_DEPTH"] as const;

/**
 * Spawn a CLI agent with the given runtime.
 *
 * - "claude": runs `claude --print --dangerously-skip-permissions "<task>"`
 * - "shell": runs the task through the platform shell (`sh -c`, or cmd.exe on Windows)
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

	switch (runtime) {
		case "claude":
			cmd = "claude";
			args = ["--print", "--dangerously-skip-permissions", task];
			break;
		case "shell":
			({ file: cmd, args, windowsVerbatimArguments } = shellInvocation(task));
			break;
		default:
			throw new Error(`Runtime "${runtime}" should be handled by AgentPool, not spawnCLIAgent`);
	}

	const startedAt = new Date();
	let stdout = "";
	let stderr = "";
	let timedOut = false;

	// A shell child never inherits the daemons environment, and neither does it trust the callers:
	// options.env is filtered through the run_command allowlist, so a full environment in yields the
	// allowlisted one out. What a caller may add beyond the allowlist is its depth (EIGHT_AGENT_DEPTH)
	// and the names this process lists in EIGHT_SHELL_ENV_PASS, the same deliberate per-session choice
	// run_command honours. The pass list is read from this process, never from options.env.
	const childEnv: NodeJS.ProcessEnv =
		runtime === "shell"
			? runCommandEnv(
					process.env,
					buildChildEnv(callerEnvWithoutPassList(options.env ?? process.env), [
						...SHELL_CHILD_CALLER_NAMES,
						...envPassList(process.env),
					]),
				)
			: { ...process.env, ...(options.env || {}) };

	const proc = spawn(cmd, args, {
		cwd,
		stdio: ["pipe", "pipe", "pipe"],
		env: childEnv,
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
	cliIdCounter = 0;
}
