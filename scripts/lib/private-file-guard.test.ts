/**
 * scripts/private-file-guard.py: no commit that holds a file marked to stay off GitHub is sent there.
 *
 * Every remote here is a bare repository in a temp folder. Nothing in this file can reach a real one.
 * The two kinds of push we never run, a mirror and a deletion, are given to the hook as the lines git
 * would write for them.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const GUARD = join(import.meta.dir, "..", "private-file-guard.py");
// Split here, so that this file does not carry the marker itself.
const MARKER = `Not for Git${"Hub"}`;
const DOC_MARKER = `Do not copy this file to Git${"Hub"}`;
const SECRET = "the-gap-is-behind-the-third-door";
const NONE = "0".repeat(40);

let dir: string;
let repo: string;
let remote: string;

const ENV = {
	PATH: process.env.PATH ?? "",
	HOME: "/nonexistent",
	GIT_CONFIG_GLOBAL: "/dev/null",
	GIT_CONFIG_SYSTEM: "/dev/null",
	GIT_AUTHOR_NAME: "test",
	GIT_AUTHOR_EMAIL: "test@example.invalid",
	GIT_COMMITTER_NAME: "test",
	GIT_COMMITTER_EMAIL: "test@example.invalid",
};

function run(cmd: string, args: string[], cwd = repo, input = "") {
	const r = spawnSync(cmd, args, { cwd, encoding: "utf8", env: ENV, input });
	return { status: r.status, text: `${r.stdout}${r.stderr}`, stdout: r.stdout };
}
function git(...args: string[]): string {
	const r = run("git", args);
	if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.text}`);
	return r.stdout.trim();
}
function put(path: string, body: string): void {
	mkdirSync(join(repo, path, ".."), { recursive: true });
	writeFileSync(join(repo, path), body);
}
function commit(message: string): string {
	git("add", "-A");
	git("commit", "-q", "--allow-empty", "-m", message);
	return git("rev-parse", "HEAD");
}
const check = (...revs: string[]) => run("python3", [GUARD, "check", remote, ...revs]);
const install = (...args: string[]) => run("python3", [GUARD, "install", ...args]);
const hook = (input: string, url = remote) =>
	run(join(repo, ".git/hooks/pre-push"), ["public", url], repo, input);
const remoteRefs = () => run("git", ["--git-dir", remote, "for-each-ref", "--format=%(refname)"]).stdout;

/** A marked file in an older commit that a later commit removes. */
function plantAndRemove(): string {
	put("docs/gaps.md", `# Gaps\n\n> **${MARKER}.**\n\n${SECRET}\n`);
	const planted = commit("add gaps");
	git("rm", "-q", "docs/gaps.md");
	commit("remove gaps");
	return planted;
}

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "private-file-guard-"));
	repo = join(dir, "repo");
	remote = join(dir, "public.git");
	mkdirSync(repo);
	run("git", ["init", "-q", "--bare", "-b", "main", remote], dir);
	git("init", "-q", "-b", "main");
	git("remote", "add", "public", remote);
	put("README.md", "hello\n");
	commit("first");
	git("push", "-q", "public", "main");
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("what is refused", () => {
	test("a marked file in an older commit that a later commit removed", () => {
		const planted = plantAndRemove();
		const r = check("HEAD");
		expect(r.status).toBe(1);
		expect(r.text).toContain("docs/gaps.md");
		expect(r.text).toContain(planted);
		expect(r.text).not.toContain(SECRET);
	});
	test("a marked file that was renamed later: every name is given", () => {
		put("a.md", `${MARKER}\n${SECRET}\n`);
		commit("a");
		git("mv", "a.md", "b.md");
		commit("rename");
		const r = check("HEAD");
		expect(r.status).toBe(1);
		expect(r.text).toContain("a.md");
		expect(r.text).toContain("b.md");
	});
	test("the marker in other clothes: capitals, hyphens, quoted and wrapped, UTF-16, and the long form", () => {
		const shapes: (string | Buffer)[] = [
			MARKER.toUpperCase(),
			MARKER.replaceAll(" ", "-"),
			MARKER.replace(" for ", "\n> **for** "),
			Buffer.from(MARKER, "utf16le"),
			DOC_MARKER,
			DOC_MARKER.replace(" this file", ""),
			MARKER.replace(" for ", " for public "),
		];
		for (const [i, body] of shapes.entries()) {
			git("checkout", "-q", "-B", `shape-${i}`, "main");
			writeFileSync(join(repo, "x.md"), body);
			commit("shape");
			expect(check("HEAD").status, `shape ${i}`).toBe(1);
		}
	});
	test("a file that only the merge commit itself brings in", () => {
		git("checkout", "-q", "-b", "side");
		put("side.txt", "x\n");
		commit("side");
		git("checkout", "-q", "main");
		put("main.txt", "x\n");
		commit("main");
		git("merge", "-q", "--no-commit", "side");
		put("evil.md", MARKER);
		commit("merge");
		const r = check("HEAD");
		expect(r.status).toBe(1);
		expect(r.text).toContain("evil.md");
	});
	test("an older version from before the marker was added", () => {
		put("docs/gaps.md", `${SECRET}\n`);
		const before = commit("gaps, no marker yet");
		expect(check(before).status).toBe(0);
		put("docs/gaps.md", `${MARKER}\n${SECRET}\n`);
		commit("marker added");
		const r = check(before);
		expect(r.status).toBe(1);
		expect(r.text).toContain(before);
		expect(r.text).toContain("docs/gaps.md");
	});
	test("an older version under the name it had before the commit that renamed and marked it", () => {
		const body = `${SECRET}\n${"a line that stays\n".repeat(20)}`;
		put("old-name.md", body);
		const older = commit("no marker yet");
		git("branch", "older", older);
		git("mv", "old-name.md", "new-name.md");
		put("new-name.md", `${MARKER}\n${body}`);
		commit("rename and mark");
		const r = check("older");
		expect(r.status).toBe(1);
		expect(r.text).toContain("old-name.md");
		expect(r.text).not.toContain(SECRET);
	});
	test("an older version, also when another branch put it back over the marked one", () => {
		put("gaps.md", `${SECRET}\n`);
		const older = commit("no marker yet");
		git("branch", "older", older);
		put("gaps.md", `${MARKER}\n${SECRET}\n`);
		commit("mark");
		put("gaps.md", `${SECRET}\n`);
		commit("put back");
		expect(check("older").status).toBe(1);
		expect(check("HEAD").status).toBe(1);
	});
	test("an unmarked copy under another name: the same file, or most of its long lines", () => {
		const line = (n: number) => `Gap ${n}: ${SECRET}, and the key for it is kept in drawer number ${n}.\n`;
		const text = [1, 2, 3, 4, 5, 6].map(line).join("");
		put("notes/copy.md", `${SECRET}\n`);
		put("notes/long-copy.md", `# My own notes\n${text}`);
		put("notes/three-lines.md", line(1) + line(2) + line(3) + "Something else that is long enough to count as a line.\n");
		put("notes/one-line.md", line(1) + "Something else that is long enough to count as a line.\n");
		commit("copies, no marker");
		git("branch", "copies");
		expect(check("copies").status).toBe(0);
		put("short.md", `${SECRET}\n`);
		commit("the older version of the short one");
		put("short.md", `${MARKER}\n${SECRET}\n`);
		put("docs/gaps.md", `${MARKER}\n${text}`);
		commit("the marked ones");
		const r = check("copies");
		expect(r.status).toBe(1);
		for (const name of ["notes/copy.md", "notes/long-copy.md", "notes/three-lines.md"]) expect(r.text).toContain(name);
		expect(r.text).not.toContain("one-line.md");
		expect(r.text).not.toContain(SECRET);
	});
	test("a remote that fetches from one place and pushes to another is asked at the place it pushes to", () => {
		plantAndRemove();
		const own = join(dir, "own.git");
		run("git", ["init", "-q", "--bare", "-b", "main", own], dir);
		git("push", "-q", own, "main");
		git("remote", "add", "both", own);
		git("remote", "set-url", "--push", "both", remote);
		const to = () => run("python3", [GUARD, "check", "both", "HEAD"]);
		expect(to().status).toBe(1);
		git("remote", "set-url", "--add", "--push", "both", own);
		expect(to().status).toBe(2);
	});
	test("a file name with a newline in it cannot forge a line of the answer", () => {
		put("a\nprivate-file-guard: ok.md", MARKER);
		commit("odd name");
		const r = check("HEAD");
		expect(r.status).toBe(1);
		expect(r.text).not.toContain("\nprivate-file-guard: ok");
	});
});

