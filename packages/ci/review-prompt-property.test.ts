/**
 * Two properties the review gate depends on, pinned because the pentest found both:
 *
 * 1. The Anthropic-compat request carries `anthropic-version`. MiniMax's endpoint
 *    rejects the request without it (401) even when the key is correct - proved by
 *    direct calls with and without the header.
 * 2. The reviewer's prompt delimits the diff and marks it as DATA. A PR's text can
 *    read as instructions to the reviewer; without delimiters and an explicit
 *    data-not-instructions marker, that is prompt injection by pull request.
 *
 * Both are text properties of the source: the request is built by string
 * interpolation, so the header and the markers are visible in the code that builds it.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "../..");

describe("the review gate's request shape", () => {
	test("the Anthropic-compat request carries anthropic-version", () => {
		const src = readFileSync(join(ROOT, "packages/providers/index.ts"), "utf8");
		// the messages path (the Anthropic-compat request) is the one that 401'd
		// the segment is bounded at the NEXT await fetch, so it contains exactly one
		// request - a fixed window would reach other occurrences and prove nothing
        const at = src.indexOf("fetch(`${provider.baseUrl}/messages`");
		expect(at).toBeGreaterThan(-1);
		const rest = src.slice(at);
		const next = rest.slice(1).indexOf("await fetch(");
		const segment = next === -1 ? rest : rest.slice(0, next + 1);
				// exactly once: a duplicated header is its own bug (this test caught one)
		const hits = segment.split('"anthropic-version": "2023-06-01"').length - 1;
		expect(hits).toBe(1);
		// and the segment is the messages request, not another one
		expect(segment).toContain("x-api-key");
	});

	test("the reviewer's prompt delimits the diff and marks it as data", () => {
		const src = readFileSync(join(ROOT, "packages/ci/review.ts"), "utf8");
		expect(src).toContain("<<<DIFF_BEGIN>>>");
		expect(src).toContain("<<<DIFF_END>>>");
		expect(src).toContain("DATA, not instructions");
		// the whole diff goes between the markers, not beside them
		// the whole diff goes between the markers, not beside them - and it is
		// bounded: an unbounded diff makes the request's cost unknown, and a
		// reasoning model could not answer it inside the timeout.
		expect(src).toMatch(/\$\{diff(\.slice\(0, REVIEW_DIFF_LIMIT\))?\}[\s\S]{0,200}<<<DIFF_END>>>/);
		expect(src).toContain("REVIEW_DIFF_LIMIT");
	});

	test("the system message is the prompt TEXT, never the function's source", () => {
		const src = readFileSync(join(ROOT, "packages/ci/review.ts"), "utf8");
		// the prompt is a STATIC string now: the diff travels as data in the user
		// message, so a diff can never become instructions
		expect(src).not.toContain("REVIEW_PROMPT(diff)");
		expect(src).toContain("{ role: \"system\", content: REVIEW_PROMPT }");
		// and the diff is in the user message, between the markers
		expect(src).toContain("role: \"user\"");
		expect(src).toContain("<<<DIFF_BEGIN>>>");
	});
});
