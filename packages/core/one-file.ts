/**
 * True inside the one-file program (scripts/build-binaries.ts). There Bun looks for every package
 * that is not in the program in the folder the person stands in, and runs what it finds. So nothing
 * may be asked for by name there: code that needs an optional package goes without it instead.
 * The build checks this (scripts/lib/own-files-only.ts).
 */
import { createRequire } from "node:module";

export const IN_ONE_FILE = /(^|[\\/])(\$bunfs|~BUN)([\\/]|$)/i.test(import.meta.url);

/** The mermaid file that was installed with 8gent, never one of the open project. Null: no picture. */
export function ownMermaid(): string | null {
	if (IN_ONE_FILE) return null;
	try {
		return createRequire(import.meta.url).resolve("mermaid/dist/mermaid.min.js");
	} catch {
		return null;
	}
}
