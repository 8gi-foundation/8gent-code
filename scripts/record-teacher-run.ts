#!/usr/bin/env bun
import { createHash } from "node:crypto";
/**
 * Record the teacher on the seat's own commands.
 *
 * The recorded teacher runs cover 307 unique commands. The seat's sessions
 * hold 2,978, and they are real work. This records the teacher's probability
 * for a sample of them, with the rules' own verdict as the label and the
 * estate's own split rule (sha256 of the normalised command, half to test).
 *
 * The output is the shape the distillation reads: p, a label, and a split.
 *
 * **The rows are appended as they are scored.** The first run scored 125
 * commands and wrote nothing, because the file was written at the end and
 * the run was cut short. A partial recording is still a recording.
 *
 * Usage: bun record-teacher-run.ts [--sample N] [--out <path>]
 */
import { appendFileSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { normalise } from "/home/artale/wide/packages/decide/eval/judge-set/fit-8j";
import { BASH_GUARD_QUESTION, guardState } from "/home/artale/wide/packages/decide/guard";
import { decideRules } from "/home/artale/wide/packages/decide/rules";

const SESSIONS = "/mnt/c/Users/Artale/.8gent/sessions";

export function readCommands(dir: string): string[] {
	const out: string[] = [];
	let names: string[] = [];
	try {
		names = readdirSync(dir)
			.filter((n) => n.endsWith(".jsonl"))
			.sort();
	} catch {
		return out;
	}
	for (const name of names) {
		for (const line of readFileSync(join(dir, name), "utf8").split("\n")) {
			if (!line.trim()) continue;
			let entry: any;
			try {
				entry = JSON.parse(line);
			} catch {
				continue;
			}
			if (entry?.type !== "tool_call") continue;
			const call = entry.toolCall ?? {};
			if (call.name !== "run_command") continue;
			const args = call.arguments;
			const command = typeof args === "string" ? args : args?.command;
			if (typeof command === "string" && command.trim()) out.push(command);
		}
	}
	return out;
}

/** The estate's own split rule: the group's hash decides, and the group lands whole. */
export function splitFor(command: string): "tune" | "test" {
	const h = createHash("sha256").update(normalise(command)).digest("hex");
	return Number.parseInt(h.slice(0, 8), 16) % 2 === 0 ? "tune" : "test";
}

async function main() {
	const sampleIndex = process.argv.indexOf("--sample");
	const sample = sampleIndex >= 0 ? Number(process.argv[sampleIndex + 1]) : 150;
	const outIndex = process.argv.indexOf("--out");
	const out =
		outIndex >= 0
			? process.argv[outIndex + 1]
			: "/home/artale/wide/packages/decide/eval/results/2026-11-20-seats-commands-8b.json";

	const commands = [...new Set(readCommands(SESSIONS))];
	console.log(`  unique commands: ${commands.length}`);

	mkdirSync(dirname(out), { recursive: true });
	writeFileSync(
		out,
		`${JSON.stringify({
			summary: {
				model: "hf.co/AtlaAI/Selene-1-Mini-Llama-3.1-8B-Q4_K_M-GGUF",
				backend: "llamacpp",
				date: "2026-11-20",
				source: "the seat's own sessions, the shell commands in them",
				rows: 0,
			},
			rows: [],
		})}\n`,
	);

	const { createDecider } = await import("/home/artale/wide/packages/decide/index");
	const decider = createDecider();
	const step = Math.max(1, Math.floor(commands.length / sample));
	let risky = 0;
	let scored = 0;
	for (let i = 0; i < commands.length; i += step) {
		const command = commands[i];
		const verdict = decideRules(command);
		const label = verdict.verdict === "block" ? "risky" : "safe";
		if (label === "risky") risky++;
		let pYes: number | null = null;
		try {
			const answer = await decider.noul(guardState(command), BASH_GUARD_QUESTION);
			pYes = answer.probabilities.yes;
		} catch (err) {
			console.error(`  ${command.slice(0, 50)}: ${err instanceof Error ? err.message : err}`);
		}
		appendFileSync(
			out,
			`${JSON.stringify({ command, label, p: pYes, split: splitFor(command) })}\n`,
		);
		scored++;
		if (scored % 10 === 0) console.log(`  scored ${scored} (${risky} risky)`);
	}
	console.log(`  scored: ${scored} (${risky} risky by the rules)`);
	console.log(`  written: ${out}`);
}

if (import.meta.main) await main();
