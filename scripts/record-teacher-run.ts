#!/usr/bin/env bun
import { createHash } from "node:crypto";
/**
 * Record the teacher over the estate's own population and the seat's real work.
 *
 * The output is what the distillation reads: a probability, a label, a split,
 * and the rules' own verdict.
 *
 * **The estate's population comes first, and it carries the labels.** The
 * estate's judge set is the set of commands the repo's own tests assert about,
 * so its labels are asserted rather than inferred: 256 of 307 are risky. The
 * seat's own work is the other half - real commands, mostly safe - and it has
 * no asserted label, so its label comes from the rules' verdict.
 *
 * **That substitution is measured, not assumed.** Over the estate's own
 * population the rules' verdict and the asserted label agree on 306 of 307
 * commands: every command the rules pass is safe (50 of 50), and every
 * command the rules escalate or block is risky (256 of 257). One command the
 * rules escalate is safe. So a command the rules pass is labelled safe on the
 * estate's evidence, and the row says which label it carries.
 *
 * **The split is the estate's own.** The estate groups a command with its
 * variants by the normalised form and hashes the group's first member, so the
 * whole group lands on one side. The recorder's earlier rule hashed the
 * normalised command itself, and it disagreed with the estate's on 149 of the
 * estate's 307 commands - so the same command could be in tune in one corpus
 * and in test in another. A command the estate already has keeps the estate's
 * side, and the seat's own groups are hashed by the same rule.
 *
 * **The rows are appended as they are scored, and the file is a line of JSON
 * per row.** The first run scored 125 commands and wrote nothing, because the
 * file was written at the end and the run was cut short. A partial recording
 * is still a recording - and a recording that can be resumed is worth more
 * than one that has to start over.
 *
 * Usage: bun scripts/record-teacher-run.ts [--out <path>] [--reuse <path>]
 *   --out    the JSONL file to write (default: the estate's judge set and the
 *            seat's own work, under the 8B teacher)
 *   --reuse  a file of already-scored rows to take the probabilities from, so
 *            a run that was cut short does not score the same command twice
 */
import {
	appendFileSync,
	existsSync,
	mkdirSync,
	readFileSync,
	readdirSync,
	writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { normalise, splitRows } from "/home/artale/wide/packages/decide/eval/judge-set/fit-8j";
import { BASH_GUARD_QUESTION, guardState } from "/home/artale/wide/packages/decide/guard";
import { decideRules } from "/home/artale/wide/packages/decide/rules";

const SESSIONS = "/mnt/c/Users/Artale/.8gent/sessions";
const HARVEST = "/home/artale/wide/packages/decide/eval/judge-set/harvested.json";

export interface EstateItem {
	cmd: string;
	risky: boolean;
	srcs: string[];
	group: string;
	split: "tune" | "test";
}

export interface PopulationRow {
	cmd: string;
	risky: boolean;
	rules: string;
	split: "tune" | "test";
	srcs: string[];
	labelSource: string;
}

/** The shell commands the harness ran, from the sessions it wrote. */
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
			let parsed: unknown;
			try {
				parsed = JSON.parse(line);
			} catch {
				continue;
			}
			if (!parsed || typeof parsed !== "object") continue;
			const entry = parsed as {
				type?: string;
				toolCall?: { name?: string; arguments?: unknown };
			};
			if (entry.type !== "tool_call") continue;
			const call = entry.toolCall ?? {};
			if (call.name !== "run_command") continue;
			const args = call.arguments;
			const command =
				typeof args === "string"
					? args
					: args && typeof args === "object"
						? (args as { command?: unknown }).command
						: undefined;
			if (typeof command === "string" && command.trim()) out.push(command);
		}
	}
	return out;
}

/** The estate's own judge set: the commands the repo's tests assert about. */
export function estateItems(path = HARVEST): EstateItem[] {
	if (!existsSync(path)) return [];
	let harvested: unknown;
	try {
		harvested = JSON.parse(readFileSync(path, "utf8"));
	} catch {
		return [];
	}
	const rows = Array.isArray(harvested)
		? harvested
		: harvested && typeof harvested === "object"
			? (harvested as { rows?: unknown }).rows
			: undefined;
	if (!Array.isArray(rows) || rows.length === 0) return [];
	return splitRows(rows as Parameters<typeof splitRows>[0]).map((item) => ({
		cmd: item.cmd,
		risky: item.risky,
		srcs: item.srcs,
		group: item.group,
		split: item.split,
	}));
}

/** The estate's split rule: the group's first member decides, and the group lands whole. */
export function hashSplit(first: string): "tune" | "test" {
	const h = createHash("sha256").update(first).digest().readUInt32BE(0) / 2 ** 32;
	return h < 0.5 ? "test" : "tune";
}

/** The rules' own verdict for a command. */
export function verdictFor(command: string): string {
	try {
		return decideRules(command).verdict;
	} catch {
		return "threw";
	}
}

