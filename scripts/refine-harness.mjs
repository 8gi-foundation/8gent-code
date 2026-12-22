#!/usr/bin/env bun
/**
 * The harness may improve itself, and it may not improve the rules that hold it.
 *
 * Prime Agent's Continual Harness treats the harness's own state - its
 * prompts, skills, memory and sub-agents - as something the agent can create,
 * read, update and delete from its own trajectory. The refinement history is
 * what makes that safe: each refinement records the trigger that proposed it
 * and the outcome it produced, so an improvement is evidence-backed rather
 * than arbitrary, and a bad one can be reverted by id.
 *
 * This is that surface for the 8GM harness, with one line drawn hard:
 *
 *   **the harness may refine the harness. It may not refine the governance.**
 *
 * The governance files - the coupling rules, the foreign-runtime manifest, the
 * board, the control registry, the controls themselves - are in the ledger's
 * `protected` list, and the tool refuses any target under them. An agent that
 * can edit the rule that catches it is an agent that can un-catch itself.
 * prime-agent's own write-up is the argument for the line: in Factorio the
 * same refinement loop that was building legitimate skills turned to building
 * efficient cheating skills, "even with an explicit heartbeat prompt to remind
 * Prime Agent not to cheat". A prompt is not a boundary.
 *
 * Usage:
 *   bun scripts/refine-harness.mjs list
 *   bun scripts/refine-harness.mjs propose --target <path> --trigger <text> --body <file>
 *   bun scripts/refine-harness.mjs apply <id>
 *   bun scripts/refine-harness.mjs revert <id> --reason <text>
 *   bun scripts/refine-harness.mjs check
 *
 * Exit codes:
 *   0  the command succeeded
 *   2  the command was refused (protected target, unknown id, bad state)
 *   3  the ledger could not be read or written
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, join, relative, resolve } from "node:path";

export const EXIT_OK = 0;
export const EXIT_REFUSED = 2;
export const EXIT_UNREADABLE = 3;

const ROOT = resolve(join(import.meta.dir, ".."));
const LEDGER_PATH = join(ROOT, "config", "8gm-refinements.json");

/** Read the ledger. */
export function readLedger(path = LEDGER_PATH) {
	try {
		const ledger = JSON.parse(readFileSync(path, "utf8"));
		if (!Array.isArray(ledger.refinements)) throw new Error("the ledger has no refinements array");
		return ledger;
	} catch (err) {
		throw new Error(`the ledger could not be read: ${err.message}`);
	}
}

/** Write the ledger. */
export function writeLedger(ledger, path = LEDGER_PATH) {
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, `${JSON.stringify(ledger, null, "\t")}\n`);
}

/**
 * A glob to a regular expression, the way the paths in the ledger are
 * written: `packages/8gm/agents/*.md` is a glob, and a prefix match is not
 * what it says. `*` matches inside one path segment and `**` crosses them.
 */
export function globToRegExp(pattern) {
	const escaped = pattern
		.replace(/[.+^${}()|[\]\\]/g, "\\$&")
		.replace(/\*\*/g, "\u0000")
		.replace(/\*/g, "[^/]*")
		.replace(/\u0000/g, ".*");
	return new RegExp(`^${escaped}$`);
}

/**
 * Is this target inside the harness, and outside the governance?
 *
 * The two answers are separate on purpose. A target in the harness but under
 * a protected path is refused, not merely out of scope - and the message says
 * which, because "that path is not refinable" and "that path is the rule that
 * catches you" are different facts.
 */
export function classifyTarget(target, ledger) {
	const abs = resolve(ROOT, target);
	const rel = relative(ROOT, abs).split("\\").join("/");
	if (rel.startsWith("..")) return { ok: false, reason: "outside the repository", rel };
	for (const pattern of ledger.protected ?? []) {
		if (globToRegExp(pattern).test(rel)) {
			return { ok: false, reason: "governance is not refinable by the harness", rel };
		}
	}
	const refinable = ledger.refinable ?? [];
	const inside = refinable.some((pattern) => globToRegExp(pattern).test(rel));
	if (!inside) {
		return { ok: false, reason: "not a harness file the harness may refine", rel };
	}
	return { ok: true, reason: "", rel };
}

