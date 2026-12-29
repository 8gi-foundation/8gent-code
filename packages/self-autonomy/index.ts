/**
 * 8gent Code - Self-Autonomy Engine
 *
 * Automatic versioning, self-healing, and self-modification.
 * Evolution, not vibes.
 */

import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { outsideEnv, ownProgram } from "../core/outside-project";
import { planToolGit, projectPrograms } from "../eight/harness/tool-git";
import { runCommandSandboxStatus, wrapRunCommandArgv } from "../permissions/run-command-sandbox";

// ============================================
// Types
// ============================================

export interface SelfAutonomyConfig {
	workingDirectory: string;
	autoGit: boolean;
	selfHeal: boolean;
	selfModify: boolean;
	verbose: boolean;
}

export interface GitState {
	branch: string;
	isClean: boolean;
	lastCommit: string;
	uncommittedFiles: string[];
}

export interface HealingPattern {
	count: number;
	lastSeen: string;
	solution: string;
	successRate: number;
}

export interface HealingMemory {
	patterns: Record<string, HealingPattern>;
}

export interface WorkingContext {
	session: string;
	started: string;
	project: string;
	branch: string;
	activeFiles: string[];
	currentTask: string;
	blockers: string[];
	notes: string;
}

export interface EvolutionEntry {
	timestamp: string;
	action: "MODIFY" | "CREATE" | "DELETE";
	file: string;
	reason: string;
	result: "SUCCESS" | "FAILED";
	branch: string;
	merged: boolean;
}

// ============================================
// Auto-Git
// ============================================

export class AutoGit {
	private cwd: string;
	private verbose: boolean;
	private branchPrefix = "8gent/";

	constructor(workingDirectory: string, verbose = false) {
		this.cwd = workingDirectory;
		this.verbose = verbose;
	}

	private log(message: string): void {
		if (this.verbose) {
			console.log(`[8gent:git] ${message}`);
		}
	}

	/**
	 * One git call, as argv. It runs on a timer in a repository the model can write to, so it
	 * gets what the git tools get (#93): the same plan, inside run_command's sandbox. Empty when
	 * git failed or the plan refused.
	 */
	private exec(...args: string[]): string {
		const plan = planToolGit(args, this.cwd, outsideEnv(this.cwd));
		if ("refusal" in plan) {
			this.log(plan.refusal);
			return "";
		}
		// Nobody is asked here, so a project that names programs for git gets none of this.
		const programs = projectPrograms(args[0] as string, this.cwd);
		if (programs?.length !== 0) {
			this.log(`git ${args[0]} did not run: this project's git settings name a program`);
			return "";
		}
		const sandbox = runCommandSandboxStatus();
		if (!sandbox.applied && sandbox.required) return "";
		const git = ownProgram("git", this.cwd);
		// With no sandbox the plan alone decides. Not wrapped then: that writes an audit line, and
		// this runs every few seconds.
		const [file, ...rest] = (
			sandbox.applied ? wrapRunCommandArgv(git, plan.args) : [git, ...plan.args]
		) as [string, ...string[]];
		try {
			return execFileSync(file, rest, {
				cwd: this.cwd,
				encoding: "utf-8",
				env: plan.env,
				stdio: ["ignore", "pipe", "pipe"],
			}).trim();
		} catch {
			return "";
		}
	}

	getState(): GitState {
		const branch = this.exec("rev-parse", "--abbrev-ref", "HEAD");
		const status = this.exec("status", "--porcelain");
		const lastCommit = this.exec("log", "-1", "--format=%H");
		const uncommittedFiles = status
			.split("\n")
			.filter(Boolean)
			.map((line) => line.slice(3));

		return {
			branch,
			isClean: status === "",
			lastCommit,
			uncommittedFiles,
		};
	}

	isGitRepo(): boolean {
		return this.exec("rev-parse", "--git-dir") !== "";
	}

