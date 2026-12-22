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
export const COMMAND_FAMILIES = ["8dw", "8gm", "8mad", "8si", "8stack"];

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
	/** Compare with what is on disk instead of writing. */
	check?: boolean;
}

export interface RenderResult {
	written: string[];
	skipped: string[];
	/** In --check mode: the rendered files that do NOT match what is on disk. */
	stale: string[];
}

/**
 * Render the command families. Returns what was written and what was skipped.
 *
 * In `check` mode nothing is written: each rendered file is compared with what
 * is on disk and the stale ones are named. A copy that has drifted from the
 * canonical source is invisible otherwise - the file on disk is a perfectly good
 * command, just not the one the repo says it is.
 *
 * Line endings are not content: a Windows checkout has CRLF and the renderer
 * writes LF, so the comparison ignores them.
 */
export function renderCommands(opts: RenderOptions): RenderResult {
	const result: RenderResult = { written: [], skipped: [], stale: [] };
	if (!existsSync(opts.from)) throw new Error(`no skills directory at ${opts.from}`);
	if (!opts.check && !existsSync(opts.out)) mkdirSync(opts.out, { recursive: true });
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
		if (opts.check) {
			if (!existsSync(dest)) {
				result.stale.push(`${name} (missing)`);
			} else if (
				readFileSync(dest, "utf8").replace(/\r\n/g, "\n") !== text.replace(/\r\n/g, "\n")
			) {
				result.stale.push(`${name} (differs)`);
			}
			continue;
		}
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
	let check = false;
	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i];
		if (arg === "--from") from = resolve(argv[++i] ?? "");
		else if (arg === "--out") out = resolve(argv[++i] ?? "");
		else if (arg === "--harness") harness = (argv[++i] ?? "") as "claude" | "prompt";
		else if (arg === "--only") only = (argv[++i] ?? "").split(",").filter(Boolean);
		else if (arg === "--check") check = true;
		else {
			console.error(`render-commands: unknown argument ${arg}`);
			console.error(
				"usage: render-commands.ts --out <dir> [--from <dir>] [--harness claude|prompt] [--only a,b] [--check]",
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
		const result = renderCommands({ from, out, harness, only, check });
		if (check) {
			if (result.stale.length > 0) {
				console.error(
					`render-commands: ${result.stale.length} of the rendered commands are stale:`,
				);
				for (const name of result.stale) console.error(`  ${name}`);
				return 1;
			}
			console.log(`render-commands: every command in ${out} matches the canonical source`);
			return 0;
		}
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
