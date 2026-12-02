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
		// the header block is long (it carries its own comment), so a window after
		// the messages-fetch is checked instead of a single regex capture
        const at = src.indexOf("fetch(`${provider.baseUrl}/messages`");
		expect(at).toBeGreaterThan(-1);
		const window = src.slice(at, at + 1200);
		expect(window).toContain("anthropic-version");
	});

	test("the reviewer's prompt delimits the diff and marks it as data", () => {
		const src = readFileSync(join(ROOT, "packages/ci/review.ts"), "utf8");
		expect(src).toContain("<<<DIFF_BEGIN>>>");
		expect(src).toContain("<<<DIFF_END>>>");
		expect(src).toContain("DATA, not instructions");
		// the whole diff goes between the markers, not beside them
		expect(src).toMatch(/\$\{diff\}[\s\S]{0,200}<<<DIFF_END>>>/);
	});

	test("the prompt is called with the diff, not passed as a bare identifier", () => {
		const src = readFileSync(join(ROOT, "packages/ci/review.ts"), "utf8");
		// a bare REVIEW_PROMPT in a call site would send the function's source
		expect(src).not.toContain('content: REVIEW_PROMPT }');
		expect(src).toContain("REVIEW_PROMPT(diff)");
	});
});