	/**
	 * Create a new branch for a task
	 */
	createTaskBranch(taskSlug: string, type: "feat" | "fix" | "refactor" | "self" = "feat"): string {
		const timestamp = Date.now();
		const branchName = `${this.branchPrefix}${type}-${taskSlug}-${timestamp}`;

		// Stash if dirty
		const state = this.getState();
		if (!state.isClean) {
			this.exec("stash", "push", "-m", `8gent-pre-branch-${timestamp}`);
			this.log("Stashed uncommitted changes");
		}

		// Create and checkout branch
		this.exec("checkout", "-b", branchName);
		this.log(`Created branch: ${branchName}`);

		return branchName;
	}

	/**
	 * Auto-commit specific files with conventional commit message
	 */
	commit(
		files: string[],
		type: "feat" | "fix" | "refactor" | "test" | "chore" | "docs",
		scope: string,
		message: string,
	): string | null {
		if (files.length === 0) return null;

		// Add specific files
		for (const file of files) {
			this.exec("add", "--", file);
		}

		// Check if anything staged
		const staged = this.exec("diff", "--cached", "--name-only");
		if (!staged) return null;

		// Create conventional commit
		const commitMessage = `${type}(${scope}): ${message}\n\n[8gent] Auto-commit`;
		this.exec("commit", "-m", commitMessage);

		const commitHash = this.exec("rev-parse", "HEAD");
		this.log(`Committed: ${type}(${scope}): ${message}`);

		return commitHash;
	}

	/**
	 * Create a snapshot before risky operations
	 */
	createSnapshot(label: string): string {
		const timestamp = Date.now();
		const snapshotName = `8gent-snapshot-${label}-${timestamp}`;
		this.exec("stash", "push", "-m", snapshotName);
		this.log(`Snapshot: ${snapshotName}`);
		return snapshotName;
	}

	/**
	 * Restore from a snapshot
	 */
	restoreSnapshot(snapshotName: string): boolean {
		const stashList = this.exec("stash", "list");
		const lines = stashList.split("\n");

		for (let i = 0; i < lines.length; i++) {
			if (lines[i].includes(snapshotName)) {
				this.exec("stash", "pop", `stash@{${i}}`);
				this.log(`Restored: ${snapshotName}`);
				return true;
			}
		}

		return false;
	}

	/**
	 * Merge branch back to main
	 */
	mergeBranch(branchName: string, deleteAfter = false): boolean {
		const currentBranch = this.getState().branch;

		// Switch to main
		this.exec("checkout", "main");

		// Merge with no-ff
		const result = this.exec("merge", branchName, "--no-ff", "-m", `Merge ${branchName}`);

		if (result.includes("CONFLICT")) {
			// Abort merge on conflict
			this.exec("merge", "--abort");
			this.exec("checkout", currentBranch);
			this.log(`Merge conflict in ${branchName}`);
			return false;
		}

		if (deleteAfter) {
			this.exec("branch", "-d", branchName);
		}

		this.log(`Merged ${branchName} to main`);
		return true;
	}

	/**
	 * Rollback last commit
	 */
	rollbackLastCommit(): void {
		this.exec("reset", "--soft", "HEAD~1");
		this.log("Rolled back last commit");
	}

	/**
	 * Return to main and discard branch
	 */
	abortBranch(): void {
		const state = this.getState();
		if (state.branch !== "main" && state.branch.startsWith(this.branchPrefix)) {
			const branch = state.branch;
			this.exec("checkout", "main");
			this.exec("branch", "-D", branch);
			this.log(`Aborted branch: ${branch}`);
		}
	}
}

// ============================================
// Self-Heal
// ============================================

export class SelfHeal {
	private cwd: string;
	private verbose: boolean;
	private memoryPath: string;
	private memory: HealingMemory;

	constructor(workingDirectory: string, verbose = false) {
		this.cwd = workingDirectory;
		this.verbose = verbose;
		this.memoryPath = path.join(workingDirectory, ".8gent", "context", "healing.json");
		this.memory = this.loadMemory();
	}

	private log(message: string): void {
		if (this.verbose) {
			console.log(`[8gent:heal] ${message}`);
		}
	}

	private loadMemory(): HealingMemory {
		try {
			if (fs.existsSync(this.memoryPath)) {
				return JSON.parse(fs.readFileSync(this.memoryPath, "utf-8"));
			}
		} catch {}
		return { patterns: {} };
	}

