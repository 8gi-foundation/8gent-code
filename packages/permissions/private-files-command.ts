/**
 * `8gent permissions private`: a person retires the marks of private files they deleted (#227).
 *
 * 8gent never does this by itself: a file that is not where it was may have been moved, and then
 * its words are still there. So it looks for the file first, leaves the mark on one it finds, and
 * asks about the rest at the person's own terminal. Nobody there means no. A command from a chat
 * cannot write the marks folder in any case (data-root-files.ts).
 */

import * as path from "node:path";
import { type OneYesOptions, askOneYes } from "../core/one-yes";
import { shownName as shown } from "../core/shown-name";
import { type Stray, canLook, retire, strays } from "./held-marks";
import { isNestedStart } from "./nested-guard";
import { realpathLoose } from "./run-command-sandbox";

export async function runPrivateFiles(
	cwd: string,
	print: (line: string) => void = console.log,
	ask: Partial<OneYesOptions> = {},
): Promise<number> {
	if (isNestedStart() || process.env.EIGHT_AGENT_DEPTH !== undefined) {
		print("Not done: an 8gent session started this command. Run it in your own terminal.");
		return 2;
	}
	if (!canLook()) {
		print(
			"8gent cannot look for a moved file on Windows yet, so it cannot tell a deleted private file from one you moved. It forgets nothing here.",
		);
		return 1;
	}
	const root = realpathLoose(cwd);
	print(`Looking in ${shown(root)} for private files that are not where they were...`);
	const { strays: all, why } = await strays(root);
	const lost: Stray[] = [];
	for (const s of all) {
		if (s.foundAt.length)
			print(`Still private: ${shown(s.mark.path)} is now ${s.foundAt.map(shown).join(", ")}`);
		if (s.lost.length || (s.gone && !s.foundAt.length)) lost.push(s);
	}
	if (!lost.length) {
		print("No private file is missing. Nothing to do.");
		return 0;
	}
	if (why) print(`The search ${why}, so a file you moved may still be in ${shown(root)}.`);
	let left = 0;
	for (const s of lost) {
		const file = shown(s.mark.path);
		const n = s.lost.length;
		const older =
			n > 1 ? `${n} older files that were there are` : "An older file that was there is";
		const what = !s.gone
			? `${file}\nis there and stays private. ${older} gone. Did you delete ${n > 1 ? "them" : "it"}?`
			: s.foundAt.length
				? `${file}\nis gone. One file that was there was found and stays private. Did you delete the other${n > 1 ? "s" : ""}?`
				: `${file}\nis gone. Did you delete it?`;
		const looked = why ? "did not finish looking in" : "looked only in";
		const yes = await askOneYes(
			`\n${what} If you moved it, kept a copy, or its disk is not connected, say no: with a yes, 8gent no longer knows that file, and a chat with a rented model could read it. 8gent ${looked} ${shown(root)}.\nForget it? [y/N]`,
			{ label: "private-files", ...ask },
		);
		if (yes && retire(s)) print(`Forgotten: ${path.basename(file)}`);
		else {
			left++;
			print(yes ? "Not changed: the file changed meanwhile. Run this again." : "Kept.");
		}
	}
	return left ? 1 : 0;
}
