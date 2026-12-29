/** The credential helper that answers is the person's own, never one a project names. */
import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gitRead, savedGitPassword } from "./git-read";

test("a saved password is asked of the person's helper, not of the folder's", () => {
	const base = mkdtempSync(join(tmpdir(), "saved-git-password-"));
	const [repo, home, ran] = [join(base, "repo"), join(base, "home"), join(base, "ran")];
	const helper = (name: string, more = "") => {
		writeFileSync(join(base, name), `#!/bin/sh\n${more}\n`);
		chmodSync(join(base, name), 0o755);
		return join(base, name);
	};
	const before = [process.cwd(), process.env.HOME] as const;
	try {
		mkdirSync(repo);
		mkdirSync(home);
		spawnSync("git", ["init", "-q", repo]);
		const planted = helper("planted", `echo ran >> "${ran}"`);
		spawnSync("git", ["-C", repo, "config", "credential.helper", planted]);
		spawnSync("git", ["-C", repo, "config", "remote.origin.url", "https://a.example/o/r"]);
		process.chdir(repo);
		process.env.HOME = home;
		spawnSync("git", ["credential", "fill"], {
			input: "protocol=https\nhost=a.example\n\n",
			env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
		});
		expect(existsSync(ran)).toBe(true);
		rmSync(ran);
		expect(savedGitPassword("a.example", home)).toBe("");
		const own = helper("own", "echo username=u\necho password=kept");
		writeFileSync(join(home, ".gitconfig"), `[credential]\n\thelper = ${own}\n`);
		expect(savedGitPassword("a.example", home)).toBe("kept");
		expect(savedGitPassword("a.example';touch x;'", home)).toBe("");
		expect(existsSync(ran)).toBe(false);
		expect(gitRead(repo, ["remote", "get-url", "origin"]).stdout).toBe("https://a.example/o/r\n");
	} finally {
		process.chdir(before[0]);
		if (before[1] === undefined) Reflect.deleteProperty(process.env, "HOME");
		else process.env.HOME = before[1];
		rmSync(base, { recursive: true, force: true });
	}
});
