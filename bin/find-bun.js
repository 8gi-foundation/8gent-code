import { accessSync, constants, existsSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

// The rule of packages/core/outside-project.ts in plain JS, for the launcher, which runs before
// the build: a `bun` that the project ships (its node_modules/.bin, a relative PATH entry) is never
// the one that starts 8gent. packages/core/outside-project.test.ts holds the two to the same answers.

const MARKS = [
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

function real(p) {
	try {
		return realpathSync(p);
	} catch {
		return resolve(p);
	}
}

function within(child, dir) {
	const rel = relative(dir, child);
	return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

function projectTop(cwd, home) {
	let top = null;
	for (let dir = real(cwd); ; dir = dirname(dir)) {
		if (within(home, dir) || dir === dirname(dir)) return top;
		if (!top || MARKS.some((m) => existsSync(join(dir, m)))) top = dir;
	}
}

/** The absolute path of the person's own bun, or null. */
export function findBun(list = process.env.PATH ?? "", cwd = process.cwd(), home = homedir()) {
	const top = projectTop(cwd, real(home));
	const win = process.platform === "win32";
	for (const dir of list.split(delimiter)) {
		if (!dir || !isAbsolute(dir)) continue;
		const at = real(dir);
		if (top && (within(at, top) || within(top, at) || within(resolve(dir), top))) continue;
		const file = join(dir, win ? "bun.exe" : "bun");
		try {
			if (!statSync(file).isFile()) continue;
			if (!win) accessSync(file, constants.X_OK);
			return file;
		} catch {
			// not here
		}
	}
	return null;
}
