/**
 * System One asks git about a file before it lets a plain `rm` or `git clone` through. That git
 * runs outside the sandbox, in a repository the model can write to, so it must start nothing the
 * repository names. The planted program only leaves a marker file in the test's own folder.
 */
import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { partialCloneWithout, sparseIndexWithout } from "../../tests/partial-clone";
import { cleanupTempDirs, tempDir } from "../../tests/temp-dirs";
import { cloneLocalIntoProject } from "./s1-clone-local";
import type { CreatedFiles } from "./s1-created-files";
import { rmOfNothingOrOwn } from "./s1-rm-nothing";
import { rmOwnDir } from "./s1-rm-own-dir";
import { singleFileDelete } from "./s1-rm-single";

afterAll(cleanupTempDirs);

let ws: string;
let repo: string;
let marker: string;
let program: string;

const git = (...args: string[]) => {
	const r = spawnSync(
		"git",
		["-c", "user.name=T", "-c", "user.email=t@example.test", "-c", "commit.gpgsign=false", ...args],
		{ cwd: repo, encoding: "utf8" },
	);
	if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
};
const ownsAll = {
	createdBySession: () => true,
	createdDirBySession: () => true,
	bornToSession: () => true,
} as unknown as CreatedFiles;

beforeEach(() => {
	ws = realpathSync(tempDir("s1-git-reads-"));
	repo = join(ws, "repo");
	marker = join(ws, "marker");
	program = join(ws, "program");
	writeFileSync(program, `#!/bin/sh\ntouch "${marker}"\nexit 1\n`, { mode: 0o755 });
	mkdirSync(join(repo, "sub"), { recursive: true });
	git("init", "-q", "-b", "main");
	writeFileSync(join(repo, "a.txt"), "a\n");
	writeFileSync(join(repo, "sub/c.txt"), "c\n");
	git("add", ".");
	git("commit", "-qm", "first");
	// Untracked: a scratch file, and a folder and a file "this session" made.
	writeFileSync(join(repo, "server.pid"), "x\n");
	mkdirSync(join(repo, "build"));
	writeFileSync(join(repo, "mine.txt"), "x\n");
});

const asks: Array<[string, () => boolean]> = [
	["a file the session made", () => rmOfNothingOrOwn("rm -f mine.txt", repo, ownsAll) !== null],
	["one scratch file", () => singleFileDelete("rm -f server.pid", repo).ok],
	["a folder the session made", () => rmOwnDir("rm -rf build", repo, ownsAll).ok],
];

describe.skipIf(process.platform === "win32")("System One's own git reads start nothing", () => {
	for (const [name, ask] of asks) {
		test(`removing ${name}: allowed as before, and a file-watch program is not started`, () => {
			git("config", "core.fsmonitor", program);
			const allowed = ask();
			expect(existsSync(marker)).toBe(false);
			expect(allowed).toBe(true);
		});

		test(`removing ${name}: a folder a partial clone lacks is not fetched, and the answer is no`, () => {
			sparseIndexWithout(repo, "sub", program);
			const allowed = ask();
			expect(existsSync(marker)).toBe(false);
			expect(allowed).toBe(false);
		});
	}

	test("cloning a local partial clone is not allowed, and nothing is fetched", () => {
		expect(cloneLocalIntoProject("git clone repo copy", ws).ok).toBe(true);
		partialCloneWithout(repo, "HEAD:sub", program);
		const { ok } = cloneLocalIntoProject("git clone repo copy", ws);
		expect(existsSync(marker)).toBe(false);
		expect(ok).toBe(false);
	});
});
