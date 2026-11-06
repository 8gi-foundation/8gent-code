/**
 * Two instruments from the 2026-10-14/15 8SO session reported success while
 * measuring nothing. Both defects have the SAME shape - an instrument reaches
 * the end of its pipeline with an empty result and prints it as a clean run -
 * and both were invisible to review because the code reads correctly.
 *
 *   #3  scripts/excluded-parse-check.mjs
 *       The diagnostic regex expected `<error file="..." ...>`, a shape `bun
 *       check` never emits. It matched zero rows in every run, so the gate
 *       printed "No syntax errors in excluded paths" and exited 0 on a repo
 *       holding 27 syntax errors.
 *
 *   #5  the same script, one commit earlier
 *       `.map(m => [m[1], m[2], m[3]])` produced a THREE-element array, which
 *       is indexed 0/1/2. The filter then read `m[3]`, i.e. `undefined`, so
 *       every code was rejected and "No syntax errors" was printed. Same
 *       message, same rc=0, completely different cause.
 *
 * This file pins the INVARIANT, not the implementation. It deliberately does
 * not mirror the regexes: a copy of the regex would still pass if the regex
 * stopped matching the format the checker actually emits, which is exactly
 * what happened in #3. The invariant is stated in terms the checker controls:
 *
 *   1. a known-good row in EACH accepted format yields a real diagnostic
 *   2. EVERY row the parser returns has a well-formed code, file and line
 *   3. an index-shape mistake cannot survive the shape assertions
 *   4. truncation is pinned as the behaviour it has today
 *
 * Rule (2) is the one that catches the #5 class on its own. A shape mismatch
 * cannot produce a malformed `code`: it produces `undefined`, and `undefined`
 * fails /^TS\d+$/. Nothing has to know what the bug looked like.
 */
import { describe, expect, it } from "bun:test";

import { SYNTAX_CODES, parseDiagnostics } from "./excluded-parse-check.mjs";

/**
 * The two shapes `parseDiagnostics` documents accepting. Written as literal
 * fixture text, not as regexes, so that a change to the parser's patterns is
 * not automatically mirrored by the test that is supposed to police them.
 */
const TSC_CLASSIC = "path/file.ts(101,75): error TS1005: '>' expected.";
const XMLISH = '<error file="packages/x.ts" line="339" column="15" code="TS1002">';

/**
 * The one assertion helper used by the adversarial corpus. It encodes the
 * property that kills the #5 bug class: nothing may come back half-formed.
 */
function assertWellFormed(diagnostics, label) {
	for (const d of diagnostics) {
		// #5 landed here: `m[3]` on a 3-element array is undefined, and
		// undefined fails this. Every other shape mistake lands here too.
		expect(d.code, `${label}: code must be a TS token, got ${JSON.stringify(d.code)}`).toMatch(
			/^TS\d+$/,
		);
		expect(typeof d.file, `${label}: file must be a string`).toBe("string");
		expect(d.file.length, `${label}: file must not be empty`).toBeGreaterThan(0);
		expect(Number.isInteger(d.line), `${label}: line must be an integer`).toBe(true);
		expect(d.line, `${label}: line must be positive`).toBeGreaterThan(0);
	}
}

/**
 * Local index-shape guard. Deliberately NOT exported and NOT added to
 * production code: the hazard it models is a bug in the CALLER, and the caller
 * is whoever writes the next `.map(...)`/`.filter(...)` over a match array.
 *
 * It selects each field BY SHAPE, never by position. That is the whole lesson
 * of #5: `.map(m => [m[1], m[2], m[3]])` is correct for exactly one arity, and
 * the day the regex gains a fourth capture the same line quietly reads the
 * wrong element. A hard-coded index in this helper would be #5 again, and the
 * five-group test below is what proved it: on the first run it failed with
 * code === "75", because the helper read index 2 of a five-group row.
 */
