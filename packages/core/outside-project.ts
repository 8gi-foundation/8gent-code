/**
 * Programs 8gent starts on its own account come from outside the project.
 *
 * The folder a person types `8gent` in may be a fresh clone nobody has read. Two things would let
 * its files run: PATH, when it names that folder, a relative one or the project's
 * node_modules/.bin; and Python, which looks for modules where it is started. So such a program is
 * found by its absolute path outside the project, and Python starts in an empty folder of ours.
 *
 * Not for a command the person or the model asks for: that one sees PATH as the person set it.
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { resolveHome } from "./home";

/** A folder that holds one of these belongs to a project, whether or not it is the top one. */
const PROJECT_MARKS = [
	".git",
	".hg",
	".svn",
	".jj",
	"package.json",
	"node_modules",
	"tsconfig.json",
	"jsconfig.json",
	"bunfig.toml",
	"pyproject.toml",
];

/** Symlinks resolved; a path that does not exist keeps its last parts as text. */
function realPath(p: string): string {
	const abs = path.resolve(p);
	try {
		return fs.realpathSync(abs);
	} catch {
		const parent = path.dirname(abs);
		return parent === abs ? abs : path.join(realPath(parent), path.basename(abs));
	}
}

/** True when `child` is `dir` or lies in it. */
function within(child: string, dir: string): boolean {
	const rel = path.relative(dir, child);
	return rel === "" || (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

/** The topmost folder of the project around `cwd`, never the home folder or one above it. */
export function projectTop(cwd: string, home: string = resolveHome()): string | null {
	const realHome = realPath(home);
	let top: string | null = null;
	for (let dir = realPath(cwd); ; dir = path.dirname(dir)) {
		if (within(realHome, dir) || dir === path.dirname(dir)) return top;
		if (!top || PROJECT_MARKS.some((m) => fs.existsSync(path.join(dir, m)))) top = dir;
	}
}

/** The projects 8gent has stood or worked in since it started: leaving one trusts it no more. */
const projects = new Map<string, string | null>();

/** 8gent works in `dir`, which need not be the folder it stands in (`run --cwd`, a session, a copy). */
export function worksIn(dir: string): void {
	const at = path.resolve(dir);
	if (!projects.has(at)) projects.set(at, projectTop(at));
}

/** The folder 8gent stands in; "" when it is gone. */
function standing(): string {
	try {
		return process.cwd();
	} catch {
		return "";
	}
}
worksIn(standing() || path.parse(import.meta.dirname).root);

/** A PATH-like list without relative entries, those in the project, and those that hold it. */
export function outsideProject(
	list: string,
	cwd: string = process.cwd(),
	home: string = resolveHome(),
): string {
	const here = standing();
	if (here) worksIn(here);
	const tops = new Set(
		[cwd, here].map((dir) => dir && projectTop(dir, home)).concat(...projects.values()),
	);
	return list
		.split(path.delimiter)
		.filter((dir) => {
			if (!dir || !path.isAbsolute(dir)) return false;
			const real = realPath(dir);
			return [...tops].every(
				(top) =>
					!top || (!within(real, top) && !within(top, real) && !within(path.resolve(dir), top)),
			);
		})
		.join(path.delimiter);
}

function pathOf(env: NodeJS.ProcessEnv): string {
	const key = Object.keys(env).find((k) =>
		process.platform === "win32" ? k.toLowerCase() === "path" : k === "PATH",
	);
	return (key && env[key]) || "";
}

/** Where a program is, looked up only outside the project around `cwd`; null when nowhere. */
export function findOutside(
	name: string,
	cwd: string = process.cwd(),
	list: string = pathOf(process.env),
): string | null {
	const win = process.platform === "win32";
	const file = win && !/\.(exe|com|cmd|bat)$/i.test(name) ? `${name}.exe` : name;
	for (const dir of outsideProject(list, cwd).split(path.delimiter)) {
		if (!dir) continue;
		const at = path.join(dir, file);
		try {
			if (!fs.statSync(at).isFile()) continue;
			if (!win) fs.accessSync(at, fs.constants.X_OK);
			return at;
		} catch {
			/* not here */
		}
	}
	return null;
}

/** findOutside for a spawn: a program that is nowhere fails to start, it is never looked up again. */
export const ownProgram = (name: string, cwd: string = process.cwd(), list?: string): string =>
	findOutside(name, cwd, list) ?? path.join(path.parse(cwd).root, "not-found", name);

/**
 * The same where the program stands in a variable, which a person may have set: a path is started
 * as it is, and on Windows a script by that name counts too.
 */
export function ownFile(program: string, cwd?: string): string {
	if (/[\\/]/.test(program)) return program;
	const scripts = process.platform === "win32" ? [".cmd", ".bat"] : [];
	for (const name of [program, ...scripts.map((s) => program + s)]) {
		const at = findOutside(name, cwd);
		if (at) return at;
	}
	return ownProgram(program, cwd);
}

/** The environment for such a program: PATH and Python's own search path without the project. */
export function outsideEnv(cwd: string = process.cwd()): NodeJS.ProcessEnv {
	const env = { ...process.env };
	for (const k of Object.keys(env)) if (k.toLowerCase() === "path") delete env[k];
	env.PATH = outsideProject(pathOf(process.env), cwd);
	const python = outsideProject(process.env.PYTHONPATH ?? "", cwd);
	if (python) env.PYTHONPATH = python;
	else delete env.PYTHONPATH;
	return env;
}

let empty: string | undefined;

/** One empty private folder for this process. Python and version managers read files where they start. */
export function emptyFolder(): string {
	if (!empty || !fs.existsSync(empty)) {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "8gent-empty-"));
		if (!empty)
			process.on("exit", () => empty && fs.rmSync(empty, { recursive: true, force: true }));
		empty = dir;
	}
	return empty;
}

/**
 * How to start Python without the project. Not `-I`: it also hides what the person installed with
 * `pip install --user`.
 */
export function ownPython(): { command: string; cwd: string; env: NodeJS.ProcessEnv } {
	return { command: ownProgram("python3"), cwd: emptyFolder(), env: outsideEnv() };
}
