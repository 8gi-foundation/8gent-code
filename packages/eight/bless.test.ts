/**
 * `bless`'s properties. Every one of them is the negative case, because `bless` earns its place
 * only by being able to fail.
 */
import { describe, expect, test } from "bun:test";
import { checkBlessings, formatReport, isRegression, parseBlessingFile, type Blessing } from "./bless";

const b = (o: Partial<Blessing>): Blessing => ({
	name: "gp",
	value: 7.2,
	unit: "s",
	date: "2026-12-04",
	command: "bash bench/golden-timing.sh",
	better: "lower",
	...o,
});

const NOW = new Date("2026-12-04T12:00:00Z");

describe("what makes a number a blessing", () => {
	test("a well-formed number has no problems", () => {
		expect(checkBlessings([b({})], [], { now: NOW }).problems).toEqual([]);
	});

	// A number without a command cannot be re-checked, so it is not a measurement.
	test("no command is malformed, and says why", () => {
		const r = checkBlessings([b({ command: "  " })], [], { now: NOW });
		expect(r.problems[0].kind).toBe("malformed");
		expect(r.problems[0].detail).toContain("rumour");
	});

	test("a bad or impossible date is malformed", () => {
		expect(checkBlessings([b({ date: "4/12/2026" })], [], { now: NOW }).problems[0].kind).toBe("malformed");
		expect(checkBlessings([b({ date: "2026-13-45" })], [], { now: NOW }).problems[0].kind).toBe("malformed");
	});

	test("negative and non-finite values are malformed - a number must be one", () => {
		expect(checkBlessings([b({ value: -1 })], [], { now: NOW }).problems[0].kind).toBe("malformed");
		expect(checkBlessings([b({ value: Number.NaN })], [], { now: NOW }).problems[0].kind).toBe("malformed");
	});

	test("direction must be stated: better is lower or higher, never guessed", () => {
		const r = checkBlessings([b({ better: undefined as unknown as "lower" })], [], { now: NOW });
		expect(r.problems[0].detail).toContain("better");
	});

	test("duplicate names are malformed: two numbers with one name is an ambiguity", () => {
		const r = checkBlessings([b({}), b({ value: 8 })], [], { now: NOW });
		expect(r.problems.some((p) => p.detail.includes("duplicate"))).toBe(true);
	});
});

describe("staleness: a blessing expires", () => {
	test("31 days old is stale, and the message names the command to re-run", () => {
		const r = checkBlessings([b({ date: "2026-11-03" })], [], { now: NOW, maxAgeDays: 30 });
		expect(r.problems[0].kind).toBe("stale");
		expect(r.problems[0].detail).toContain("re-run: bash bench/golden-timing.sh");
	});

	test("the boundary: exactly 30 days is not stale, 31 is", () => {
		expect(checkBlessings([b({ date: "2026-11-04" })], [], { now: NOW, maxAgeDays: 30 }).problems).toEqual([]);
		expect(checkBlessings([b({ date: "2026-11-03" })], [], { now: NOW, maxAgeDays: 30 }).problems.length).toBe(1);
	});
});

describe("regression: only in the direction that is worse", () => {
	test("lower-is-better: a bigger number regresses, a smaller one does not", () => {
		expect(isRegression(7.2, 7.3, "lower")).toBe(true);
		expect(isRegression(7.2, 7.1, "lower")).toBe(false);
	});

	test("higher-is-better: a smaller number regresses", () => {
		expect(isRegression(1350, 1349, "higher")).toBe(true);
		expect(isRegression(1350, 1351, "higher")).toBe(false);
	});

	test("tolerance is a FRACTION of the value, not absolute slack", () => {
		// 10% of 7.2 is 0.72: 7.9 is inside, 8.0 is outside
		expect(isRegression(7.2, 7.9, "lower", 0.1)).toBe(false);
		expect(isRegression(7.2, 8.0, "lower", 0.1)).toBe(true);
	});

	test("a regression is fatal; an improvement is not", () => {
		const prev = [b({ value: 7.2 })];
		expect(checkBlessings([b({ value: 9 })], prev, { now: NOW }).problems[0].kind).toBe("regressed");
		expect(checkBlessings([b({ value: 6 })], prev, { now: NOW }).problems).toEqual([]);
	});
});

describe("a claim cannot be withdrawn silently", () => {
	test("a number that was blessed and is gone is a problem", () => {
		const r = checkBlessings([b({ name: "other" })], [b({ name: "gp" })], { now: NOW });
		expect(r.problems.some((p) => p.kind === "missing" && p.name === "gp")).toBe(true);
	});
});

describe("budget: a known miss is a note, not a failure", () => {
	test("over budget does not fail the run, and says it is not a regression", () => {
		const r = checkBlessings([b({ value: 560, unit: "s", budget: 300 })], [], { now: NOW });
		expect(r.problems).toEqual([]);
		expect(r.notes.length).toBe(1);
		expect(r.notes[0].kind).toBe("over-budget");
		expect(r.notes[0].detail).toContain("not a regression");
	});

	test("at or under budget produces no note", () => {
		expect(checkBlessings([b({ value: 290, unit: "s", budget: 300 })], [], { now: NOW }).notes).toEqual([]);
	});
});

describe("the report", () => {
	test("a clean run says so, with the count", () => {
		expect(formatReport(checkBlessings([b({})], [], { now: NOW }))[0]).toContain("2 number(s) checked".replace("2", "1"));
	});

	test("a failing run lists every problem and is non-empty, so the caller can exit non-zero", () => {
		const r = checkBlessings([b({ command: "" })], [], { now: NOW });
		const lines = formatReport(r);
		expect(r.problems.length).toBeGreaterThan(0);
		expect(lines[0]).toContain("problem(s)");
	});

	test("the problems are sorted, so two runs of the same input read the same", () => {
		const r = checkBlessings([b({ name: "zzz", command: "" }), b({ name: "aaa", date: "2026-01-01" })], [], { now: NOW });
		const first = formatReport(r).join("\n");
		const second = formatReport(checkBlessings([b({ name: "zzz", command: "" }), b({ name: "aaa", date: "2026-01-01" })], [], { now: NOW })).join("\n");
		expect(first).toBe(second);
	});
});

describe("the file", () => {
	test("valid JSON with numbers parses and keeps them", () => {
		const p = parseBlessingFile(JSON.stringify({ numbers: [b({})] }));
		expect(p.numbers.length).toBe(1);
		expect(p.problems).toEqual([]);
	});

	test("invalid JSON is a malformed problem, not a throw", () => {
		const p = parseBlessingFile("{not json");
		expect(p.problems[0].kind).toBe("malformed");
		expect(p.problems[0].detail).toContain("not JSON");
	});

	test("an empty or missing numbers array blesses nothing, and says so", () => {
		expect(parseBlessingFile("{}").problems[0].detail).toContain("blesses nothing");
		expect(parseBlessingFile(JSON.stringify({ numbers: [] })).problems[0].detail).toContain("blesses nothing");
	});
});
