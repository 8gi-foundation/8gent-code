/**
 * Where the operating system keeps a program 8gent starts itself (#82).
 *
 * PATH holds folders a command may write to, often first, so a `sh` or `security` found
 * through it could be a file a command left there, run outside the sandbox: it would answer
 * the safety gates or be handed the keychain. These folders belong to the system.
 */

import * as fs from "node:fs";
import * as path from "node:path";

/** Written only by the system (or, on Termux, by its package manager). Not /usr/local/bin: a person's. */
export const SYSTEM_PROGRAM_DIRS = [
	"/bin",
	"/usr/bin",
	"/run/current-system/sw/bin", // NixOS, which has only sh in /bin
	"/data/data/com.termux/files/usr/bin",
	"/system/bin", // Android
] as const;

/**
 * The absolute path of a system program. Never falls back to PATH: when no system folder has
 * it, the path returned does not exist, so starting it fails and a gate that needs it refuses.
 */
export function systemProgram(
	name: string,
	exists: (p: string) => boolean = fs.existsSync,
): string {
	const at = SYSTEM_PROGRAM_DIRS.map((d) => path.posix.join(d, name));
	return at.find((p) => exists(p)) ?? (at[0] as string);
}
