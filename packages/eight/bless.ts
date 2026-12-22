/**
 * Blessing: a number is a claim, and a claim carries a date and a command.
 *
 * This is the last half-wired verb, `hold`, made concrete. `BLESSED.md` carries numbers a human
 * ran once and pasted; nothing re-checks them, so a blessing silently becomes folklore. This
 * module makes each one checkable and gives it a lifetime:
 *
 *   FATAL     malformed  - no command, no date, no finite value. A number without a command is a
 *                          rumour, and a rumour cannot be blessed.
 *             stale      - older than the maximum age. A blessing expires; that is what makes it
 *                          a measurement rather than a memory.
 *             regressed  - worse than last time, beyond its tolerance, in the direction that is
 *                          worse for it.
 *             missing    - it was blessed before and is not in this file: a claim withdrawn
 *                          without saying so.
 *   NOTE      over-budget- the number is worse than a budget we set. A known miss is not a lie;
 *                          a regression is. Notes do not fail the run.
 *
 * The distinction is the whole point: `bless` must be able to fail, or it is decoration.
 */

export type Direction = "lower" | "higher";

export type Blessing = {
	/** What the number is. Unique in a file. */
	name: string;
	value: number;
	unit: string;
	/** ISO date, YYYY-MM-DD. The day it was measured, not the day it was written. */
	date: string;
	/** The command that reproduces it, verbatim. */
	command: string;
	/** Which way is better for this number. */
	better: Direction;
	/** Fraction of slack before a move is called a regression. Default 0. */
	tolerance?: number;
	/** An agreed target, when there is one. Being over it is a note, not a failure. */
	budget?: number;
};

export type Problem = {
	kind: "malformed" | "stale" | "regressed" | "missing";
	name: string;
	detail: string;
};

export type Note = { kind: "over-budget"; name: string; detail: string };

export type Report = {
	problems: Problem[];
	notes: Note[];
	checked: number;
};

const ISO = /^\d{4}-\d{2}-\d{2}$/;

function isFiniteNonNegative(v: unknown): v is number {
	return typeof v === "number" && Number.isFinite(v) && v >= 0;
}

/** A blessing is only a blessing if it can be re-run and re-dated. */
export function malformedProblems(numbers: readonly unknown[]): Problem[] {
	const out: Problem[] = [];
	const seen = new Set<string>();

	for (const raw of numbers) {
		const b = raw as Partial<Blessing>;
		const name = typeof b.name === "string" ? b.name : "<unnamed>";
		const why: string[] = [];
		if (typeof b.name !== "string" || !b.name.trim()) why.push("no name");
		else if (seen.has(b.name)) why.push("duplicate name");
		if (!isFiniteNonNegative(b.value)) why.push("value must be a finite non-negative number");
		if (typeof b.unit !== "string" || !b.unit.trim()) why.push("no unit");
		if (typeof b.command !== "string" || !b.command.trim()) why.push("no command - a number without one is a rumour");
		if (typeof b.date !== "string" || !ISO.test(b.date)) why.push("date must be YYYY-MM-DD");
		else if (Number.isNaN(Date.parse(b.date))) why.push("date is not a real date");
		if (b.better !== "lower" && b.better !== "higher") why.push('better must be "lower" or "higher"');
		if (b.tolerance !== undefined && !(typeof b.tolerance === "number" && b.tolerance >= 0)) why.push("tolerance must be >= 0");
		if (b.budget !== undefined && !isFiniteNonNegative(b.budget)) why.push("budget must be a finite non-negative number");

		if (why.length > 0) out.push({ kind: "malformed", name, detail: why.join("; ") });
		else seen.add(b.name as string);
	}
	return out;
}

/** Is the move from `was` to `now` a regression, in the direction that matters? */
export function isRegression(was: number, now: number, better: Direction, tolerance = 0): boolean {
	// Tolerance is a fraction of the blessed value, never an absolute slack: a 10% tolerance on
	// 7.2 s is 0.72 s, and on 7 days it is 0.7 days. Absolute slack would mean different things
	// at different scales, which is how tolerances become lies.
	const slack = Math.abs(was) * tolerance;
	return better === "lower" ? now > was + slack : now < was - slack;
}

