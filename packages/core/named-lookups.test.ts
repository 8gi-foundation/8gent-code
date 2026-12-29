/**
 * Every place in our own code that asks for a package by name while 8gent runs, or that reads out of
 * a node_modules folder. In the one-file program such a name is looked for in the project, and what
 * is found there runs (one-file.ts). A new place needs a reason here, and must not reach the project.
 * What the libraries ask for is checked on the finished program: scripts/lib/own-files-only.ts.
 */
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";

const ROOT = resolve(import.meta.dir, "../..");
const ASKS =
	/createRequire\(|resolveSync\(|import\.meta\.resolve|require\.resolve\(|(?<![\w.$])(?:import|require)\((?:\s|\/\*[^*]*\*\/)*[^"'\s)]|new Worker\(|(?:cwd\(\)|cwd|workspace|root|dir)\s*,\s*["'`](?:\.\/)?node_modules/;

/** File and number of lines, and why it stays. */
const REASONS: Record<string, [number, string]> = {
	"apps/tui/src/lib/mouse-wiring.ts": [2, "not in the one-file program; else from our own package"],
	"apps/tui/src/lib/termux-handoff.ts": [1, "node:child_process, a part of Bun and Node"],
	"bin/8gent.ts": [1, "the pet, only from our own checkout (repoRoot)"],
	"packages/app-creator/loader.ts": [1, "an app the person made, by its full path"],
	"packages/core/one-file.ts": [1, "mermaid from our own package, not in the one-file program"],
	"packages/decide/backends/llamacpp.ts": [
		1,
		"not in the one-file program; else from our own place",
	],
	"packages/eight/doctor-environment.ts": [
		1,
		"doctor: our own installed parts, by their full path",
	],
	"packages/extensions/host.ts": [1, "an extension the person allowed, by its full path"],
	"packages/extensions/loader.ts": [1, "an extension the person allowed, by its full path"],
	"packages/node-compat/bun-shim.ts": [
		1,
		"the Node build's Bun.resolveSync: from the folder it is given",
	],
	"packages/node-compat/bun-sqlite.ts": [1, "better-sqlite3 from our own package, Node build only"],
	"packages/self-autonomy/selfimprove.ts": [
		2,
		"links the workspace's own packages for its own tests",
	],
	"packages/terminal-tab/pty-available.ts": [1, "node-pty from beside our own bridge file"],
	"packages/terminal-tab/pty-bridge.cjs": [1, "node-pty from beside our own bridge file"],
};

test("no new place asks for a package by name", () => {
	const seen: Record<string, number> = {};
	for (const top of ["packages", "apps/tui/src", "bin"])
		for (const at of new Bun.Glob("**/*.{ts,tsx,js,cjs,mjs}").scanSync(join(ROOT, top))) {
			const file = `${top}/${at.replaceAll("\\", "/")}`;
			if (/\.test\.|__tests__|\/(eval|node_modules|dist)\//.test(file)) continue;
			const lines = readFileSync(join(ROOT, file), "utf8").split("\n");
			const n = lines.filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l) && ASKS.test(l)).length;
			if (n) seen[file] = n;
		}
	const listed = Object.fromEntries(Object.entries(REASONS).map(([f, [n]]) => [f, n]));
	expect(seen).toEqual(listed);
});
