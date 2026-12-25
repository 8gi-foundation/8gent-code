/** How a git or gh call that starts no shell is judged and shown: as the command it is. */

/** A word the model supplied, as opposed to a flag the tool wrote itself. */
export class ModelValue {
	constructor(readonly text: string) {}
}
export type ArgvWord = string | ModelValue;

export const argvText = (w: ArgvWord) => (w instanceof ModelValue ? w.text : w);

/**
 * Quote one argv word for display, so the gates read what actually runs. A
 * model value that starts with "-" is always quoted: on the approval card it
 * must read as data, never pass for one of the tool's own flags.
 */
function quoteWord(word: ArgvWord): string {
	const text = argvText(word);
	const looksLikeFlag = word instanceof ModelValue && text.startsWith("-");
	if (!looksLikeFlag && text !== "" && /^[A-Za-z0-9_./:@%+=,-]+$/.test(text)) return text;
	return `'${text.replace(/'/g, `'\\''`)}'`;
}

/** The command line an argv call is judged and shown as. Display only, never run. */
export function argvDisplay(bin: string, args: readonly ArgvWord[]): string {
	return [bin, ...args].map(quoteWord).join(" ");
}
