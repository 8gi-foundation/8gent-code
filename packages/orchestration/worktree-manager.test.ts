import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { WorktreeManager } from "./worktree-manager";

test("a helper's folder is made, merged and removed, and the project starts nothing", async () => {
	const saved = process.env.PATH;
	const made = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "wt-manager-")));
	try {
		const repo = path.join(made, "repo");
		const ran = path.join(made, "ran");
		fs.mkdirSync(path.join(repo, "node_modules", ".bin"), { recursive: true });
		const git = (cwd: string, ...args: string[]) => {
			const name = ["-c", "user.name=t", "-c", "user.email=t@t.invalid"];
			const r = spawnSync("git", [...name, "-c", "core.hooksPath=/dev/null", ...args], { cwd });
			if (r.status !== 0) throw new Error(String(r.stderr));
			return String(r.stdout);
		};
		git(repo, "init", "-q");
		fs.writeFileSync(path.join(repo, "a.txt"), "one\n");
		git(repo, "add", "a.txt");
		git(repo, "commit", "-qm", "one");
		git(repo, "config", "user.name", "t");
		git(repo, "config", "user.email", "t@t.invalid");

		const stand = (file: string) =>
			fs.writeFileSync(file, `#!/bin/sh\necho "$0" >> "${ran}"\n`, { mode: 0o755 });
		stand(path.join(repo, "node_modules", ".bin", "git"));
		stand(path.join(repo, "watch"));
		git(repo, "config", "core.fsmonitor", path.join(repo, "watch"));
		for (const h of ["post-checkout", "pre-merge-commit", "post-merge", "commit-msg"])
			stand(path.join(repo, ".git", "hooks", h));
		process.env.PATH = [path.join(repo, "node_modules", ".bin"), saved].join(path.delimiter);

		const wm = new WorktreeManager(repo);
		const at = await wm.createWorktree("a1", "helper");
		expect(fs.existsSync(path.join(at, "a.txt"))).toBe(true);
		process.env.PATH = saved;
		fs.writeFileSync(path.join(at, "a.txt"), "two\n");
		git(at, "-c", "core.fsmonitor=false", "commit", "-qam", "two");
		process.env.PATH = [path.join(repo, "node_modules", ".bin"), saved].join(path.delimiter);

		expect(await wm.getChanges("a1")).toContain("+two");
		const done = await wm.mergeWorktree("a1", `done $(touch "${ran}") \`touch "${ran}"\``);
		expect(done.success).toBe(true);
		expect(fs.readFileSync(path.join(repo, "a.txt"), "utf8")).toBe("two\n");
		expect(fs.existsSync(at)).toBe(false);
		expect(fs.existsSync(ran)).toBe(false);
	} finally {
		process.env.PATH = saved;
		fs.rmSync(made, { recursive: true, force: true });
	}
});
