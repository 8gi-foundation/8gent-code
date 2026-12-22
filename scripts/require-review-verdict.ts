/**
 * Is there a real review verdict?
 *
 * The review gate must distinguish three things that all look like "the reviewer ran":
 *
 *   { success: true, review: "..." }   a verdict - the gate may pass, but only if the
 *                                    review CARRIES one: the last line must be
 *                                    VERDICT OK. A review that ends in VERDICT FAIL,
 *                                    or in no verdict at all, fails the gate.
 *   { success: false, error: "..." }    the reviewer could not review - the gate FAILS
 *   anything else, or nothing          no verdict at all - the gate FAILS
 *
 * A review that did not happen must not read as green. An unenforced review is worse than
 * no review, because a reader of the checks trusts it.
 *
 * NOTE: the verdict is announced with a MARKER on stdout, and this script never calls
 * process.exit(). Two things on this box make an exit code untrustworthy:
 * bun -e "process.exit(3)" exits 0, and process.exit() straight after a console.log can
 * discard the buffered line before it reaches the terminal. A gate that trusts either can
 * read GREEN when it should read RED - the one thing this gate exists to prevent. A
 * marker cannot be swallowed by a runtime quirk.
 *
 * Usage:  bun scripts/require-review-verdict.ts < review.json
 * Output: VERDICT OK on stdout when there is a verdict; the reason on stderr when not.
 */

const raw = (await Bun.stdin.text()).trim();

let verdict = false;

if (!raw) {
	console.error("require-review-verdict: no review output");
} else {
	let parsed: { review?: unknown; success?: unknown; error?: unknown } | undefined;
	try {
		parsed = JSON.parse(raw);
	} catch {
		console.error("require-review-verdict: the reviewer did not return JSON");
	}
	if (parsed) {
		if (parsed.success !== true) {
			const error = parsed.error;
			console.error(
				`require-review-verdict: the reviewer produced no verdict${error ? `: ${String(error)}` : ""}`,
			);
		} else if (typeof parsed.review !== "string" || parsed.review.length === 0) {
			console.error("require-review-verdict: the review is empty");
		} else {
			// The verdict INSIDE the review, not the shape of the JSON. The review carries
			// a derived verdict on its last line: VERDICT OK or VERDICT FAIL. Anything
			// else - a refusal, a truncated answer, a review that stopped before its
			// verdict - is not a verdict, and the gate fails.
			const reviewLines = parsed.review
				.split("\n")
				.map((l) => l.trim())
				.filter((l) => l.length > 0);
			const last = reviewLines[reviewLines.length - 1] ?? "";
			if (last === "VERDICT OK") {
				verdict = true;
			} else if (last === "VERDICT FAIL") {
				console.error("require-review-verdict: the review found problems - VERDICT FAIL");
			} else {
				console.error(
					`require-review-verdict: the review carries no verdict (its last line is ${JSON.stringify(last.slice(0, 60))})`,
				);
			}
		}
	}
}

if (verdict) console.log("VERDICT OK");
