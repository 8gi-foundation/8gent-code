import { afterEach, beforeEach, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { partialCloneWithout } from "../../../../tests/partial-clone";
import { computeGitSync } from "./useGitSync.js";

let root: string;
let repo: string;
const git = (...args: string[]) => {
	const r = spawnSync("git", ["-c", "user.name=T", "-c", "user.email=t@example.test", ...args], {
		cwd: repo,
		encoding: "utf8",
	});
	if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
};
beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "git-sync-"));
	repo = join(root, "repo");
	mkdirSync(repo);
	git("init", "-q", "-b", "main");
	git("commit", "-q", "--allow-empty", "-m", "first");
	git("branch", "upstream");
	git("branch", "-q", "-u", "upstream");
	git("commit", "-q", "--allow-empty", "-m", "second");
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

// The header asks git about the folder every 30 seconds, outside the command sandbox.
test.skipIf(process.platform === "win32")(
	"the header counts commits, and never fetches one a partial clone lacks",
	async () => {
		expect((await computeGitSync(repo)).ahead).toBe(1);
		const marker = join(root, "marker");
		const program = join(root, "program");
		writeFileSync(program, `#!/bin/sh\ntouch "${marker}"\nexit 1\n`, { mode: 0o755 });
		partialCloneWithout(repo, "upstream", program);
		expect((await computeGitSync(repo)).status).toBe("no-upstream");
		expect(existsSync(marker)).toBe(false);
	},
);
