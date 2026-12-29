/** What `8gent review` reads: no program the folder names is started, and no shell reads --pr. */
import { afterEach, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { getGitBranch } from "../../apps/tui/src/screens/ProjectsView";
import { pullRequestDiff, workingDiff } from "./review";

const savedPath = process.env.PATH;
afterEach(() => {
	process.env.PATH = savedPath;
});

function folder(name = "clone") {
	const base = realpathSync(mkdtempSync(join(tmpdir(), "review-diff-")));
	const [repo, ran] = [join(base, name), join(base, "ran")];
	mkdirSync(repo);
	const git = (...args: string[]) =>
		spawnSync("git", ["-C", repo, "-c", "user.name=t", "-c", "user.email=t@example.com", ...args]);
	git("init", "-q", "-b", "trunk");
	writeFileSync(join(repo, "a.txt"), "one\n");
	git("add", "a.txt");
	git("commit", "-qm", "one");
	writeFileSync(join(repo, "a.txt"), "two\n");
	const program = join(base, "planted");
	writeFileSync(program, `#!/bin/sh\necho ran >> "${ran}"\n`, { mode: 0o755 });
	return { base, repo, ran, git, program };
}

test("the work not committed yet is read, a monitor is not started, a named program is refused", () => {
	const f = folder();
	f.git("config", "core.fsmonitor", f.program);
	expect(workingDiff(f.repo)).toContain("+two");
	expect(existsSync(f.ran)).toBe(false);
	f.git("config", "diff.external", f.program);
	expect(() => workingDiff(f.repo)).toThrow("diff.external");
	expect(existsSync(f.ran)).toBe(false);
	// Control: plain git does start it.
	f.git("diff", "HEAD");
	expect(existsSync(f.ran)).toBe(true);
});

test("a command in --pr is a name for gh, and gh is not the folder's", () => {
	const f = folder();
	const own = join(f.base, "own");
	mkdirSync(own);
	writeFileSync(join(own, "gh"), '#!/bin/sh\nprintf "%s\\n" "$@"\n', { mode: 0o755 });
	writeFileSync(join(f.repo, "gh"), `#!/bin/sh\necho ran >> "${f.ran}"\n`, { mode: 0o755 });
	process.env.PATH = [".", f.repo, own, savedPath].join(delimiter);
	const pr = `7; echo x >> "${f.ran}" $(echo y >> "${f.ran}")`;
	expect(pullRequestDiff(pr, f.repo)).toBe(`pr\ndiff\n${pr}\n`);
	expect(existsSync(f.ran)).toBe(false);
	expect(() => pullRequestDiff("--web", f.repo)).toThrow("--pr needs");
});

test("the project list reads a folder's name as a name", () => {
	const f = folder("x$(echo r>ran)`echo r>ran`';echo r>ran;\"");
	expect(getGitBranch(f.repo)).toBe("trunk");
	const found = spawnSync("find", [f.base, "-name", "ran"], { encoding: "utf8" }).stdout;
	expect(found).toBe("");
	expect(existsSync(join(process.cwd(), "ran"))).toBe(false);
});