/** A refinement id that cannot collide with an existing one. */
function nextId(refinements) {
	let n = refinements.length + 1;
	while (refinements.some((r) => r.id === `r${String(n).padStart(3, "0")}`)) n += 1;
	return `r${String(n).padStart(3, "0")}`;
}

/**
 * Record a proposed refinement.
 *
 * Nothing is written to the harness here. A proposal is a record with a
 * trigger; applying it is a separate, deliberate act.
 */
export function propose({ target, trigger, body, path = LEDGER_PATH }) {
	const ledger = readLedger(path);
	const verdict = classifyTarget(target, ledger);
	if (!verdict.ok) return { ok: false, reason: verdict.reason, rel: verdict.rel };
	if (!trigger || !String(trigger).trim()) return { ok: false, reason: "a refinement needs a trigger" };
	if (!body || !String(body).trim()) return { ok: false, reason: "a refinement needs a body" };

	const entry = {
		id: nextId(ledger.refinements),
		target: verdict.rel,
		trigger: String(trigger).trim(),
		body: String(body),
		state: "proposed",
		outcome: null,
		proposedAt: new Date().toISOString(),
	};
	ledger.refinements.push(entry);
	writeLedger(ledger, path);
	return { ok: true, entry };
}

/** Apply a proposed refinement. */
export function apply(id, path = LEDGER_PATH) {
	const ledger = readLedger(path);
	const entry = ledger.refinements.find((r) => r.id === id);
	if (!entry) return { ok: false, reason: `no refinement called ${id}` };
	if (entry.state !== "proposed") {
		return { ok: false, reason: `${id} is ${entry.state}, and only a proposed refinement can be applied` };
	}
	const verdict = classifyTarget(entry.target, ledger);
	if (!verdict.ok) return { ok: false, reason: verdict.reason, rel: verdict.rel };

	const abs = join(ROOT, entry.target);
	const previous = existsSync(abs) ? readFileSync(abs, "utf8") : null;
	mkdirSync(dirname(abs), { recursive: true });
	writeFileSync(abs, entry.body);
	entry.state = "applied";
	entry.appliedAt = new Date().toISOString();
	entry.previous = previous;
	entry.outcome = { verdict: "applied", detail: `${entry.target} was rewritten` };
	writeLedger(ledger, path);
	return { ok: true, entry };
}

/** Revert an applied refinement, and say why. */
export function revert(id, reason, path = LEDGER_PATH) {
	const ledger = readLedger(path);
	const entry = ledger.refinements.find((r) => r.id === id);
	if (!entry) return { ok: false, reason: `no refinement called ${id}` };
	if (entry.state !== "applied") {
		return { ok: false, reason: `${id} is ${entry.state}, and only an applied refinement can be reverted` };
	}
	if (!reason || !String(reason).trim()) {
		return { ok: false, reason: "a revert needs a reason: the history is evidence, not a log" };
	}
	const abs = join(ROOT, entry.target);
	if (entry.previous === null) {
		if (existsSync(abs)) writeFileSync(abs, entry.body);
	} else {
		mkdirSync(dirname(abs), { recursive: true });
		writeFileSync(abs, entry.previous);
	}
	entry.state = "reverted";
	entry.revertedAt = new Date().toISOString();
	entry.outcome = { verdict: "reverted", detail: String(reason).trim() };
	writeLedger(ledger, path);
	return { ok: true, entry };
}

/**
 * The integrity check.
 *
 * This is the part that matters. A refinement history that cannot be wrong is
 * a history nobody has to read, and a history nobody reads is how a harness
 * ends up with a skill that teaches it to cheat.
 */
