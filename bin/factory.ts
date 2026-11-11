#!/usr/bin/env bun
/**
 * The factory's deterministic spine.
 *
 * Every mutation of a task goes through packages/factory/job.ts, and nothing
 * else writes a job file. That is the whole point: the ZazenCodes factory keeps
 * its state in one file that only one writer touches, and refuses illegal state
 * moves. Here the file is also the claim lock, so two workers cannot hold one
 * task - which is what produced three double-dispatches on 2026-11-10.
 *
 * This command knows nothing about models, providers or harnesses. It records
 * what happened; the factory's routing decides what happens next.
 *
 *   factory list
 *   factory create <id> --title <t> [--source <s>]
 *   factory show <id>
 *   factory advance <id> --to <state> [--by <who>] [--note <note>]
 *   factory claim <id> --worker <worker>
 *   factory release <id>
 *   factory round <id> --reviewer <r> --verdict pass|fail [--finding <f> ...]
 *   factory ask <id> --question <q> --reason <r> [--by <who>]
 *   factory answer <id> --answer <a> [--by <who>]
 *   factory cost <id> --model <m> --usd <n>
 *
 * --json prints the job as JSON instead of a summary.
 *
 * Exit codes
 *   0  done
 *   2  usage error
 *   3  the task does not exist, or the move was refused
 */
import {
	answerHuman,
	appendRound,
	askHuman,
	claimJob,
	createJob,
	listJobs,
	readJob,
	recordCost,
	releaseJob,
	transition,
	writeJob,
} from "../packages/factory/job.js";
import type { JobFile, JobState } from "../packages/factory/job.js";

const USAGE = `usage: factory <command> [args]

  list                                  every task, newest first
  create <id> --title <t> [--source <s>]
  show <id>
  advance <id> --to <state> --by <worker> [--note <note>]
  claim <id> --worker <worker>
  release <id>
  round <id> --reviewer <r> --verdict pass|fail --by <worker> [--finding <f> ...]
  ask <id> --question <q> --reason <r> --by <worker>
  answer <id> --answer <a> --by <worker>
  cost <id> --model <m> --usd <n> --by <worker>

Every command that changes a task needs --by, and it must name the worker
holding the claim. That is the point of the claim: the file is the lock, and
the worker's name is the key. A command with an implicit identity would make
the lock advisory.
`;

interface Args {
	positional: string[];
	flags: Map<string, string[]>;
}

class UsageError extends Error {}

function parseArgs(argv: string[]): Args {
	const positional: string[] = [];
	const flags = new Map<string, string[]>();
	for (let i = 0; i < argv.length; i++) {
		const a = argv[i];
		if (a.startsWith("--")) {
			const key = a.slice(2);
			const next = argv[i + 1];
			if (next === undefined || next.startsWith("--")) {
				flags.set(key, [...(flags.get(key) ?? []), "true"]);
			} else {
				flags.set(key, [...(flags.get(key) ?? []), next]);
				i++;
			}
		} else {
			positional.push(a);
		}
	}
	return { positional, flags };
}

function one(args: Args, name: string): string | undefined {
	return args.flags.get(name)?.[0];
}

function many(args: Args, name: string): string[] {
	return args.flags.get(name) ?? [];
}

function requireOne(args: Args, name: string): string {
	const v = one(args, name);
	if (v === undefined) throw new UsageError(`--${name} is required`);
	return v;
}

/** The one-line summary. The full record is in the file. */
function summary(job: JobFile): string {
	const block = job.block && !job.block.answer ? ` [waiting: ${job.block.question}]` : "";
	const claim = job.claim ? ` [claimed by ${job.claim.worker}]` : "";
	return (
		`${job.id}  ${job.state}${claim}${block}\n` +
		`  ${job.title}\n` +
		`  rounds: ${job.rounds.length}   cost: $${job.cost.total_usd.toFixed(4)}` +
		`   lastRun: ${job.timing.ended_at ?? job.timing.created_at}\n` +
		`  file: ${job.id}.json`
	);
}