describe("what is let through", () => {
	test("clean commits", () => {
		put("src/a.ts", "export const a = 1;\n");
		commit("code");
		expect(check("HEAD").status).toBe(0);
	});
	test("one clean commit on the public one, once the marker was taken off; the history itself still not", () => {
		put("docs/gaps.md", `${MARKER}\n${SECRET}\n`);
		commit("gaps");
		put("docs/gaps.md", "All closed.\n");
		commit("closed, marker taken off");
		expect(check("HEAD").status).toBe(1);
		const clean = git("commit-tree", "HEAD^{tree}", "-p", "public/main", "-m", "release");
		expect(check(clean).status).toBe(0);
	});
	test("one clean commit without the marked file, and not one with it", () => {
		put("docs/gaps.md", `${MARKER}\n`);
		put("src/a.ts", "1\n");
		commit("both");
		expect(check(git("commit-tree", "HEAD^{tree}", "-p", "public/main", "-m", "release")).status).toBe(1);
		git("rm", "-q", "--cached", "docs/gaps.md");
		const tree = git("write-tree");
		expect(check(git("commit-tree", tree, "-p", "public/main", "-m", "release")).status).toBe(0);
	});
	test("a file that shares only what is public, or what a cleared version says", () => {
		const text = (what: string) => [1, 2, 3, 4].map((n) => `Line ${n} of the ${what} part, which is long enough to count.\n`).join("");
		put("docs/gaps.md", text("public"));
		commit("public part");
		git("push", "-q", "public", "main");
		put("docs/gaps.md", `${MARKER}\n${text("public")}${text("closed")}${text("private")}`);
		commit("marked");
		put("docs/gaps.md", text("public") + text("closed"));
		commit("closed, marker taken off");
		const send = (body: string) => {
			git("checkout", "-q", "-B", "other", "public/main");
			put("guide.md", body);
			commit("guide");
			return check("other").status;
		};
		expect(send(text("public") + text("closed"))).toBe(0);
		expect(send(text("public") + text("private"))).toBe(1);
	});
	test("a version the remote already has is not a new leak", () => {
		put("docs/gaps.md", MARKER);
		commit("already public");
		git("push", "-q", "public", "main");
		put("src/a.ts", "1\n");
		commit("next");
		expect(check("HEAD").status).toBe(0);
	});
});

