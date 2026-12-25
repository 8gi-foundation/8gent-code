/**
 * run_computer_task, for both tool paths. Each act the loop's model asks for goes through the same
 * check as a desktop tool called on its own (permissions/desktop-gate.ts), so a person says yes to
 * every one that needs it.
 */

import { existsSync } from "node:fs";
import { join } from "node:path";
import { resolveHome } from "../../core/home";
import { executeHandsTool } from "../../daemon/tools/hands";
import type { NoteReader } from "../../memory/synced-note";
import { desktopGate, leavesTo } from "../../permissions/desktop-gate";
import { withFileToolGate } from "../../permissions/file-tool-gate";
import { SOMEWHERE } from "../../permissions/imported-notes";
import { ModelFailover, hostedAllowed } from "../../providers/failover";
import { modelOnDevice } from "../../providers/local-providers";
import { loadVisionConfig, resolveComputerUseModel } from "../vision-router";
import { type HandsAdapter, runComputerUseLoop } from "./computer-use";

/** The model this task sends to when it does not run on this computer, else null. */
function taskModelElsewhere(failover: ModelFailover, pinnedModel: string): string | null {
	try {
		const { provider, model } = failover.resolve(pinnedModel, "computer");
		if (!modelOnDevice(provider, model)) return `${provider} ${model}`;
		// A local model that fails can hand over to a hosted one, where those are allowed.
		return hostedAllowed() ? SOMEWHERE : null;
	} catch {
		return SOMEWHERE;
	}
}

/** What may be agreed to once for a whole task: it looks, and changes nothing. */
const ONCE_A_TASK = new Set(["desktop_screenshot", "desktop_windows"]);

/**
 * What every call inside one task goes through. What the task sees goes to its own model, and its
 * answer goes back to the chat's, so the person is asked when either one is elsewhere. One yes covers
 * the pictures of this task, and one the window names; the clipboard and every act ask each time.
 */
export function taskHands(
	failover: ModelFailover,
	pinnedModel: string,
	opts: { agentId?: string; cwd: string; notes?: NoteReader; chatGoesTo: () => string | null },
): HandsAdapter {
	const agreed = new Map<string, string>();
	const gate = async (tool: string, args: Record<string, unknown>) => {
		const both = [taskModelElsewhere(failover, pinnedModel), opts.chatGoesTo()];
		const to = [...new Set(both.filter((t) => t !== null))].join(" and ") || null;
		const refusal = await desktopGate(tool, args, {
			agentId: opts.agentId,
			cwd: opts.cwd,
			leavesTo: () => (to !== null && agreed.get(tool) === to ? null : to),
			notes: opts.notes,
		});
		if (!refusal && to !== null && ONCE_A_TASK.has(tool)) agreed.set(tool, to);
		return refusal;
	};
	return async (tool, args, ctx) => {
		// Instant placeholder: the model asks for desktop_windows itself.
		if (tool === "desktop_accessibility_tree") {
			return {
				ok: true as const,
				result: {
					pid: 0,
					appName: "desktop",
					windowTitle: "AX tree unavailable - call desktop_windows to list open windows",
					root: {
						role: "AXDesktop",
						title: "Call desktop_windows to enumerate open windows.",
						children: [],
					},
				},
			};
		}
		const out = await withFileToolGate(
			tool,
			args,
			opts.cwd,
			() => executeHandsTool(tool, args, { ...ctx, gate }),
			opts.notes,
		);
		return typeof out === "string" ? { ok: false as const, reason: out } : out;
	};
}

export async function runComputerTask(
	goal: string,
	maxSteps: number | undefined,
	opts: { agentId?: string; cwd: string; notes?: NoteReader },
): Promise<string> {
	if (!goal?.trim()) return "run_computer_task: goal is required";
	const steps = Math.min(50, Math.max(1, maxSteps ?? 20));
	try {
		const visionCfg = loadVisionConfig();
		const { model: pinnedModel, autoSelected } = await resolveComputerUseModel(
			visionCfg.computerUseModel,
			{ openRouterApiKey: process.env.OPENROUTER_API_KEY },
		);
		if (autoSelected) {
			console.log(
				`[cua] auto-selected vision model: ${pinnedModel} (${visionCfg.computerUseModel} is not vision-capable)`,
			);
		}
		const failover = new ModelFailover();
		// Skip providers that lack credentials or aren't installed.
		if (!process.env.DEEPSEEK_API_KEY) failover.markDown("deepseek-flash", "deepseek");
		if (!process.env.OPENROUTER_API_KEY)
			failover.markDown("meta-llama/llama-3-8b-instruct:free", "openrouter");
		if (!existsSync(join(resolveHome(), ".8gent", "bin", "apple-foundation-bridge")))
			failover.markDown("apple-foundationmodel", "apfel");

		const handsAdapter = taskHands(failover, pinnedModel, {
			...opts,
			chatGoesTo: () => leavesTo(opts.notes),
		});

		const result = await runComputerUseLoop({
			goal: goal.trim(),
			maxSteps: steps,
			sessionId: `tools-cua-${Date.now()}`,
			pinnedModel,
			failover,
			handsAdapter,
		});
		const summary = [
			`outcome: ${result.reason}`,
			`steps: ${result.steps.length}/${steps}`,
			result.finalMessage ?? "",
		]
			.filter(Boolean)
			.join("\n");
		return result.ok ? `Computer task complete.\n${summary}` : `Computer task failed.\n${summary}`;
	} catch (err) {
		return `run_computer_task error: ${err instanceof Error ? err.message : String(err)}`;
	}
}
