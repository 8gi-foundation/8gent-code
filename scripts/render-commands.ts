#!/usr/bin/env bun
/**
 * Render the command families into a harness's own command form.
 *
 * The families live once, as skills, under packages/skills/<name>/SKILL.md. This
 * is the only place that knows how to write them out as something else, so a
 * harness's copy cannot drift from the source.
 *
 *   bun scripts/render-commands.ts --out ~/.claude/commands
 *   bun scripts/render-commands.ts --out .codex/prompts --harness prompt
 *   bun scripts/render-commands.ts --out /tmp/out --only 8mad
 *
 * Exit codes
 *   0  rendered
 *   2  usage error
 *   3  a canonical skill is missing or unreadable
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import {
	parseSkill,
	renderClaudeCommand,
	renderPlainPrompt,
} from "../packages/skills/commands/render.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

/** The command families. A skill is one of these when its name is the family
 *  or the family followed by a dash. */
export const COMMAND_FAMILIES = ["8dw", "8mad", "8si", "8stack"];

function inFamily(name: string): boolean {
	return COMMAND_FAMILIES.some((f) => name === f || name.startsWith(`${f}-`));
}

export interface RenderOptions {
	/** Where the canonical skills live. */
	from: string;
	/** Where the rendered files go. */
	out: string;
	harness: "claude" | "prompt";
	/** Only render these names, when given. */
	only?: string[];
}

export interface RenderResult {
	written: string[];
	skipped: string[];
}

/** Render the command families. Returns what was written and what was skipped. */
export function renderCommands(opts: RenderOptions): RenderResult {
	const result: RenderResult = { written: [], skipped: [] };
	if (!existsSync(opts.from)) throw new Error(`no skills directory at ${opts.from}`);
	if (!existsSync(opts.out)) mkdirSync(opts.out, { recursive: true });
	for (const entry of readdirSync(opts.from, { withFileTypes: true })) {
		if (!entry.isDirectory()) continue;
		const name = entry.name;
		if (!inFamily(name)) continue;
		if (opts.only && !opts.only.includes(name)) {
			result.skipped.push(name);
			continue;
		}
		const source = join(opts.from, name, "SKILL.md");
		if (!existsSync(source)) {
			result.skipped.push(name);
			continue;
		}
		const skill = parseSkill(readFileSync(source, "utf8"));
		const text = opts.harness === "claude" ? renderClaudeCommand(skill) : renderPlainPrompt(skill);
		const dest = join(opts.out, `${name}.md`);
		writeFileSync(dest, text, "utf8");
		result.written.push(dest);
	}
	return result;
}

function main(argv: string[]): number {
	let from = join(ROOT, "packages/skills");
	let out = "";
	let harness: "claude" | "prompt" = "claude";
	let only: string[] | undefined;
	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i];
		if (arg === "--from") from = resolve(argv[++i] ?? "");
		else if (arg === "--out") out = resolve(argv[++i] ?? "");
		else if (arg === "--harness") harness = (argv[++i] ?? "") as "claude" | "prompt";
		else if (arg === "--only") only = (argv[++i] ?? "").split(",").filter(Boolean);
		else {
			console.error(`render-commands: unknown argument ${arg}`);
			console.error(
				"usage: render-commands.ts --out <dir> [--from <dir>] [--harness claude|prompt] [--only a,b]",
			);
			return 2;
		}
	}
	if (!out) {
		console.error("render-commands: --out <dir> is required");
		return 2;
	}
	if (harness !== "claude" && harness !== "prompt") {
		console.error(`render-commands: unknown harness ${harness}`);
		return 2;
	}
	try {
		const result = renderCommands({ from, out, harness, only });
		console.log(`render-commands: ${result.written.length} written to ${out} (${harness})`);
		if (result.skipped.length > 0) console.log(`render-commands: ${result.skipped.length} skipped`);
		return 0;
	} catch (err) {
		console.error(`render-commands: ${(err as Error).message}`);
		return 3;
	}
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
	process.exitCode = main(process.argv.slice(2));
}