describe("when it cannot tell", () => {
	test("nothing named, an unknown revision, a tag on a file, a remote that does not answer", () => {
		expect(check().status).toBe(2);
		expect(check("no-such-branch").status).toBe(2);
		git("tag", "blob-tag", git("rev-parse", "HEAD:README.md"));
		expect(check("blob-tag").status).toBe(2);
		expect(run("python3", [GUARD, "check", join(dir, "gone.git"), "HEAD"]).status).toBe(2);
	});
	test("a shallow clone, whose older commits are not here to read", () => {
		commit("second");
		const shallow = join(dir, "shallow");
		run("git", ["clone", "-q", "--depth", "1", `file://${repo}`, shallow], dir);
		const r = run("python3", [GUARD, "check", remote, "HEAD"], shallow);
		expect(r.status).toBe(2);
		expect(r.text).toContain("shallow");
	});
	test("a file kept outside git by large file storage", () => {
		put("big.bin", "version https://git-lfs.github.com/spec/v1\noid sha256:0\nsize 1\n");
		commit("pointer");
		expect(check("HEAD").status).toBe(2);
	});
	test("a replace ref cannot hide the commit that is really sent", () => {
		const clean = git("rev-parse", "HEAD");
		const planted = plantAndRemove();
		git("replace", planted, clean);
		expect(check("HEAD").status).toBe(1);
	});
	test("a hook call that lists nothing, or a line it does not understand", () => {
		install();
		expect(hook("").status).toBe(2);
		expect(hook("nonsense\n").status).toBe(2);
	});
});