export function checkBlessings(
	current: readonly Blessing[],
	previous: readonly Blessing[] = [],
	opts: { now?: Date; maxAgeDays?: number } = {},
): Report {
	const now = opts.now ?? new Date();
	const maxAgeDays = opts.maxAgeDays ?? 30;
	// Malformed entries are reported by malformedProblems and skipped here, so a single defect
	// appears once: a problem counted twice is a report that exaggerates.
	const problems: Problem[] = [...malformedProblems(current)];
	const notes: Note[] = [];

	const byName = new Map(current.map((b) => [b.name, b]));
	const prior = new Map(previous.map((b) => [b.name, b]));

	const malformedNames = new Set(problems.map((p) => p.name));
	for (const b of current) {
		// staleness applies only to well-formed entries; a malformed one is already reported
		if (malformedNames.has(b.name)) continue;
		if (!ISO.test(b.date ?? "") || Number.isNaN(Date.parse(b.date))) continue;
		const ageDays = Math.floor((now.getTime() - Date.parse(b.date)) / 86_400_000);
		if (ageDays > maxAgeDays) {
			problems.push({ kind: "stale", name: b.name, detail: `measured ${b.date}, ${ageDays} days ago (max ${maxAgeDays}); re-run: ${b.command}` });
		}
		if (b.budget !== undefined && isRegression(b.budget, b.value, b.better, 0)) {
			notes.push({
				kind: "over-budget",
				name: b.name,
				detail: `${b.value}${b.unit} against a budget of ${b.budget}${b.unit} (${b.better} is better) - a known miss, not a regression`,
			});
		}
	}

	for (const [name, was] of prior) {
		const now2 = byName.get(name);
		if (!now2) {
			problems.push({ kind: "missing", name, detail: "was blessed before and is not here now - a claim withdrawn without saying so" });
			continue;
		}
		if (isRegression(was.value, now2.value, was.better, now2.tolerance ?? was.tolerance ?? 0)) {
			problems.push({
				kind: "regressed",
				name,
				detail: `${was.value}${was.unit} -> ${now2.value}${now2.unit} (${now2.better} is better, tolerance ${((now2.tolerance ?? was.tolerance ?? 0) * 100).toFixed(0)}%)`,
			});
		}
	}

	// oldest first: the most expired claim is the least trustworthy
	problems.sort((a, b) => a.kind.localeCompare(b.kind) || a.name.localeCompare(b.name));
	return { problems, notes, checked: current.length };
}

export function formatReport(report: Report): string[] {
	const lines: string[] = [];
	if (report.problems.length === 0) {
		lines.push(`bless: ${report.checked} number(s) checked, all fresh and none regressed`);
	} else {
		lines.push(`bless: ${report.problems.length} problem(s) across ${report.checked} number(s)`);
		for (const p of report.problems) lines.push(`  ${p.kind.padEnd(10)} ${p.name}: ${p.detail}`);
	}
	for (const n of report.notes) lines.push(`  note       ${n.name}: ${n.detail}`);
	return lines;
}

/** Parse a blessing file's JSON. Shape errors are malformed problems, not throws. */
export function parseBlessingFile(text: string): { numbers: Blessing[]; problems: Problem[] } {
	let raw: unknown;
	try {
		raw = JSON.parse(text);
	} catch (err) {
		return { numbers: [], problems: [{ kind: "malformed", name: "<file>", detail: `not JSON: ${(err as Error).message}` }] };
	}
	const numbers = Array.isArray((raw as { numbers?: unknown })?.numbers) ? ((raw as { numbers: unknown[] }).numbers as Blessing[]) : [];
	if (numbers.length === 0) {
		return { numbers: [], problems: [{ kind: "malformed", name: "<file>", detail: 'no "numbers" array - an empty blessing file blesses nothing' }] };
	}
	return { numbers, problems: malformedProblems(numbers) };
}