function toDiagnostic(fields) {
	const code = fields.find((f) => /^TS\d+$/.test(f));
	const line = fields.find((f) => /^\d+$/.test(f));
	const file = fields.find((f) => typeof f === "string" && /\.[cm]?[jt]sx?$/.test(f));
	return { file, line: Number(line), code };
}

describe("format coverage: both accepted shapes are really parsed", () => {
	it("extracts a diagnostic from the tsc-classic shape", () => {
		const got = parseDiagnostics(TSC_CLASSIC);

		expect(got.length, "the tsc-classic fixture must yield at least one row").toBeGreaterThan(0);
		expect(got.some((d) => d.code === "TS1005")).toBe(true);
		expect(got.some((d) => typeof d.line === "number")).toBe(true);
		assertWellFormed(got, "tsc-classic");
	});

	it("extracts a diagnostic from the XML-ish shape", () => {
		const got = parseDiagnostics(XMLISH);

		expect(got.length, "the XML-ish fixture must yield at least one row").toBeGreaterThan(0);
		expect(got.some((d) => d.code === "TS1002")).toBe(true);
		expect(got.some((d) => typeof d.line === "number")).toBe(true);
		assertWellFormed(got, "xml-ish");
	});

	it("reads each format when both appear in one checker run", () => {
		// A real `bun check` run emits one format; a mixed log is what a
		// wrapper or a CI annotation produces. Both must survive, because a
		// parser that recognises only the first format it sees reports the
		// second as absent - which reads as clean.
		const got = parseDiagnostics(`${TSC_CLASSIC}\n${XMLISH}`);

		const codes = got.map((d) => d.code);
		expect(codes).toContain("TS1005");
		expect(codes).toContain("TS1002");
		assertWellFormed(got, "mixed");
	});

	it("does not depend on row order, and returns both rows", () => {
		const got = parseDiagnostics(`${TSC_CLASSIC}\n${XMLISH}`);

		expect(got.length).toBe(2);
		// Order is an implementation detail (the parser runs two matchAll
		// passes), so assert the SET, never the sequence.
		expect(new Set(got.map((d) => d.code))).toEqual(new Set(["TS1005", "TS1002"]));
	});
});

describe("no undefined code, structurally", () => {
	// Each entry is an input chosen to break a parser in a different way.
	// None of them is a "does it parse?" question; every one is fed through the
	// well-formedness assertion, so the only way to pass is to return nothing
	// or to return a complete row.
	const ADVERSARIAL = [
		["empty string", ""],
		["whitespace only", "   \n\t\r\n  "],
		["html fragment", '<div class="x">hello</div><p>World &amp; friends</p>'],
		[
			"path with spaces and parentheses (tsc)",
			"packages/my pkg/(odd)/file.ts(101,75): error TS1005: x",
		],
		[
			"path with spaces and parentheses (xml)",
			'<error file="packages/my pkg/(odd)/file.ts" line="101" code="TS1005">x</error>',
		],
		["malformed tag: unquoted attributes", '<error file=a.ts line="12" code="TS1005">x</error>'],
		["malformed tag: attribute without value", '<error file="a.ts" line="12" code=>x</error>'],
		["very long line", `${"z".repeat(20_000)}.ts(1,2): error TS1005: deep in a huge line`],
		["both formats in one string", `${TSC_CLASSIC}\n${XMLISH}`],
		["non-TS code token", '<error file="a.ts" line="1" column="1" code="E1005">x</error>'],
		["bare code with no row", "TS1005"],
		["prose that mentions an error", "error TS1005 was found in the file earlier"],
	];

	for (const [label, input] of ADVERSARIAL) {
		it(`never returns a half-formed diagnostic for: ${label}`, () => {
			// The property, not the count. A parser that silently returns []
			// for every input passes this - which is why the format-coverage
			// block above is load-bearing. Empty is safe here; half-formed is
			// the failure that shipped.
			assertWellFormed(parseDiagnostics(input), label);
		});
	}

	it("returns zero rows rather than malformed rows for junk", () => {
		// Pinned so the corpus above is not vacuous: at least some inputs
		// genuinely produce nothing, which is the only legitimate answer when
		// there is no diagnostic in the text.
		for (const input of ["", "   \n\t ", "<div>hello</div>", "TS1005"]) {
			expect(parseDiagnostics(input)).toEqual([]);
		}
	});

	it("keeps every code it returns usable by the syntax filter", () => {
		// A row whose code is well-formed but absent from SYNTAX_CODES is
		// dropped by the gate downstream. That is legitimate for a TYPE error
		// and illegitimate for a parse error, so the property is only asserted
		// for the two known parse fixtures, not for the adversarial corpus.
		for (const input of [TSC_CLASSIC, XMLISH]) {
			for (const d of parseDiagnostics(input)) {
				expect(SYNTAX_CODES.has(d.code), `${d.code} should be a syntax code`).toBe(true);
			}
		}
	});
});

