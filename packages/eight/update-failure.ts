/**
 * The failure a person sees when no update source answers.
 *
 * Today, on this machine:
 *
 *     $ 8gent update
 *     8gent v0.20.48, installed as a binary (updates from GitHub releases).
 *     Update failed: GitHub releases answered 404
 *
 * That is accurate and useless. It names one vendor, gives no next action, and does not say whether anything was written.
 * The decision from 08 Dec is "fail with one plain line instead of a dead end" - so this module owns that line, and the
 * properties below are what make it a plain line rather than a paragraph:
 *
 *   * exactly one line, whatever happened;
 *   * every source that was tried is named, so "404" is never the whole story;
 *   * it says nothing was installed, because that is the question a person actually has;
 *   * it ends with one action, not a diagnosis.
 */

export type Attempt = { source: string; why: string };

export type FailureOptions = {
	/** where a person can get a fresh build by hand - the one action offered */
	reinstallUrl?: string;
};

/** Cut near `n`, but not in the middle of a word - a truncated word reads as corruption, not as brevity. */
function cutAtWord(text: string, n: number): string {
	const head = text.slice(0, n);
	const space = head.lastIndexOf(" ");
	return space > n - 30 ? head.slice(0, space) : head;
}

/** "3 sources" -> "3 sources", "1 source" -> "1 source". Small, but a wrong plural in the one line is noise. */
function count(n: number, noun: string): string {
	return `${n} ${noun}${n === 1 ? "" : "s"}`;
}

/**
 * One line, and never a stack trace. `why` strings are truncated per source so a long HTML body cannot turn this into a
 * log dump - the point of the line is that it stays one line.
 */
export function updateFailureLine(attempts: Attempt[], o: FailureOptions = {}): string {
	const url = o.reinstallUrl ?? "https://downloads.8gi.org/8gent";
	if (attempts.length === 0) {
		// Nothing was even tried: that is a bug in the caller, and it should read like one rather than like a network fault.
		return `Update failed: no source was tried, so nothing was installed. Reinstall from ${url}`;
	}
	const named = attempts
		.map((a) => {
			const why = (a.why ?? "").replace(/\s+/g, " ").trim();
			// 120, not 60: a security-shaped reason ("has no SHA256SUMS.minisig; refusing unsigned checksums") is
			// exactly the text worth keeping, and truncating it to "refusing unsigned chec..." helps nobody.
			const short = why.length > 120 ? `${cutAtWord(why, 117)}...` : why;
			return short ? `${a.source} (${short})` : a.source;
		})
		.join(", ");
	return `Update failed: no update source answered - tried ${count(attempts.length, "source")}: ${named}. Nothing was installed; reinstall from ${url}`;
}

/** The line must not be a paragraph. A test asserts this; callers should not have to. */
export function isOneLine(text: string): boolean {
	return !text.includes("\n") && !text.includes("\r");
}