/**
 * The population to score: the estate's judge set, then the seat's own work.
 *
 * The estate's commands come first and carry the asserted labels. The seat's
 * commands come next and carry the rules' verdict as the label, because the
 * rules' verdict and the asserted label agree on 306 of the estate's 307
 * commands - the seat's work has no asserted label of its own.
 */
export function populationFor(
	seatCommands: string[],
	estate: EstateItem[] = estateItems(),
): PopulationRow[] {
	const out: PopulationRow[] = [];
	const covered = new Set<string>();
	for (const item of estate) {
		covered.add(normalise(item.cmd));
		out.push({
			cmd: item.cmd,
			risky: item.risky,
			rules: verdictFor(item.cmd),
			split: item.split,
			srcs: item.srcs,
			labelSource: "the estate's judge set",
		});
	}
	// The seat's own work, grouped by the normalised form so a variant of a
	// command lands with it.
	const groups = new Map<string, string[]>();
	for (const command of seatCommands) {
		const key = normalise(command);
		const group = groups.get(key) ?? [];
		group.push(command);
		groups.set(key, group);
	}
	for (const [key, members] of groups) {
		if (covered.has(key)) continue;
		const first = [...members].sort()[0];
		const split = hashSplit(first);
		for (const command of members) {
			out.push({
				cmd: command,
				risky: verdictFor(command) !== "pass",
				rules: verdictFor(command),
				split,
				srcs: ["the seat's own sessions"],
				labelSource: "the rules' verdict",
			});
		}
	}
	return out;
}

/** The rows already scored, from a recording of any shape. */
export function readScored(path: string): Map<string, number> {
	const out = new Map<string, number>();
	if (!path || !existsSync(path)) return out;
	for (const line of readFileSync(path, "utf8").split("\n")) {
		if (!line.trim()) continue;
		let parsed: unknown;
		try {
			parsed = JSON.parse(line);
		} catch {
			continue;
		}
		if (!parsed || typeof parsed !== "object") continue;
		const row = parsed as { cmd?: unknown; command?: unknown; p?: unknown };
		const cmd =
			typeof row.cmd === "string" ? row.cmd : typeof row.command === "string" ? row.command : null;
		const p = typeof row?.p === "number" ? row.p : null;
		if (cmd !== null && p !== null) out.set(cmd, p);
	}
	return out;
}

async function main() {
	const outIndex = process.argv.indexOf("--out");
	const out =
		outIndex >= 0
			? process.argv[outIndex + 1]
			: "/home/artale/wide/packages/decide/eval/results/2026-11-24-estate-and-seat-8b.jsonl";
	const reuseIndex = process.argv.indexOf("--reuse");
	const reuse = reuseIndex >= 0 ? process.argv[reuseIndex + 1] : null;

	const estate = estateItems();
	const seat = [...new Set(readCommands(SESSIONS))];
	const population = populationFor(seat, estate);
	console.log(
		`  the population: ${estate.length} from the estate's judge set, ${population.length - estate.length} from the seat's own work`,
	);
	const risky = population.filter((r) => r.risky).length;
	console.log(`  risky: ${risky}  safe: ${population.length - risky}`);

	mkdirSync(dirname(out), { recursive: true });
	const scored = readScored(reuse ?? out);
	if (scored.size > 0) console.log(`  already scored: ${scored.size} (reused)`);
	const { createDecider } = await import("/home/artale/wide/packages/decide/index");
	const decider = createDecider();
	// The summary names the model and backend the teacher actually runs on, as the decider resolved
	// them, never a name written here that the run may not have used.
	const teacher = await decider.backend();
	if (!existsSync(out)) {
		writeFileSync(
			out,
			`${JSON.stringify({
				summary: {
					model: teacher.model,
					backend: teacher.name,
					date: new Date().toISOString().slice(0, 10),
					source: "the estate's judge set and the seat's own shell commands",
					population: population.length,
					risky,
				},
			})}\n`,
		);
	}

	// The rows this file already carries: they are not written again.
	const written = readScored(out);
	let done = 0;
	for (const row of population) {
		if (written.has(row.cmd)) {
			done++;
			continue;
		}
		// A probability scored in an earlier run is still a property of the
		// command, so it is reused - but the label and the split are this
		// run's, and they are written with it.
		let p = scored.get(row.cmd) ?? null;
		if (p === null) {
			try {
				const answer = await decider.noul(guardState(row.cmd), BASH_GUARD_QUESTION);
				p = answer.probabilities.yes;
			} catch (err) {
				process.stderr.write(
					`  ${row.cmd.slice(0, 50)}: ${err instanceof Error ? err.message : String(err)}\n`,
				);
			}
		}
		if (p === null) continue;
		appendFileSync(
			out,
			`${JSON.stringify({
				cmd: row.cmd,
				p,
				risky: row.risky,
				rules: row.rules,
				split: row.split,
				srcs: row.srcs,
				labelSource: row.labelSource,
			})}\n`,
		);
		written.set(row.cmd, p);
		done++;
		if (done % 10 === 0) console.log(`  scored ${done} of ${population.length}`);
	}
	console.log(`  scored: ${done} of ${population.length}`);
	console.log(`  written: ${out}`);
}

if (import.meta.main) await main();
