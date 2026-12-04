/**
 * Escalation: what the agent cannot decide, said so that a person can.
 *
 * The fourth verb. `sense` and `diff` shipped as doctor and runs; `hold` is the guards. This
 * is the one that decides whether the tool is a platform agent or a clever CLI: an agent
 * that can observe and cannot escalate makes a human read logs to find their own work.
 *
 * Three rules, and they are the whole design:
 *
 *  1. EVIDENCE, NOT A WORRY. Every need carries a sentence the agent MEASURED - the check's
 *     own detail. An item that cannot point at a measurement is not a need, it is an opinion.
 *  2. NAME WHY IT IS NOT THE AGENT'S. Access, authority, spend, or topology - and the label
 *     must match the reason. A 401 is access; a container that cannot route is topology.
 *  3. NAME THE OPTIONS. The human should be choosing between things, not starting an
 *     investigation.
 *
 * And the rule that keeps it honest, which an independent review had to enforce twice:
 * THE ALL-CLEAR IS A DERIVATION, NEVER A SENTENCE. "Nothing needs you" is only allowed when
 * this module can see that no check failed - so the count of checks it could NOT escalate
 * travels with the needs, and the claim is computed from it. Printing "no check failed"
 * while a check failed is the exact defect this section exists to remove.
 */

import type { EnvCheck } from "./doctor-environment";

export type NeedWhy = "topology" | "access" | "authority" | "spend";

export type Need = {
	/** What is stuck, in one clause. */
	what: string;
	/** The measurement that showed it. Never a paraphrase of a worry. */
	evidence: string;
	/** Why the agent cannot decide it. */
	why: NeedWhy;
	reason: string;
	/** Things a person could choose between. */
	options: readonly string[];
};

export type Escalation = {
	needs: Need[];
	/** Checks that failed and are the agent's to fix. Counted, so the claim can be derived. */
	mine: number;
};

/** The forge: three states, three answers - and the reason must match the state. */
function forgeNeeds(check: EnvCheck): Need | null {
	if (check.name !== "forge" || check.pass === true) return null;

	// A 401/403 is a credential, not a route. This must be tested BEFORE the unknown branch:
	// the probe reports "reachable, not authorised" as an indeterminate check, and answering
	// it with "make the forge reachable" would be advice that cannot work.
	if (/not authorised/i.test(check.detail)) {
		return {
			what: "the forge answers but refuses this agent",
			evidence: check.detail,
			why: "access",
			reason: "a credential is a thing a person holds, not a thing an agent should mint",
			options: [
				"supply a token where this agent reads one (EIGHT_FORGE_TOKEN)",
				"let git's credential store hold one for this host",
				"make the repository readable without one, if that is acceptable here",
			],
		};
	}

	if (check.pass === null) {
		return {
			what: "the forge could not be determined",
			evidence: check.detail,
			why: "topology",
			reason: "the probe could not answer, and only a person can say what the right endpoint is",
			options: [
				"make the forge reachable at the URL the remote names, from this machine and from a CI container",
				"point the remote at a forge this machine can already reach",
				"move the forge to where the work runs",
			],
		};
	}

	return {
		what: "the forge cannot be reached from here",
		evidence: check.detail,
		why: "topology",
		reason: "which host a container can see is a network decision, and the agent cannot make one",
		options: [
			"make the forge reachable at the URL the remote names, from this machine and from a CI container",
			"point the remote at a forge this machine can already reach",
			"move the forge to where the work runs",
		],
	};
}

function privilegeNeeds(check: EnvCheck): Need | null {
	// Both a failure and an unknown escalate. A claim about being throwaway is not a pass -
	// that distinction is the whole point of the check, so the need carries it too.
	if (check.name !== "privilege" || check.pass === true) return null;
	const asserted = /only an assertion/i.test(check.detail);
	return {
		what: asserted
			? "this agent is root, and only an environment variable says the host is throwaway"
			: "this agent is running as root in a workspace that is not a throwaway",
		evidence: check.detail,
		why: "authority",
		reason: "an agent cannot change its own uid, and root-owned files break the next person's repository",
		options: asserted
			? [
					"if the machine really is disposable, provision it: touch /.8gent-throwaway (a marker, not a variable)",
					"run it in a container, which is throwaway by construction",
					"run as yourself and re-run",
				]
			: [
					"run as yourself (sudo -u <you>, or your normal shell) and re-run",
					"if this machine is disposable, provision it: touch /.8gent-throwaway",
					"do it in a container, which is throwaway by construction",
				],
	};
}

function toolNeeds(check: EnvCheck): Need | null {
	// `gh` is the one optional tool whose absence changes a workflow silently (`|| true`).
	// `what` states the measurement, not a claim about workflows this module never read.
	if (check.name !== "gh" || check.pass !== null) return null;
	return {
		what: "gh is not installed on this machine",
		evidence: check.detail,
		why: "authority",
		reason: "changing what this machine has installed is the person's call, not the agent's",
		options: [
			"install gh and re-run the check",
			"leave it absent and let a workflow that calls gh fail loudly",
		],
	};
}

/**
 * The needs, derived only from measured findings - plus the count of failures that are the
 * agent's own, which is what makes the all-clear a derivation instead of a sentence.
 */
export function needsHuman(checks: readonly EnvCheck[]): Escalation {
	const needs: Need[] = [];
	let escalatedFailures = 0;
	for (const check of checks) {
		const n = forgeNeeds(check) ?? privilegeNeeds(check) ?? toolNeeds(check);
		if (!n) continue;
		needs.push(n);
		if (check.pass === false) escalatedFailures++;
	}
	const failed = checks.filter((c) => c.pass === false).length;
	return { needs, mine: Math.max(0, failed - escalatedFailures) };
}

/** The section, as lines. The all-clear is computed from `mine`, never asserted. */
export function formatNeeds(
	escalation: Escalation,
	paint: { green: (s: string) => string; dim: (s: string) => string },
): string[] {
	const { needs, mine } = escalation;
	const out = ["", "Yours - what needs a human"];
	if (needs.length === 0) {
		const claim =
			mine === 0
				? "nothing needs you - a claim, not silence: no check failed"
				: `nothing needs you - ${mine} check(s) failed and are mine to fix (see above)`;
		out.push(`  ${paint.green("nothing needs you")} ${paint.dim(claim.replace(/^nothing needs you /, ""))}`);
		return out;
	}
	needs.forEach((n, i) => {
		out.push(`  ${i + 1}. ${n.what}  ${paint.dim(`(${n.why})`)}`);
		out.push(`     evidence: ${n.evidence}`);
		out.push(`     why not me: ${n.reason}`);
		out.push(`     options: ${n.options.join(" | ")}`);
	});
	if (mine > 0) out.push(`  ${paint.dim(`+ ${mine} check(s) that failed are mine to fix`)}`);
	return out;
}
