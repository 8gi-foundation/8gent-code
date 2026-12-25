#!/usr/bin/env bun
/**
 * Entry point for 8gent Computer (live computer-use loop).
 *
 * Usage:
 *   bun run cua:run "open TextEdit and type hello world"
 *   bun run packages/eight/scripts/cua-run.ts "your goal here"
 *
 * Each step is printed to stdout. NemoClaw policy calls that require approval
 * are routed to an inline y/N prompt — the agent never acts without consent. A picture of the screen
 * that goes to a model somewhere else is said on that prompt before it is taken.
 *
 * Requires cua:setup to have been run first (writes ~/.8gent/cua-configured).
 */

import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { ModelFailover } from "../../providers/failover";
import { type CuaLoopConfig, runComputerUseLoop } from "../loops/computer-use";
import { taskHands } from "../loops/run-computer-task";
import { loadVisionConfig, resolveComputerUseModel } from "../vision-router";

const MARKER_PATH = join(homedir(), ".8gent", "cua-configured");
const DEFAULT_MAX_STEPS = 20;

// ── Step printer ──────────────────────────────────────────────────────────────

function printStep(
	step: number,
	maxSteps: number,
	toolName: string,
	preview: string,
	durationMs: number,
): void {
	const pct = Math.round((step / maxSteps) * 100);
	const bar = "█".repeat(Math.round(pct / 5)) + "░".repeat(20 - Math.round(pct / 5));
	console.log(`\n  [${String(step).padStart(2, "0")}/${maxSteps}] ${bar} ${pct}%`);
	console.log(`  tool:    ${toolName}`);
	console.log(`  result:  ${preview.slice(0, 140)}`);
	console.log(`  elapsed: ${durationMs}ms`);
}

// ── Main ──────────────────────────────────────────────────────────────────────

async function main(): Promise<void> {
	// Gate on setup
	if (!existsSync(MARKER_PATH)) {
		console.error("");
		console.error("  8gent Computer is not configured yet.");
		console.error("  Run setup first:");
		console.error("    bun run cua:setup");
		console.error("");
		process.exit(1);
	}

	// Goal from argv or interactive prompt
	let goal = process.argv.slice(2).join(" ").trim();
	if (!goal) {
		process.stdout.write("\n  Goal: ");
		goal = await new Promise<string>((resolve) => {
			let buf = "";
			process.stdin.setRawMode?.(false);
			process.stdin.resume();
			process.stdin.setEncoding("utf8");
			const onData = (chunk: string) => {
				if (chunk === "\r" || chunk === "\n" || chunk.includes("\n")) {
					process.stdin.pause();
					process.stdin.removeListener("data", onData);
					process.stdout.write("\n");
					resolve(buf.trim());
				} else {
					buf += chunk;
					process.stdout.write(chunk);
				}
			};
			process.stdin.on("data", onData);
		});
	}

	if (!goal) {
		console.error("  No goal provided. Exiting.");
		process.exit(1);
	}

	const maxSteps = Number(process.env.CUA_MAX_STEPS ?? DEFAULT_MAX_STEPS);
	const sessionId = `cua-run-${Date.now()}`;

	// Pre-warm the failover: skip cloud providers that have no API key configured
	// so the chain never attempts them and falls through to a hard error.
	const failover = new ModelFailover();
	if (!process.env.DEEPSEEK_API_KEY) {
		failover.markDown("deepseek-flash", "deepseek");
	}
	if (!process.env.OPENROUTER_API_KEY) {
		failover.markDown("meta-llama/llama-3-8b-instruct:free", "openrouter");
	}
	// Skip apfel if bridge binary not present
	if (!existsSync(join(homedir(), ".8gent", "bin", "apple-foundation-bridge"))) {
		failover.markDown("apple-foundationmodel", "apfel");
	}

	const visionCfg = loadVisionConfig();
	const { model: pinnedModel, autoSelected } = await resolveComputerUseModel(
		visionCfg.computerUseModel,
		{ openRouterApiKey: process.env.OPENROUTER_API_KEY },
	);
	const modelLabel = autoSelected ? `${pinnedModel} (auto-selected)` : pinnedModel;

	console.log("");
	console.log("  ┌─────────────────────────────────────────────────────┐");
	console.log(`  │  Goal: ${goal.slice(0, 47).padEnd(47)} │`);
	console.log(`  │  Model: ${modelLabel.slice(0, 45).padEnd(45)} │`);
	console.log(`  │  Max steps: ${String(maxSteps).padEnd(41)} │`);
	console.log("  └─────────────────────────────────────────────────────┘");
	console.log("");

	// The answer is printed here, so only this task's own model can take anything elsewhere.
	const handsAdapter = taskHands(failover, pinnedModel, {
		cwd: process.cwd(),
		chatGoesTo: () => null,
	});

	const config: CuaLoopConfig = {
		goal,
		maxSteps,
		sessionId,
		hostInfo: `macOS, Apple Silicon, Ghostty terminal`,
		pinnedModel,
		failover,
		handsAdapter,
	};

	const t0 = Date.now();
	const result = await runComputerUseLoop(config);
	const elapsed = ((Date.now() - t0) / 1000).toFixed(1);

	// Print step trace
	console.log("\n  ── Step trace ──────────────────────────────────────────");
	for (const s of result.steps) {
		printStep(s.step, maxSteps, s.toolName, s.resultPreview, s.durationMs);
	}

	// Final verdict
	console.log("\n  ── Result ──────────────────────────────────────────────");
	console.log(`  outcome:  ${result.reason}`);
	console.log(`  steps:    ${result.steps.length}/${maxSteps}`);
	console.log(`  tokens:   ~${result.totalCost}`);
	console.log(`  elapsed:  ${elapsed}s`);
	if (result.finalMessage) {
		console.log(`\n  ${result.finalMessage}`);
	}
	console.log("");

	process.exit(result.ok ? 0 : 1);
}

main().catch((err) => {
	console.error("\n  Fatal:", err?.message ?? err);
	process.exit(1);
});