describe("index-shape guard", () => {
	it("carries three groups into named fields", () => {
		const d = toDiagnostic(["path/file.ts", "101", "TS1005"]);

		expect(d).toEqual({ file: "path/file.ts", line: 101, code: "TS1005" });
		assertWellFormed([d], "three-group helper");
	});

	it("carries five groups without shifting or dropping a field", () => {
		// Five groups is the #5 shape with extra captures (column, severity,
		// message). The correct reading is the same whatever the arity; the
		// bug's reading is valid only for three groups.
		const groups = ["path/file.ts", "101", "75", "TS1005", "expected '>'"];

		const d = toDiagnostic(groups);

		expect(d).toEqual({ file: "path/file.ts", line: 101, code: "TS1005" });
		assertWellFormed([d], "five-group helper");

		// Extra captures must not displace the named fields. Under the #5
		// logic the code is whatever sits at one fixed index, so widening the
		// row would change the answer; here it does not.
		expect(toDiagnostic([...groups, "another trailing capture"])).toEqual(toDiagnostic(groups));

		// Adding captures BEFORE the code must not change it either. This is
		// the regression the #5 index could never survive: the three-group
		// prefix carries no code at all, so a positional read returns
		// undefined and the row silently fails every downstream filter.
		const withLeading = ["TS1005", ...groups];
		expect(toDiagnostic(withLeading)).toEqual(toDiagnostic(groups));
		expect(toDiagnostic(groups.slice(0, 3)).code).toBeUndefined();
	});

	it("fails loudly instead of emitting undefined when a group is missing", () => {
		// The defensive half of the guard. If toDiagnostic ever regresses to
		// the #5 shape, `assertWellFormed` is what turns a silent undefined into
		// a failed test - so prove the assertion actually rejects it.
		const broken = { file: "path/file.ts", line: Number("101"), code: undefined };

		expect(() => assertWellFormed([broken], "deliberately broken row")).toThrow();
	});
});