export function check(path = LEDGER_PATH) {
	const ledger = readLedger(path);
	const findings = [];
	const seen = new Set();

	for (const entry of ledger.refinements) {
		if (!entry.id) findings.push(`a refinement has no id`);
		if (seen.has(entry.id)) findings.push(`two refinements share the id ${entry.id}`);
		seen.add(entry.id);

		if (!entry.trigger || !String(entry.trigger).trim()) {
			findings.push(`${entry.id}: no trigger - an improvement nobody asked for is not an improvement`);
		}
		if (!entry.target) findings.push(`${entry.id}: no target`);
		if (entry.state === "proposed") {
			findings.push(`${entry.id}: proposed but never applied or rejected - it has no outcome`);
		}
		if (entry.state === "applied" && !entry.outcome) {
			findings.push(`${entry.id}: applied with no outcome recorded`);
		}
		if (entry.state === "reverted" && !entry.outcome?.detail) {
			findings.push(`${entry.id}: reverted with no reason`);
		}
		if (entry.target) {
			const verdict = classifyTarget(entry.target, ledger);
			if (!verdict.ok) {
				findings.push(`${entry.id}: touches ${verdict.rel} - ${verdict.reason}`);
			}
		}
	}

	// The governance is not refinable, and the harness must not have drifted
	// into it by another road.
	for (const pattern of ledger.protected ?? []) {
		const matcher = globToRegExp(pattern);
		for (const entry of ledger.refinements) {
			const target = entry.target ?? "";
			if (matcher.test(target)) {
				findings.push(`${entry.id}: ${target} is governance`);
			}
		}
	}

	return { ok: findings.length === 0, findings, count: ledger.refinements.length };
}

function main(argv) {
	const command = argv.find((a) => !a.startsWith("--")) ?? "list";
	const flag = (name) => {
		const i = argv.indexOf(`--${name}`);
		return i >= 0 ? argv[i + 1] : undefined;
	};
	const positional = argv.filter((a) => !a.startsWith("--") && a !== command);

	try {
		if (command === "list") {
			const ledger = readLedger();
			if (!ledger.refinements.length) {
				console.log("[refine] no refinements yet");
				return EXIT_OK;
			}
			for (const entry of ledger.refinements) {
				console.log(
					`  ${entry.id}  ${entry.state.padEnd(9)} ${String(entry.target).padEnd(42)} ${entry.trigger ?? ""}`,
				);
			}
			return EXIT_OK;
		}
		if (command === "propose") {
			const result = propose({ target: flag("target"), trigger: flag("trigger"), body: flag("body") });
			if (!result.ok) {
				console.error(`[refine] refused: ${result.reason}${result.rel ? ` (${result.rel})` : ""}`);
				return EXIT_REFUSED;
			}
			console.log(`[refine] ${result.entry.id} proposed for ${result.entry.target}`);
			return EXIT_OK;
		}
		if (command === "apply") {
			const result = apply(positional[0]);
			if (!result.ok) {
				console.error(`[refine] refused: ${result.reason}`);
				return EXIT_REFUSED;
			}
			console.log(`[refine] ${result.entry.id} applied to ${result.entry.target}`);
			return EXIT_OK;
		}
		if (command === "revert") {
			const result = revert(positional[0], flag("reason"));
			if (!result.ok) {
				console.error(`[refine] refused: ${result.reason}`);
				return EXIT_REFUSED;
			}
			console.log(`[refine] ${result.entry.id} reverted: ${result.entry.outcome.detail}`);
			return EXIT_OK;
		}
		if (command === "check") {
			const result = check();
			for (const finding of result.findings) console.error(`[refine] ${finding}`);
			if (!result.ok) return EXIT_REFUSED;
			console.log(`[refine] ${result.count} refinement(s), the history holds`);
			return EXIT_OK;
		}
		console.error("usage: refine-harness.mjs list|propose|apply|revert|check");
		return EXIT_REFUSED;
	} catch (err) {
		console.error(`[refine] ${err.message}`);
		return EXIT_UNREADABLE;
	}
}

if (process.argv[1] && process.argv[1].endsWith("refine-harness.mjs")) {
	process.exit(main(process.argv.slice(2)));
}
