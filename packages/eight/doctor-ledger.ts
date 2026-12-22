/**
 * The two artifacts a run should leave behind, which prose documents cannot replace:
 *
 *   coverage-ledger.json  what WAS checked, and - the part we never wrote down - what was NOT.
 *                         A run that measured half the surface and reports confidently is the
 *                         same defect as an all-clear that was a sentence.
 *   needs-validation.md   claims separated from facts: every item that is inference, marked as
 *                         inference, with the measurement (if any) beside it.
 *
 * Both are DERIVED. `checked` comes from the checks that ran; `notChecked` comes from the known
 * check surface minus what ran, so adding a check to the surface without implementing it shows as
 * a gap rather than silently widening the claim. `skipped` is the only declared list, and a test
 * requires every entry to carry a reason and to not also be a check.
 *
 * Written OUTSIDE the target repository by the caller, so a weak spot is not published in-tree.
 */

import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { EnvCheck, EnvCheckName } from "./doctor-environment";
import type { Need } from "./needs-human";

/** Every check the doctor can perform. `notChecked` is this list minus what actually ran. */
export const KNOWN_CHECKS: readonly EnvCheckName[] = ["workspace", "forge", "tools", "curl", "gh", "privilege"];

/**
 * Surfaces the doctor deliberately does not measure, with the reason. Not a wish list: each of
 * these is either someone else's authority or a measurement this command must stay fast enough
 * to be run. A test enforces that every entry has a reason.
 */
export const SKIPPED_SURFACES: readonly { surface: string; why: string }[] = [
	{ surface: "provider credentials", why: "a chat completion per provider costs money and time; `runs` and a real run surface it" },
	{ surface: "network egress", why: "the choke point is net-guard at the call site, not a probe; probing every host would be slow and wrong" },
	{ surface: "disk and inode headroom", why: "measured by the estate scripts that reclaim it; the doctor must answer in seconds" },
	{ surface: "forge authorisation for writes", why: "the probe reads; whether a push is allowed is a credential question only a push answers" },
	{ surface: "whether the suites pass", why: "that is the fast lane's job, with its own budget and its own ledger" },
];

export type CheckStatus = "pass" | "fail" | "unknown";

export type CoverageLedger = {
	runAt: string;
	checked: { name: string; status: CheckStatus; detail: string }[];
	/** In KNOWN_CHECKS but absent from the run: the run cannot claim them either way. */
	notChecked: string[];
	skipped: { surface: string; why: string }[];
	needs: number;
};

const statusOf = (pass: boolean | null): CheckStatus => (pass === true ? "pass" : pass === false ? "fail" : "unknown");

export function coverageLedger(checks: readonly EnvCheck[], needs: readonly Need[], runAt = new Date().toISOString()): CoverageLedger {
	const ran = new Set(checks.map((c) => c.name as string));
	return {
		runAt,
		checked: checks.map((c) => ({ name: c.name, status: statusOf(c.pass), detail: c.detail })),
		notChecked: KNOWN_CHECKS.filter((name) => !ran.has(name)),
		skipped: SKIPPED_SURFACES.map((s) => ({ ...s })),
		needs: needs.length,
	};
}

/**
 * The claims list. Its honesty rests on one rule: anything not backed by a check's own detail
 * says so. The header states what the run did not look at, because a reader who does not know
 * the scope will read a quiet report as a clean one.
 */
export function needsValidationMarkdown(
	ledger: CoverageLedger,
	checks: readonly EnvCheck[],
	needs: readonly Need[],
): string {
	const lines: string[] = [];
	lines.push("# Needs validation", "");
	lines.push(`Run at ${ledger.runAt}.`);
	lines.push("");
	if (ledger.notChecked.length > 0) {
		lines.push(`**Not checked in this run:** ${ledger.notChecked.join(", ")}. The report says nothing about them either way.`);
		lines.push("");
	}
	if (ledger.skipped.length > 0) {
		lines.push("**Deliberately not measured here** (each with its reason):");
		for (const s of ledger.skipped) lines.push(`- ${s.surface} - ${s.why}`);
		lines.push("");
	}
	lines.push("## What needs a human", "");
	if (needs.length === 0) {
		lines.push("Nothing - a claim, not silence: no check failed and none was indeterminate.");
	} else {
		needs.forEach((n, i) => {
			lines.push(`### ${i + 1}. ${n.what}  (${n.why})`);
			lines.push("");
			lines.push(`- **evidence**: ${n.evidence}`);
			lines.push(`- **why not the agent**: ${n.reason}`);
			lines.push(`- **options**: ${n.options.join(" | ")}`);
			lines.push("");
		});
	}
	const unknown = checks.filter((c) => c.pass === null);
	lines.push("## Inference, not measurement", "");
	if (unknown.length === 0) {
		lines.push("None on this run: every check answered pass or fail.");
	} else {
		for (const c of unknown) lines.push(`- **${c.name}**: could not determine - ${c.detail}`);
	}
	lines.push("");
	return lines.join("\n");
}

/** Write both files. Returns the two paths, so the caller can print them. */
export function writeLedger(dir: string, ledger: CoverageLedger, checks: readonly EnvCheck[], needs: readonly Need[]): { coveragePath: string; validationPath: string } {
	mkdirSync(dir, { recursive: true });
	const coveragePath = join(dir, "coverage-ledger.json");
	const validationPath = join(dir, "needs-validation.md");
	writeFileSync(coveragePath, `${JSON.stringify(ledger, null, 2)}\n`, "utf-8");
	writeFileSync(validationPath, needsValidationMarkdown(ledger, checks, needs), "utf-8");
	return { coveragePath, validationPath };
}
