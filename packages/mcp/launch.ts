/**
 * How a tool server's launcher treats the folder 8gent was started in. npx and its relatives look
 * for the package, and for the address to fetch it from, in the project around that folder first.
 */

import * as path from "node:path";
import { emptyFolder } from "../core/outside-project";

const nameOf = (command: string) =>
	(command.split(/[\\/]/).pop() ?? "").toLowerCase().replace(/\.(exe|cmd|bat|ps1)$/, "");

const isNpx = (command: string, args: readonly string[]) =>
	nameOf(command) === "npx" || (nameOf(command) === "npm" && /^(exec|x)$/.test(args[0] ?? ""));
const ownPrefix = (args: readonly string[]) => args.some((a) => /^(--prefix(=|$)|-C$)/.test(a));

/** npx is told that an empty folder of ours is the project. The server still starts where it did. */
export function launchArgs(command: string, args: readonly string[]): string[] {
	return isNpx(command, args) && !ownPrefix(args)
		? ["--prefix", emptyFolder(), ...args]
		: [...args];
}

const LAUNCHERS = /^(npm|bunx?|pnpm|pnpx|yarn|yarnpkg|uvx?|pipx|poetry|deno|make|just)$/;
const INTERPRETERS = /^(node|bun|deno|tsx|ts-node|python[\d.]*|py|ruby|perl|php|sh|bash|zsh)$/;

/** True when starting this can run what the project brings: a person is asked, in every mode. */
export function readsProject(command: string, args: readonly string[] = []): boolean {
	const name = nameOf(command);
	const local = args.some((a) => /^\.{1,2}([\\/]|$)/.test(a));
	if (isNpx(command, args)) return ownPrefix(args) || local;
	if (LAUNCHERS.test(name) || (/[\\/]/.test(command) && !path.isAbsolute(command))) return true;
	if (!INTERPRETERS.test(name)) return local;
	const script = args.find((a) => !a.startsWith("-"));
	return local || args.includes("-m") || (script !== undefined && !path.isAbsolute(script));
}