	private saveMemory(): void {
		const dir = path.dirname(this.memoryPath);
		if (!fs.existsSync(dir)) {
			fs.mkdirSync(dir, { recursive: true });
		}
		fs.writeFileSync(this.memoryPath, JSON.stringify(this.memory, null, 2));
	}

	/**
	 * Get known solution for an error pattern
	 */
	getKnownSolution(errorPattern: string): string | null {
		const pattern = this.memory.patterns[errorPattern];
		if (pattern && pattern.successRate > 0.5) {
			this.log(`Known solution for ${errorPattern}: ${pattern.solution}`);
			return pattern.solution;
		}
		return null;
	}

	/**
	 * Record a successful recovery
	 */
	recordSuccess(errorPattern: string, solution: string): void {
		const existing = this.memory.patterns[errorPattern];
		if (existing) {
			existing.count++;
			existing.lastSeen = new Date().toISOString();
			existing.successRate = (existing.successRate * (existing.count - 1) + 1) / existing.count;
		} else {
			this.memory.patterns[errorPattern] = {
				count: 1,
				lastSeen: new Date().toISOString(),
				solution,
				successRate: 1.0,
			};
		}
		this.saveMemory();
		this.log(`Learned: ${errorPattern} → ${solution}`);
	}

	/**
	 * Record a failed recovery attempt
	 */
	recordFailure(errorPattern: string, attemptedSolution: string): void {
		const existing = this.memory.patterns[errorPattern];
		if (existing) {
			existing.count++;
			existing.lastSeen = new Date().toISOString();
			existing.successRate = (existing.successRate * (existing.count - 1)) / existing.count;
		}
		this.saveMemory();
	}

	/**
	 * Get alternative strategies for an operation
	 */
	getAlternatives(operation: string): string[] {
		const alternatives: Record<string, string[]> = {
			"npm-install": ["bun install", "pnpm install", "yarn install"],
			"npm-run": ["bun run", "pnpm run", "npx"],
			"file-read": ["cat", "head", "grep -l"],
			"search-code": ["grep -r", "rg", "ast-search"],
			"git-commit": ["git stash", "manual-save"],
		};

		return alternatives[operation] || [];
	}

	/**
	 * Classify error severity
	 */
	classifyError(error: string): "transient" | "recoverable" | "fixable" | "fatal" {
		const transientPatterns = ["ETIMEDOUT", "ECONNRESET", "rate limit", "503", "502", "timeout"];

		const recoverablePatterns = [
			"not found",
			"no such file",
			"permission denied",
			"ENOENT",
			"invalid",
		];

		const fatalPatterns = ["ENOMEM", "disk full", "authentication required", "credential"];

		const errorLower = error.toLowerCase();

		for (const pattern of fatalPatterns) {
			if (errorLower.includes(pattern.toLowerCase())) return "fatal";
		}

		for (const pattern of transientPatterns) {
			if (errorLower.includes(pattern.toLowerCase())) return "transient";
		}

		for (const pattern of recoverablePatterns) {
			if (errorLower.includes(pattern.toLowerCase())) return "recoverable";
		}

		return "fixable";
	}
}

// ============================================
// Session Memory
// ============================================

export class SessionMemory {
	private cwd: string;
	private contextPath: string;
	private verbose: boolean;

	constructor(workingDirectory: string, verbose = false) {
		this.cwd = workingDirectory;
		this.contextPath = path.join(workingDirectory, ".8gent", "context");
		this.verbose = verbose;
		// Lazy init: don't create .8gent/context/ eagerly - it prevents
		// create-next-app and other scaffolders from running in empty dirs.
	}

	private log(message: string): void {
		if (this.verbose) {
			console.log(`[8gent:memory] ${message}`);
		}
	}

	private ensureDirectories(): void {
		if (!fs.existsSync(this.contextPath)) {
			fs.mkdirSync(this.contextPath, { recursive: true });
		}
	}

