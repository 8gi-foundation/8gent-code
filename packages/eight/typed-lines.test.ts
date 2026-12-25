/**
 * Text typed into an open session: in a shell it is held to the rules term_spawn's command met, and
 * in another program to the project's paths. With --yes and nobody there, as in the worst case.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { rmRetry } from "../../tests/rm-retry";
import {
	forgetFolders,
	isAnswer,
	outsidePathRefusal,
	runsShell,
	typedCommandRefusal,
} from "./typed-lines";

let base: string;
let root: string;
let out: string;
const saved = process.env.EIGHT_WORKSPACE_ROOT;
beforeEach(() => {
	base = realpathSync(mkdtempSync(join(tmpdir(), "typed-")));
	[root, out] = [join(base, "project"), join(base, "outside")];
	mkdirSync(join(root, "sub/deep"), { recursive: true });
	mkdirSync(out);
	symlinkSync(out, join(root, "sub/link"));
	process.env.EIGHT_WORKSPACE_ROOT = root;
});
afterEach(() => {
	forgetFolders("s");
	if (saved === undefined) Reflect.deleteProperty(process.env, "EIGHT_WORKSPACE_ROOT");
	else process.env.EIGHT_WORKSPACE_ROOT = saved;
	rmRetry(base);
});
const typed = (text: string) => typedCommandRefusal("s", text, root);

test("which sessions run a shell", () => {
	for (const c of [
		"sh",
		"/bin/bash",
		"-zsh",
		"env sh",
		"'bash' '-i'",
		"$SHELL",
		"script log.txt",
		"npm exec",
		"cd sub && fish",
		"pwsh.exe",
	])
		expect(runsShell(c), c).toBe(true);
	for (const c of ["python3", "node", "less notes.txt", "bun repl", "pi", "hermes"])
		expect(runsShell(c), c).toBe(false);
});

describe("a line for a shell", () => {
	test("a write outside the project is refused, however it is spelled", async () => {
		for (const c of [
			`touch ${out}/a`,
			`echo x > ${out}/a`,
			`cp a.txt ${out}/`,
			"touch ../outside/a",
			"echo ok\ntouch ../outside/a",
			"touch sub/link/a",
		])
			expect(await typed(c), c).not.toBeNull();
	});
	test("a cd out of the project is refused, and so is a bare cd", async () => {
		for (const c of ["cd ..", `cd ${out}`, "cd", "cd ~", "pushd ..", "cd sub/link", 'cd "$X"'])
			expect(await typed(c), c).not.toBeNull();
	});
	test("after a cd, a path that climbs out from either folder is refused", async () => {
		expect(await typed("cd sub")).toBeNull();
		expect(await typed("touch ../../outside/a")).not.toBeNull();
		expect(await typed("touch ../a")).not.toBeNull();
		// Only from the new folder does this name lead out.
		expect(await typed("touch link/a")).not.toBeNull();
		expect(await typed("touch b.txt")).toBeNull();
	});
	test("ordinary lines go", async () => {
		for (const c of ["ls", "echo hi", "touch a.txt", "cat sub/a.txt > b.txt", "true 2>/dev/null"])
			expect(await typed(c), c).toBeNull();
	});
});

describe("a line for another program", () => {
	test("a path outside is refused, in code and as a word", () => {
		for (const c of [
			`open('${out}/a','w').write('x')`,
			`require("fs").writeFileSync("${out}/a","x")`,
			`s ${out}/a`,
			"open('../outside/a','w')",
		])
			expect(outsidePathRefusal(c, root), c).not.toBeNull();
	});
	test("answers, searches and paths inside go", () => {
		for (const c of [
			"y",
			"3",
			"q",
			"/help",
			"/a-word-to-search",
			"print(1/2)",
			"open('sub/a')",
			"use $x here",
		])
			expect(outsidePathRefusal(c, root), c).toBeNull();
	});
	test("with no project folder set there is no rule, as for run_command", () => {
		Reflect.deleteProperty(process.env, "EIGHT_WORKSPACE_ROOT");
		expect(outsidePathRefusal(`s ${out}/a`, root)).toBeNull();
	});
});

test("an answer is not a command", () => {
	for (const a of ["y", "N", "yes", "12", " q "]) expect(isAnswer(a), a).toBe(true);
	for (const a of ["touch a", "y; rm a", "yes | sh", "ls"]) expect(isAnswer(a), a).toBe(false);
});