export function run(argv: string[]): { code: number; out: string } {
	const args = parseArgs(argv);
	const command = args.positional.shift() ?? "";
	const json = args.flags.has("json");
	try {
		switch (command) {
			case "list": {
				const jobs = listJobs();
				if (json) return { code: 0, out: JSON.stringify(jobs, null, 2) };
				return { code: 0, out: jobs.length === 0 ? "no tasks" : jobs.map(summary).join("\n\n") };
			}
			case "create": {
				const id = args.positional[0];
				if (!id) throw new UsageError("create needs a task id");
				if (readJob(id)) {
					// A refusal, not a usage error: the command was well formed and
					// the task is already there.
					return { code: 3, out: `factory: task ${id} already exists` };
				}
				const job = createJob({
					id,
					title: requireOne(args, "title"),
					source: one(args, "source"),
				});
				writeJob(job);
				return { code: 0, out: summary(job) };
			}
			case "show": {
				const id = args.positional[0];
				if (!id) throw new UsageError("show needs a task id");
				const job = readJob(id);
				if (!job) return { code: 3, out: `no task ${id}` };
				return { code: 0, out: json ? JSON.stringify(job, null, 2) : summary(job) };
			}
			case "advance": {
				const id = args.positional[0];
				if (!id) throw new UsageError("advance needs a task id");
				const job = readJob(id);
				if (!job) return { code: 3, out: `no task ${id}` };
				const next = transition(job, requireOne(args, "to") as JobState, requireOne(args, "by"), {
					note: one(args, "note"),
				});
				writeJob(next);
				return { code: 0, out: summary(next) };
			}
			case "claim": {
				const id = args.positional[0];
				if (!id) throw new UsageError("claim needs a task id");
				return { code: 0, out: summary(claimJob(id, requireOne(args, "worker"))) };
			}
			case "release": {
				const id = args.positional[0];
				if (!id) throw new UsageError("release needs a task id");
				return { code: 0, out: summary(releaseJob(id)) };
			}
			case "round": {
				const id = args.positional[0];
				if (!id) throw new UsageError("round needs a task id");
				const job = readJob(id);
				if (!job) return { code: 3, out: `no task ${id}` };
				const verdict = requireOne(args, "verdict");
				if (verdict !== "pass" && verdict !== "fail") {
					throw new UsageError("--verdict must be pass or fail");
				}
				const next = appendRound(
					job,
					{
						reviewer: requireOne(args, "reviewer"),
						verdict,
						findings: many(args, "finding"),
					},
					requireOne(args, "by"),
				);
				writeJob(next);
				return { code: 0, out: summary(next) };
			}
			case "ask": {
				const id = args.positional[0];
				if (!id) throw new UsageError("ask needs a task id");
				const job = readJob(id);
				if (!job) return { code: 3, out: `no task ${id}` };
				const next = askHuman(job, {
					question: requireOne(args, "question"),
					reason: requireOne(args, "reason"),
					by: requireOne(args, "by"),
				});
				writeJob(next);
				return { code: 0, out: summary(next) };
			}
			case "answer": {
				const id = args.positional[0];
				if (!id) throw new UsageError("answer needs a task id");
				const job = readJob(id);
				if (!job) return { code: 3, out: `no task ${id}` };
				const next = answerHuman(job, {
					answer: requireOne(args, "answer"),
					by: requireOne(args, "by"),
				});
				writeJob(next);
				return { code: 0, out: summary(next) };
			}
			case "cost": {
				const id = args.positional[0];
				if (!id) throw new UsageError("cost needs a task id");
				const job = readJob(id);
				if (!job) return { code: 3, out: `no task ${id}` };
				const usd = Number(requireOne(args, "usd"));
				if (!Number.isFinite(usd)) throw new UsageError("--usd must be a number");
				const next = recordCost(job, requireOne(args, "model"), usd, requireOne(args, "by"));
				writeJob(next);
				return { code: 0, out: summary(next) };
			}
			case "":
			case "help":
			case "--help":
				return { code: 0, out: USAGE };
			default:
				throw new UsageError(`unknown command ${command}`);
		}
	} catch (err) {
		if (err instanceof UsageError) return { code: 2, out: `factory: ${err.message}\n\n${USAGE}` };
		// The module's own messages already say "factory:".
		return { code: 3, out: (err as Error).message };
	}
}

export function main(argv: string[]): number {
	const { code, out } = run(argv);
	if (out) process.stdout.write(`${out}\n`);
	return code;
}

if (import.meta.main) {
	process.exitCode = main(process.argv.slice(2));
}