describe("the malformed-row hazard, pinned as it behaves today", () => {
	// `parseDiagnostics` is regex-based, so a row that is one character short
	// does not fail loudly - it matches a SHORTER pattern and reports a
	// DIFFERENT code, or stops matching and reports nothing. Both look like a
	// clean run to every caller.
	//
	// What would need to change to catch truncation: validate the extracted
	// code against the known code list AT PARSE TIME, or verify the match
	// consumed the whole row (anchored patterns / a `\b`-terminated code
	// token). Either makes a short row an explicit error instead of a
	// near-miss. Production code is intentionally NOT changed here; this
	// block documents the hazard so it is a decision, not a surprise.

	it("tsc: truncating the code digit yields a DIFFERENT valid-looking code", () => {
		const full =
			"packages/tools/markdown-parser.ts(339,15): error TS1002: Unterminated string literal.";
		const truncated = full.replace("TS1002:", "TS100:");

		const got = parseDiagnostics(truncated);

		// Today: one row, well-formed by every assertion in this file, wrong
		// code. It is NOT flagged as malformed anywhere.
		expect(got).toHaveLength(1);
		assertWellFormed(got, "truncated tsc row");
		expect(got[0].code).toBe("TS100");

		// And the consequence, which is the point of pinning it: TS100 is not
		// in SYNTAX_CODES, so the gate's filter drops the row and reports the
		// excluded paths as clean. This is bug #5's exact failure mode - a row
		// present in the input, absent from the verdict - reached here by a
		// one-character truncation instead of a bad array index.
		expect(SYNTAX_CODES.has(got[0].code)).toBe(false);
		expect(got.filter((d) => SYNTAX_CODES.has(d.code))).toHaveLength(0);
	});

	it("tsc: dropping the line terminator yields NOTHING - indistinguishable from clean", () => {
		// A row missing its closing paren matches nothing at all. The parser
		// cannot tell this from a run with no diagnostics, so the row vanishes
		// with no signal.
		const got = parseDiagnostics("packages/tools/markdown-parser.ts(339,15: error TS1002: x");

		expect(got).toEqual([]);
		assertWellFormed(got, "tsc row with no closing paren");
	});

	it("tsc: dropping the code entirely yields NOTHING", () => {
		expect(parseDiagnostics("packages/tools/markdown-parser.ts(339,15): error ")).toEqual([]);
	});

	it("xml: an unterminated tag STILL matches - no closing bracket required", () => {
		// The XML-ish pattern stops at the code attribute and never requires
		// `>` or `</error>`, so a half-written tag is read as a complete
		// diagnostic. Today that is correct-looking and harmless; if the
		// checker ever emitted a partial tag mid-flush, this would read it as
		// a full row rather than as truncated output.
		const truncated = '<error file="packages/x.ts" line="339" column="15" code="TS1002"';

		const got = parseDiagnostics(truncated);

		expect(got).toHaveLength(1);
		assertWellFormed(got, "truncated xml tag");
		expect(got[0]).toEqual({ file: "packages/x.ts", line: 339, code: "TS1002" });
	});

	it("xml: an unterminated code attribute yields NOTHING", () => {
		const got = parseDiagnostics('<error file="packages/x.ts" line="339" code="TS1002');

		expect(got).toEqual([]);
		assertWellFormed(got, "truncated xml attribute");
	});

	it("a zero line number is accepted today and is NOT positive", () => {
		// `\d+` admits 0. The global invariant requires a positive integer, so
		// this input is the one place the corpus above would fail if it were
		// included. It is pinned here rather than in the corpus: the parser
		// emits it, and the honest record of that is what this file is for.
		const got = parseDiagnostics('<error file="a.ts" line="0" column="1" code="TS1005">x</error>');

		expect(got).toHaveLength(1);
		expect(got[0].line).toBe(0);
		expect(Number.isInteger(got[0].line)).toBe(true);
		expect(got[0].line).not.toBeGreaterThan(0);
	});
});

describe("the gate can still tell clean from dirty", () => {
	// The negative control for the whole file. Every assertion above can be
	// satisfied by a parser that returns [] for everything, so there must be at
	// least one test that fails if the parser stops seeing real diagnostics.
	// This is the #3 regression: a regex that matches nothing must not be able
	// to report success.
	it("a known-broken input produces a filtered row the gate would flag", () => {
		const parsed = parseDiagnostics(TSC_CLASSIC).filter((d) => SYNTAX_CODES.has(d.code));

		expect(parsed).toHaveLength(1);
		expect(parsed[0].code).toBe("TS1005");
	});

	it("a clean input produces no filtered rows, and says so out loud", () => {
		// A zero here is only meaningful next to the non-zero above. Paired,
		// they mean the filter discriminates; unpaired, the zero is the #3
		// defect wearing a pass.
		const parsed = parseDiagnostics("no diagnostics in this output at all").filter((d) =>
			SYNTAX_CODES.has(d.code),
		);

		expect(parsed).toEqual([]);
	});
});
