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
			verdict = true;
		}
	}
}

if (verdict) console.log("VERDICT OK");