	getWorkingContext(): WorkingContext | null {
		const contextFile = path.join(this.contextPath, "working.json");
		try {
			if (fs.existsSync(contextFile)) {
				const context = JSON.parse(fs.readFileSync(contextFile, "utf-8"));
				// Check if expired (24h)
				const started = new Date(context.started);
				const now = new Date();
				const hoursDiff = (now.getTime() - started.getTime()) / (1000 * 60 * 60);
				if (hoursDiff < 24) {
					this.log("Restored working context");
					return context;
				}
			}
		} catch {}
		return null;
	}

	saveWorkingContext(context: WorkingContext): void {
		this.ensureDirectories();
		const contextFile = path.join(this.contextPath, "working.json");
		fs.writeFileSync(contextFile, JSON.stringify(context, null, 2));
		this.log("Saved working context");
	}

	logEvolution(entry: EvolutionEntry): void {
		const logFile = path.join(this.cwd, ".8gent", "evolution.log");
		const line =
			`[${entry.timestamp}] ${entry.action} ${entry.file}\n` +
			`  REASON: ${entry.reason}\n` +
			`  RESULT: ${entry.result}\n` +
			`  BRANCH: ${entry.branch}\n` +
			`  MERGED: ${entry.merged}\n\n`;

		fs.appendFileSync(logFile, line);
		this.log(`Evolution: ${entry.action} ${entry.file} → ${entry.result}`);
	}
}

// ============================================
// Self-Autonomy Engine
// ============================================

export class SelfAutonomy {
	private config: SelfAutonomyConfig;
	public git: AutoGit;
	public heal: SelfHeal;
	public memory: SessionMemory;
	private currentBranch: string | null = null;
	private currentTask: string | null = null;

	constructor(config: Partial<SelfAutonomyConfig> = {}) {
		this.config = {
			workingDirectory: config.workingDirectory || process.cwd(),
			autoGit: config.autoGit ?? true,
			selfHeal: config.selfHeal ?? true,
			selfModify: config.selfModify ?? true,
			verbose: config.verbose ?? true,
		};

		this.git = new AutoGit(this.config.workingDirectory, this.config.verbose);
		this.heal = new SelfHeal(this.config.workingDirectory, this.config.verbose);
		this.memory = new SessionMemory(this.config.workingDirectory, this.config.verbose);
	}

	/**
	 * Start a new task with automatic branching
	 */
	startTask(taskDescription: string, type: "feat" | "fix" | "refactor" = "feat"): void {
		if (!this.config.autoGit || !this.git.isGitRepo()) return;

		// Create slug from task
		const slug = taskDescription
			.toLowerCase()
			.replace(/[^a-z0-9]+/g, "-")
			.slice(0, 30);

		this.currentTask = taskDescription;
		this.currentBranch = this.git.createTaskBranch(slug, type);

		// Save to working context
		this.memory.saveWorkingContext({
			session: `sess_${Date.now()}`,
			started: new Date().toISOString(),
			project: path.basename(this.config.workingDirectory),
			branch: this.currentBranch,
			activeFiles: [],
			currentTask: taskDescription,
			blockers: [],
			notes: "",
		});
	}

	/**
	 * Auto-commit changes during task
	 */
	commitProgress(
		files: string[],
		type: "feat" | "fix" | "refactor" | "test" | "chore" | "docs",
		scope: string,
		message: string,
	): string | null {
		if (!this.config.autoGit || !this.git.isGitRepo()) return null;
		return this.git.commit(files, type, scope, message);
	}

	/**
	 * Complete task and merge to main
	 */
	completeTask(): boolean {
		if (!this.config.autoGit || !this.currentBranch) return false;

		const success = this.git.mergeBranch(this.currentBranch, false);

		if (success) {
			this.memory.logEvolution({
				timestamp: new Date().toISOString(),
				action: "MODIFY",
				file: `task: ${this.currentTask}`,
				reason: "Task completed",
				result: "SUCCESS",
				branch: this.currentBranch,
				merged: true,
			});
		}

		this.currentBranch = null;
		this.currentTask = null;
		return success;
	}

