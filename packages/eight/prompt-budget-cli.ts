/**
 * Run the prompt budget against the real repo: measure the exported doctrine segments, then count how often each is
 * named by a test or a gate.
 *
 *   bun packages/eight/prompt-budget.ts
 *
 * The evidence corpus is bounded on purpose (tests, gates, vet rules) - not a repo-wide grep, which is how a previous
 * audit produced 94 false findings and was discarded.
 */
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { buildReport, formatReport, staleCandidates } from "./prompt-budget.ts";
import * as prompts from "./prompts/system-prompt.ts";

const ROOT = join(import.meta.dir, "..", "..");

function walk(dir: string, filter: (p: string) => boolean, out: string[] = [], depth = 0): string[] {
	if (depth > 6) return out;
	let entries: string[];
	try {
		entries = readdirSync(dir);
	} catch {
		return out;
	}
	for (const e of entries) {
		if (e === "node_modules" || e === ".git" || e === "dist") continue;
		const p = join(dir, e);
		let st;
		try {
			st = statSync(p);
		} catch {
			continue;
		}
		if (st.isDirectory()) {
			if (out.length < 4000) walk(p, filter, out, depth + 1);
		} else if (filter(p)) {
			out.push(p);
		}
	}
	return out;
}

/** Only the segments - not the composed prompts, which would double-count the same bytes. */
const SEGMENT_NAMES = [
	"IDENTITY_SEGMENT",
	"ARCHITECTURE_SEGMENT",
	"BMAD_SEGMENT",
	"TOOL_PATTERNS_SEGMENT",
	"ERROR_RECOVERY_SEGMENT",
	"THINKING_PATTERNS_SEGMENT",
	"COMPLETION_SEGMENT",
	"GITHUB_AUTH_SEGMENT",
	"RULES_SEGMENT",
] as const;

const segments: Record<string, string> = {};
for (const name of SEGMENT_NAMES) {
	const value = (prompts as unknown as Record<string, unknown>)[name];
	if (typeof value !== "string") {
		console.error(`  REFUSING: ${name} is not exported from prompts/system-prompt.ts - the instrument would report a`);
		console.error("  smaller prompt than exists, which is worse than reporting nothing.");
		process.exit(2);
	}
	segments[name] = value;
}

// evidence: tests and gates only, bounded
const evidenceFiles = [
	...walk(join(ROOT, "packages"), (p) => p.endsWith(".test.ts")),
	...walk(join(ROOT, "ops", "gates"), (p) => p.endsWith(".sh") || p.endsWith(".py")),
	...walk(join(ROOT, "packages", "permissions"), (p) => p.endsWith("vet-rules.ts")),
];
const corpus = evidenceFiles
	.map((f) => {
		try {
			return readFileSync(f, "utf8");
		} catch {
			return "";
		}
	})
	.join("\n");

console.log(`  evidence corpus: ${evidenceFiles.length} file(s), ${corpus.length} bytes`);
console.log();
const report = buildReport(segments, corpus);
console.log(formatReport(report));
console.log();

const stale = staleCandidates(report);
if (stale.length === 0) {
	console.log("  every segment is named by a test or a gate. That is either true or the corpus is wrong - check both.");
} else {
	console.log(`  ${stale.length} segment(s) nothing enforces, ${report.unreferencedTokens} tokens of ${report.totalTokens}:`);
	for (const s of stale) {
		console.log(`    ${s.name.padEnd(28)} ${String(s.tokens).padStart(5)} tokens   ${(s.share * 100).toFixed(1)}% of the doctrine`);
	}
}
