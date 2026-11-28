/**
 * Is there a real review verdict?
 *
 * The review gate must distinguish three things that all look like "the reviewer ran":
 *
 *   { success: true, review: "..." }   a verdict - the gate may pass
 *   { success: false, error: "..." }    the reviewer could not review - the gate FAILS
 *   anything else, or nothing          no verdict at all - the gate FAILS
 *
 * A review that did not happen must not read as green. An unenforced review is worse than
 * no review, because a reader of the checks trusts it.
 *
 * NOTE: stdin is read SYNCHRONOUSLY (readFileSync on fd 0) and the script ends with an
 * explicit process.exit(). A script with a top-level await can lose its exit status -
 * Bun swallows process.exit() there, and a swallowed exit code turns this gate GREEN when
 * it should be RED, which is the one thing this gate exists to prevent.
 *
 * Usage:  bun scripts/require-review-verdict.ts < review.json
 * Output: VERDICT OK on stdout when there is a verdict; the reason on stderr when
 *         there is not. The MARKER, not the exit code, is what the gate checks: on
 *         this machine bun -e "process.exit(3)" exits 0, so a gate that trusts an
 *         exit code can read GREEN when it should read RED.
 * Exit:   0 when there is a verdict, 1 when there is not.
 */

import { readFileSync } from "node:fs";

const raw = readFileSync(0, "utf8").trim();

function fail(message: string): never {
	console.error(`require-review-verdict: ${message}`);
	process.exit(1);
}

if (!raw) fail("no review output");

let parsed: { review?: unknown; success?: unknown; error?: unknown };
try {
	parsed = JSON.parse(raw);
} catch {
	fail("the reviewer did not return JSON");
}

if (parsed.success !== true) {
	const error = parsed.error;
	fail(`the reviewer produced no verdict${error ? `: ${String(error)}` : ""}`);
}

if (typeof parsed.review !== "string" || parsed.review.length === 0) fail("the review is empty");

console.log("VERDICT OK");
process.exit(0);
