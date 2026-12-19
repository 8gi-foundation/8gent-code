/**
 * Prompt budget: what the doctrine costs, per segment, and whether anything enforces it.
 *
 * Two numbers per segment, and they answer different questions:
 *
 *   tokens   - what it costs on every single turn (bytes / 4, the same 4-bytes-per-token the prompt audit used)
 *   evidence - how many times a test or a gate names it. Zero does not mean useless; it means *nothing fails* when the
 *              segment is wrong, which is the distinction Grok Build's Dune framework is built around
 *              ("don't just repeat that pattern - encode it, enforceable").
 *
 * Scope, stated so the number is not overread: this measures the STATIC doctrine (the exported segments). The assembled
 * prompt also carries runtime context - working project note, environment, tool catalog - which a pruner cannot
 * remove and this tool therefore does not count. The prompt audit measured the whole thing at 19,700 bytes; this covers
 * the part a person can act on.
 */

export type Segment = { name: string; bytes: number; tokens: number };
export type Verdict = "enforced" | "unreferenced";
export type Row = Segment & { evidence: number; verdict: Verdict; share: number };

/** Bytes per token. The prompt audit's own ratio (19,700 bytes -> 4,925 tokens), kept consistent on purpose. */
export const BYTES_PER_TOKEN = 4;

export function tokensFor(bytes: number): number {
	if (!Number.isFinite(bytes) || bytes < 0) throw new Error(`bytes must be a non-negative number, got ${bytes}`);
	return Math.round(bytes / BYTES_PER_TOKEN);
}

/**
 * Measure each segment. Empty input is a refusal rather than a zero report: a pruner that reports "0 tokens, all clean"
 * because it could not read the prompt is the exact defect this repo keeps finding.
 */
export function measureSegments(segments: Record<string, string>): Segment[] {
	const names = Object.keys(segments);
	if (names.length === 0) throw new Error("measureSegments needs at least one segment");
	const rows: Segment[] = [];
	for (const name of names) {
		const text = segments[name];
		if (typeof text !== "string") throw new Error(`segment ${name} is not a string`);
		// Bytes, not UTF-16 length: the model is billed in bytes and a curly quote is more than one.
		const bytes = Buffer.byteLength(text, "utf8");
		rows.push({ name, bytes, tokens: tokensFor(bytes) });
	}
	return rows.sort((a, b) => b.bytes - a.bytes);
}

/**
 * Count how often a segment is named by the evidence corpus.
 *
 * The match is on the segment's own identifier and on its distinctive words, because a test that asserts "BMAD" is
 * enforcement while a test that asserts "the prompt is non-empty" is not.
 */
/**
 * Words that appear in almost every segment name and in almost every prompt reference. Counting them as evidence made every
 * segment look enforced, which made the "unreferenced" verdict unreachable - an instrument that cannot fail.
 */
const GENERIC = new Set([
	"PROMPT",
	"SEGMENT",
	"SYSTEM",
	"AGENT",
	"TOOL",
	"TOOLS",
	"TEXT",
	"BLOCK",
	"MAIN",
	"CORE",
	"RULES",
]);

export function evidenceFor(segment: string, corpus: string): number {
	const needles = new Set<string>();
	needles.add(segment);
	// FLAGSHIP_SEGMENT -> FLAGSHIP, skipping the words that mean nothing on their own
	for (const word of segment.split("_")) {
		if (word.length >= 5 && !GENERIC.has(word)) needles.add(word);
	}
	let hits = 0;
	for (const needle of needles) {
		// word-bounded: VALIDATION must not match REVALIDATION
		const re = new RegExp(`\\b${needle.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`, "g");
		hits += (corpus.match(re) ?? []).length;
	}
	return hits;
}

export function classify(evidence: number): Verdict {
	return evidence > 0 ? "enforced" : "unreferenced";
}

export function buildReport(segments: Record<string, string>, corpus: string): {
	rows: Row[];
	totalBytes: number;
	totalTokens: number;
	unreferencedBytes: number;
	unreferencedTokens: number;
} {
	const measured = measureSegments(segments);
	const totalBytes = measured.reduce((n, s) => n + s.bytes, 0);
	const rows: Row[] = measured.map((s) => {
		const evidence = evidenceFor(s.name, corpus);
		return { ...s, evidence, verdict: classify(evidence), share: totalBytes === 0 ? 0 : s.bytes / totalBytes };
	});
	const unreferenced = rows.filter((r) => r.verdict === "unreferenced");
	return {
		rows,
		totalBytes,
		totalTokens: tokensFor(totalBytes),
		unreferencedBytes: unreferenced.reduce((n, r) => n + r.bytes, 0),
		unreferencedTokens: unreferenced.reduce((n, r) => n + r.tokens, 0),
	};
}

export function formatReport(report: ReturnType<typeof buildReport>): string {
	const lines: string[] = [];
	const pct = (x: number) => `${(x * 100).toFixed(1)}%`;
	lines.push(`  ${"segment".padEnd(30)}${"bytes".padStart(8)}${"tokens".padStart(8)}${"share".padStart(8)}${"refs".padStart(6)}  verdict`);
	lines.push("  " + "-".repeat(78));
	for (const r of report.rows) {
		lines.push(
			`  ${r.name.padEnd(30)}${String(r.bytes).padStart(8)}${String(r.tokens).padStart(8)}${pct(r.share).padStart(8)}${String(r.evidence).padStart(6)}  ${r.verdict}`,
		);
	}
	lines.push("  " + "-".repeat(78));
	lines.push(
		`  ${"static doctrine".padEnd(30)}${String(report.totalBytes).padStart(8)}${String(report.totalTokens).padStart(8)}${pct(1).padStart(8)}`,
	);
	lines.push(
		`  ${"nothing enforces".padEnd(30)}${String(report.unreferencedBytes).padStart(8)}${String(report.unreferencedTokens).padStart(8)}${pct(report.totalBytes === 0 ? 0 : report.unreferencedBytes / report.totalBytes).padStart(8)}`,
	);
	return lines.join("\n");
}

/** The segments a pruner should look at first: unreferenced, biggest first. */
export function staleCandidates(report: ReturnType<typeof buildReport>): Row[] {
	return report.rows.filter((r) => r.verdict === "unreferenced").sort((a, b) => b.tokens - a.tokens);
}