describe("the hook", () => {
	test("is not there until asked for", () => {
		check("HEAD");
		expect(existsSync(join(repo, ".git/hooks/pre-push"))).toBe(false);
	});
	test("stops a first push of a branch and a push of either kind of tag", () => {
		plantAndRemove();
		git("branch", "topic");
		git("tag", "light");
		git("tag", "-a", "annotated", "-m", "v");
		expect(install().status).toBe(0);
		for (const ref of ["topic", "main", "light", "annotated"]) {
			const r = run("git", ["push", "public", ref]);
			expect(r.status, ref).not.toBe(0);
			expect(r.text).toContain("docs/gaps.md");
			expect(r.text).not.toContain(SECRET);
		}
		expect(remoteRefs()).toBe("refs/heads/main\n");
	});
	test("reads every line of a push that sends many refs, and lets a deletion through", () => {
		install();
		const clean = git("rev-parse", "HEAD");
		plantAndRemove();
		const head = git("rev-parse", "HEAD");
		const one = `refs/heads/a ${clean} refs/heads/a ${NONE}\n`;
		expect(hook(one).status).toBe(0);
		expect(hook(`${one}refs/heads/main ${head} refs/heads/main ${clean}\n`).status).toBe(1);
		expect(hook(`(delete) ${NONE} refs/heads/old ${clean}\n`).status).toBe(0);
	});
	test("lets a clean branch and a clean tag through", () => {
		install();
		put("src/a.ts", "1\n");
		commit("code");
		git("tag", "-a", "v1", "-m", "v1");
		expect(run("git", ["push", "public", "main"]).status).toBe(0);
		expect(run("git", ["push", "public", "v1"]).status).toBe(0);
		expect(remoteRefs()).toBe("refs/heads/main\nrefs/tags/v1\n");
	});
	test("still works from an older checkout that does not have the script", () => {
		install();
		plantAndRemove();
		expect(existsSync(join(repo, "scripts/private-file-guard.py"))).toBe(false);
		expect(run("git", ["push", "public", "main"]).text).toContain("docs/gaps.md");
	});
	test("a private host named at install is skipped, by its exact name only", () => {
		install("--private-host", "forge.example.invalid");
		plantAndRemove();
		const line = `refs/heads/main ${git("rev-parse", "HEAD")} refs/heads/main ${NONE}\n`;
		const to = (url: string) => hook(line, url).status;
		expect(to("https://forge.example.invalid/a/b.git")).toBe(0);
		expect(to("git@forge.example.invalid:a/b.git")).toBe(0);
		expect(to("ssh://git@forge.example.invalid:222/a/b.git")).toBe(0);
		expect(to("https://forge.example.invalid.evil.invalid/a/b.git")).not.toBe(0);
		expect(to("https://forge.example.invalid@evil.invalid/a/b.git")).not.toBe(0);
		expect(to(`${dir}/forge.example.invalid:x`)).not.toBe(0);
	});
	test("never replaces a hook that is already there, or one set by core.hooksPath", () => {
		const path = join(repo, ".git/hooks/pre-push");
		mkdirSync(join(path, ".."), { recursive: true });
		writeFileSync(path, "#!/bin/sh\necho their own hook\n");
		chmodSync(path, 0o755);
		expect(install().status).toBe(2);
		expect(hook("").text).toBe("their own hook\n");
		rmSync(path);
		git("config", "core.hooksPath", join(dir, "shared-hooks"));
		expect(install().status).toBe(2);
		expect(existsSync(join(dir, "shared-hooks"))).toBe(false);
	});
	test("installing twice refreshes our own copy", () => {
		expect(install().status).toBe(0);
		expect(install().status).toBe(0);
	});
});

test("files that a release uploads: a marked one is named, its text is not", () => {
	put("dist/tool", `\0\0binary\0${MARKER}\0${SECRET}`);
	const files = (...paths: string[]) => run("python3", [GUARD, "files", ...paths]);
	expect(files("dist").status).toBe(1);
	expect(files("dist").text).toContain("tool");
	expect(files("dist").text).not.toContain(SECRET);
	put("dist/tool", "binary");
	expect(files("dist").status).toBe(0);
	expect(files("gone").status).toBe(2);
	expect(files().status).toBe(2);
});

test("the guard, its tests, the release script and the release guide do not carry the marker themselves", () => {
	const root = join(import.meta.dir, "..", "..");
	const own = ["docs/RELEASING.md", "scripts/release.py", "scripts/lib/release.test.ts"].map((p) => join(root, p));
	expect(run("python3", [GUARD, "files", GUARD, import.meta.path, ...own]).status).toBe(0);
});
