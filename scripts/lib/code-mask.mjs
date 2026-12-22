/**
 * codeMask(text): 1 where a character is code, 0 inside a string, template literal or comment.
 *
 * Both gates that read source text need this, and a second implementation of it would
 * be a second set of false positives. The failure it exists for: a checker that matches
 * the word it looks for inside a fixture string or a comment, and reports the file that
 * was only *describing* the pattern.
 */
export function codeMask(text) {
	const mask = new Uint8Array(text.length).fill(1);
	let i = 0;
	while (i < text.length) {
		const c = text[i];
		if (c === "/" && text[i + 1] === "/") {
			while (i < text.length && text[i] !== "\n") mask[i++] = 0;
			continue;
		}
		if (c === "/" && text[i + 1] === "*") {
			const end = text.indexOf("*/", i + 2);
			const stop = end === -1 ? text.length : end + 2;
			while (i < stop) mask[i++] = 0;
			continue;
		}
		if (c === '"' || c === "'" || c === "`") {
			const quote = c;
			mask[i++] = 0;
			while (i < text.length) {
				if (text[i] === "\\") {
					mask[i++] = 0;
					if (i < text.length) mask[i++] = 0;
					continue;
				}
				if (text[i] === quote) {
					mask[i++] = 0;
					break;
				}
				mask[i++] = 0;
			}
			continue;
		}
		i++;
	}
	return mask;
}

/**
 * skeleton(text): the same text with every non-code character blanked to a space,
 * newlines kept. Structure (parens, identifiers, call sites) is then unambiguous:
 * a `(` inside a string can no longer look like a call. Indices are preserved, so a
 * match found here can be read back out of the original text.
 */
export function skeleton(text) {
	const mask = codeMask(text);
	let out = "";
	for (let i = 0; i < text.length; i++) out += mask[i] ? text[i] : text[i] === "\n" ? "\n" : " ";
	return out;
}