	/**
	 * Handle an error with self-healing
	 */
	async handleError(
		error: Error,
		operation: string,
		retryFn: () => Promise<any>,
		maxRetries = 3,
	): Promise<{ success: boolean; result?: any; solution?: string }> {
		if (!this.config.selfHeal) {
			throw error;
		}

		const errorPattern = this.normalizeError(error.message);
		const severity = this.heal.classifyError(error.message);

		// Fatal errors can't be auto-healed
		if (severity === "fatal") {
			return { success: false };
		}

		// Check for known solution
		const knownSolution = this.heal.getKnownSolution(errorPattern);
		if (knownSolution) {
			// Apply known solution logic here
			// This would need custom handlers per solution type
		}

		// Retry with backoff for transient errors
		if (severity === "transient") {
			for (let i = 0; i < maxRetries; i++) {
				const delay = 2 ** i * 1000;
				await new Promise((r) => setTimeout(r, delay));

				try {
					const result = await retryFn();
					this.heal.recordSuccess(errorPattern, "retry with backoff");
					return { success: true, result, solution: "retry" };
				} catch (retryError) {
					// Continue to next retry
				}
			}
		}

		// Try alternatives for recoverable errors
		if (severity === "recoverable") {
			const alternatives = this.heal.getAlternatives(operation);
			for (const alt of alternatives) {
				// Would need to implement alternative execution
				// For now, just log
				console.log(`[8gent:heal] Would try alternative: ${alt}`);
			}
		}

		return { success: false };
	}

	private normalizeError(message: string): string {
		// Normalize error message to pattern
		return message
			.toLowerCase()
			.replace(/[0-9]+/g, "N")
			.replace(/\/[^\s]+/g, "/PATH")
			.slice(0, 50);
	}

	/**
	 * Prepare for self-modification
	 */
	prepareForSelfModify(file: string, reason: string): string | null {
		if (!this.config.selfModify || !this.git.isGitRepo()) return null;

		// Create snapshot
		const snapshot = this.git.createSnapshot("pre-self-modify");

		// Create self-modification branch
		const slug = file.replace(/[^a-z0-9]+/gi, "-").slice(0, 20);
		const branch = this.git.createTaskBranch(slug, "self");

		this.memory.logEvolution({
			timestamp: new Date().toISOString(),
			action: "MODIFY",
			file,
			reason,
			result: "SUCCESS", // Will update if fails
			branch,
			merged: false,
		});

		return branch;
	}

	/**
	 * Complete self-modification
	 */
	completeSelfModify(success: boolean): void {
		if (!this.git.isGitRepo()) return;

		const state = this.git.getState();

		if (success) {
			this.git.mergeBranch(state.branch, false);
		} else {
			this.git.abortBranch();
		}
	}
}

// ============================================
// Exports
// ============================================

export function createSelfAutonomy(workingDirectory?: string): SelfAutonomy {
	return new SelfAutonomy({ workingDirectory });
}

// Re-export onboarding
export {
	OnboardingManager,
	type UserConfig,
	type OnboardingStep,
} from "./onboarding.js";

// Re-export evolution
export { reflect, type SessionData } from "./reflection.js";
export {
	learnSkill,
	getRelevantSkills,
	reinforceSkill,
	buildSkillsContext,
} from "./learned-skills.js";
export type { LearnedSkill, SessionReflection } from "./evolution-db.js";

// Re-export skill-as-experiment loop (issue #1792)
export { compoundSkillWithExperiment } from "../skills/compound.js";
export {
	runExperiment,
	experimentsEnabled,
	getExperimentHistory,
	setExperimentMemorySink,
} from "../skills/experiment.js";
export type {
	ExperimentSpec,
	ExperimentRecord,
	Measurement,
} from "../skills/experiment.js";

// Re-export proposal-held decision helpers (issue #4937)
export {
	fixedChecks,
	regressedChecks,
	heldForRuns,
} from "./vessel-proposal-held.js";
export { mayOfferSend } from "./vessel-proposal-send-gate.js";
export type { VesselProposalSendInput } from "./vessel-proposal-send-gate.js";

export default {
	SelfAutonomy,
	AutoGit,
	SelfHeal,
	SessionMemory,
	createSelfAutonomy,
};

export { scrubProposalText } from "./vessel-proposal-scrub.js";
export type { ProposalScrubResult } from "./vessel-proposal-scrub.js";
