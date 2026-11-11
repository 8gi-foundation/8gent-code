/**
 * A control's verdict must name the commit it judged.
 *
 * The properties pinned here are the ones the rest of the factory leans on:
 *
 *   1. evidence exists, has a shape, and carries the commit
 *   2. a verdict that describes older code is a FAILURE, not an old pass
 *   3. a missing measurement is never reported as healthy
 *   4. the legacy empty sentinel is gone once real evidence is written
 *
 * (2) is the whole point. Everything else supports it.
 */
import { afterEach, describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import {
	EXIT_EMPTY,
	EXIT_FAILED,
	EXIT_MALFORMED,
	EXIT_NO_DATA_DIR,
	EXIT_OK,
	buildEvidence,
	controlIdsToCheck,
	dataDir,
	evidenceDir,
	evidencePath,
	isAncestor,
	judgeEvidence,
	legacySentinelPath,
	readEvidence,
	readJobs,
	record,
	treeState,
} from "./control-evidence.mjs";

const SCRIPT = fileURLToPath(new URL("./control-evidence.mjs", import.meta.url));
const dirs = [];

function freshDir() {
	const dir = mkdtempSync(join(tmpdir(), "control-evidence-"));
	dirs.push(dir);
	return dir;
}

afterEach(() => {
	while (dirs.length > 0) rmSync(dirs.pop(), { recursive: true, force: true });
});

/** A git repository with one commit, so the tree state is real. */
function gitRepo() {
	const dir = freshDir();
	const git = (...args) =>
		spawnSync("git", args, { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
	git("init", "-q");
	git("config", "user.email", "test@example.invalid");
	git("config", "user.name", "Test");
	writeFileSync(join(dir, "a.txt"), "one\n");
	git("add", "a.txt");
	git("commit", "-q", "-m", "one");
	return dir;
}

/** Run the script in `cwd`, with the data dir pointed at `dataDir`. */
function run(dataDir, cwd, ...args) {
	return spawnSync(process.execPath, [SCRIPT, ...args], {
		encoding: "utf8",
		cwd,
		env: { ...process.env, EIGHT_DATA_DIR: dataDir },
	});
}

describe("control-evidence: paths", () => {
	it("keeps the evidence in its own directory, away from the daemon's secrets", () => {
		// The data dir holds daemon.token, auth-proxy.json and the runner
		// secrets. The controls run as the daemon's user, so the evidence must
		// live somewhere the sandbox can bind WITHOUT the rest of it.
		expect(evidencePath("/data", "control-x")).toBe("/data/controls/control-x.evidence.json");
		expect(legacySentinelPath("/data", "control-x")).toBe("/data/controls/control-x.ok");
		expect(evidenceDir("/data")).toBe("/data/controls");
	});

	it("honours EIGHT_DATA_DIR over the home directory", () => {
		expect(dataDir({ EIGHT_DATA_DIR: "/somewhere" })).toBe("/somewhere");
	});
});

describe("control-evidence: tree state", () => {
	it("reads the commit and the ref the tree is on", () => {
		const dir = gitRepo();
		const state = treeState(dir);
		expect(state).not.toBeNull();
		expect(state.sha).toMatch(/^[0-9a-f]{40}$/);
		expect(state.detached).toBe(false);
		expect(state.ref).toContain("refs/heads/");
	});

	it("says a detached HEAD is detached", () => {
		const dir = gitRepo();
		spawnSync("git", ["checkout", "-q", "--detach", "HEAD"], { cwd: dir });
		const state = treeState(dir);
		expect(state.detached).toBe(true);
		expect(state.ref).toBeNull();
	});

	it("returns null outside a repository, so nothing is measured", () => {
		const dir = freshDir();
		expect(treeState(dir)).toBeNull();
	});
});

describe("control-evidence: judging a verdict", () => {
	const tree = { sha: "a".repeat(40), ref: "refs/heads/main", detached: false };

	it("passes when the verdict names the commit in the tree", () => {
		const evidence = { verdict: "pass", sha: tree.sha };
		const judged = judgeEvidence(evidence, tree);
		expect(judged.ok).toBe(true);
		expect(judged.verdict).toBe("pass");
		expect(judged.reason).toContain("this tree's HEAD");
	});

	it("accepts an older verdict that is still in this tree's history", () => {
		const evidence = { verdict: "pass", sha: "b".repeat(40) };
		const judged = judgeEvidence(evidence, tree, { ancestor: () => true });
		expect(judged.ok).toBe(true);
		expect(judged.reason).toContain("in this tree's history");
	});

	it("fails a verdict from another line of history", () => {
		const evidence = { verdict: "pass", sha: "b".repeat(40) };
		const judged = judgeEvidence(evidence, tree, { ancestor: () => false });
		expect(judged.ok).toBe(false);
		expect(judged.reason).toContain("divergent");
		expect(judged.reason).toContain("b".repeat(12));
	});

	it("fails an older verdict when the question is whether NOW is judged", () => {
		const evidence = { verdict: "pass", sha: "b".repeat(40) };
		const judged = judgeEvidence(evidence, tree, { exact: true, ancestor: () => true });
		expect(judged.ok).toBe(false);
		expect(judged.reason).toContain("stale");
		expect(judged.reason).toContain(tree.sha.slice(0, 12));
	});

	it("reports a failed control without judging it twice", () => {
		// A control that failed still left an attributable fact. Judging the
		// verdict here would make one red control red twice.
		const judged = judgeEvidence({ verdict: "fail", sha: tree.sha }, tree);
		expect(judged.ok).toBe(true);
		expect(judged.verdict).toBe("fail");
	});

	it("treats a missing measurement as a failure, not a pass", () => {
		const judged = judgeEvidence(null, tree);
		expect(judged.ok).toBe(false);
		expect(judged.reason).toBe("no evidence");
	});
});

describe("control-evidence: ancestry", () => {
	it("says a commit is in its own history", () => {
		const dir = gitRepo();
		const state = treeState(dir);
		expect(isAncestor(state.sha, state.sha, dir)).toBe(true);
	});

	it("says a parent commit is in its child's history", () => {
		const dir = gitRepo();
		const first = treeState(dir).sha;
		writeFileSync(join(dir, "b.txt"), "two\n");
		spawnSync("git", ["add", "b.txt"], { cwd: dir });
		spawnSync("git", ["commit", "-q", "-m", "two"], { cwd: dir });
		const second = treeState(dir).sha;
		expect(isAncestor(first, second, dir)).toBe(true);
		expect(isAncestor(second, first, dir)).toBe(false);
	});

	it("says a commit from another line is not", () => {
		const dir = gitRepo();
		const original = treeState(dir);
		spawnSync("git", ["checkout", "-q", "-b", "other"], { cwd: dir });
		writeFileSync(join(dir, "c.txt"), "three\n");
		spawnSync("git", ["add", "c.txt"], { cwd: dir });
		spawnSync("git", ["commit", "-q", "-m", "three"], { cwd: dir });
		const other = treeState(dir).sha;
		spawnSync("git", ["checkout", "-q", original.ref], { cwd: dir });
		expect(isAncestor(other, original.sha, dir)).toBe(false);
	});
});

describe("control-evidence: reading evidence", () => {
	it("refuses JSON that is not an evidence record", () => {
		const dir = freshDir();
		const file = join(dir, "e.json");
		writeFileSync(file, "[]");
		expect(() => readEvidence(file)).toThrow();
		writeFileSync(file, '{"hello":1}');
		expect(() => readEvidence(file)).toThrow();
		writeFileSync(file, "not json at all");
		expect(() => readEvidence(file)).toThrow();
	});

	it("accepts a record it wrote itself", () => {
		const dir = freshDir();
		const file = evidencePath(dir, "control-x");
		const tree = { sha: "c".repeat(40), ref: "refs/heads/main", detached: false };
		record(dir, "control-x", tree, "2026-01-01T00:00:00.000Z", "/tree");
		const evidence = readEvidence(file);
		expect(evidence.control).toBe("control-x");
		expect(evidence.verdict).toBe("pass");
		expect(evidence.sha).toBe(tree.sha);
		expect(evidence.at).toBe("2026-01-01T00:00:00.000Z");
	});
});

describe("control-evidence: what gets checked", () => {
	it("checks the jobs that carry a sentinel", () => {
		const jobs = [
			{ id: "control-a", sentinel: "/d/control-a.evidence.json" },
			{ id: "foreign" },
			{ id: "control-b", sentinel: "/d/control-b.evidence.json" },
		];
		expect(controlIdsToCheck([], jobs)).toEqual(["control-a", "control-b"]);
	});

	it("checks what it was told to check when given names", () => {
		const jobs = [{ id: "control-a", sentinel: "/d/control-a.evidence.json" }];
		expect(controlIdsToCheck(["named"], jobs)).toEqual(["named"]);
	});
});

describe("control-evidence: recording", () => {
	it("writes the commit, and clears the legacy empty sentinel", () => {
		const dir = freshDir();
		const tree = { sha: "d".repeat(40), ref: "refs/heads/main", detached: false };
		mkdirSync(evidenceDir(dir), { recursive: true });
		writeFileSync(legacySentinelPath(dir, "control-x"), "");
		record(dir, "control-x", tree, "2026-01-01T00:00:00.000Z", "/tree");
		expect(existsSync(legacySentinelPath(dir, "control-x"))).toBe(false);
		const evidence = JSON.parse(readFileSync(evidencePath(dir, "control-x"), "utf8"));
		expect(evidence.sha).toBe(tree.sha);
		expect(evidence.detached).toBe(false);
	});

	it("builds an evidence record that says what it judged", () => {
		const tree = { sha: "e".repeat(40), ref: null, detached: true };
		const evidence = buildEvidence({
			control: "control-x",
			tree,
			at: "2026-01-01T00:00:00.000Z",
			cwd: "/tree",
		});
		expect(evidence.verdict).toBe("pass");
		expect(evidence.exitCode).toBe(0);
		expect(evidence.sha).toBe(tree.sha);
		expect(evidence.detached).toBe(true);
		expect(evidence.ref).toBeNull();
	});

	it("records a control that failed, because that is also a fact", () => {
		const tree = { sha: "e".repeat(40), ref: null, detached: true };
		const evidence = buildEvidence({
			control: "control-x",
			tree,
			at: "2026-01-01T00:00:00.000Z",
			cwd: "/tree",
			exitCode: 2,
		});
		expect(evidence.verdict).toBe("fail");
		expect(evidence.exitCode).toBe(2);
	});

	it("writes the failed verdict to disk too", () => {
		const dir = freshDir();
		const tree = { sha: "f".repeat(40), ref: "refs/heads/main", detached: false };
		record(dir, "control-x", tree, "2026-01-01T00:00:00.000Z", "/tree", 2);
		const evidence = readEvidence(evidencePath(dir, "control-x"));
		expect(evidence.verdict).toBe("fail");
		expect(evidence.exitCode).toBe(2);
	});
});

describe("control-evidence: end to end", () => {
	it("records a verdict and then checks it clean", () => {
		const data = freshDir();
		const repo = gitRepo();
		const recorded = run(data, repo, "--record", "control-x");
		expect(recorded.status).toBe(EXIT_OK);
		expect(existsSync(evidencePath(data, "control-x"))).toBe(true);

		const checked = run(data, repo, "--check", "control-x");
		expect(checked.status).toBe(EXIT_OK);
		expect(checked.stdout).toContain("ok");
	});

	it("keeps the verdict attributable after the tree moves on", () => {
		const data = freshDir();
		const repo = gitRepo();
		expect(run(data, repo, "--record", "control-x").status).toBe(EXIT_OK);

		writeFileSync(join(repo, "b.txt"), "two\n");
		spawnSync("git", ["add", "b.txt"], { cwd: repo });
		spawnSync("git", ["commit", "-q", "-m", "two"], { cwd: repo });

		const checked = run(data, repo, "--check", "control-x");
		expect(checked.status).toBe(EXIT_OK);
		expect(checked.stdout).toContain("in this tree's history");
	});

	it("fails the exact check once the tree moves on from the verdict", () => {
		const data = freshDir();
		const repo = gitRepo();
		expect(run(data, repo, "--record", "control-x").status).toBe(EXIT_OK);

		writeFileSync(join(repo, "b.txt"), "two\n");
		spawnSync("git", ["add", "b.txt"], { cwd: repo });
		spawnSync("git", ["commit", "-q", "-m", "two"], { cwd: repo });

		const checked = run(data, repo, "--check", "--exact", "control-x");
		expect(checked.status).toBe(EXIT_FAILED);
		expect(checked.stdout).toContain("stale");
	});

	it("fails the check when the verdict is about another line of history", () => {
		const data = freshDir();
		const repo = gitRepo();
		expect(run(data, repo, "--record", "control-x").status).toBe(EXIT_OK);

		// A branch off HEAD keeps the old commit as an ancestor, which is NOT a
		// divergence. An orphan branch has no shared history at all.
		spawnSync("git", ["checkout", "-q", "--orphan", "other"], { cwd: repo });
		spawnSync("git", ["rm", "-q", "--cached", "-r", "."], { cwd: repo });
		writeFileSync(join(repo, "c.txt"), "three\n");
		spawnSync("git", ["add", "c.txt"], { cwd: repo });
		spawnSync("git", ["commit", "-q", "-m", "three"], { cwd: repo });

		const checked = run(data, repo, "--check", "control-x");
		expect(checked.status).toBe(EXIT_FAILED);
		expect(checked.stdout).toContain("divergent");
	});

	it("fails the check when there is no evidence at all", () => {
		const data = freshDir();
		const repo = gitRepo();
		const checked = run(data, repo, "--check", "control-x");
		expect(checked.status).toBe(EXIT_FAILED);
		expect(checked.stdout).toContain("no evidence");
	});

	it("leaves out the control it is told to leave out", () => {
		const data = freshDir();
		const repo = gitRepo();
		const checked = run(data, repo, "--check", "--except", "control-x", "control-y");
		expect(checked.stdout).not.toContain("control-x");
		expect(checked.stdout).toContain("control-y");
	});

	it("does not report success when there is nothing to check", () => {
		const data = freshDir();
		const repo = gitRepo();
		const checked = run(data, repo, "--check");
		expect(checked.status).toBe(EXIT_EMPTY);
	});

	it("cannot measure anything outside a repository", () => {
		const data = freshDir();
		const plain = freshDir();
		const result = run(data, plain, "--record", "control-x");
		expect(result.status).toBe(EXIT_NO_DATA_DIR);
	});

	it("reports unreadable evidence as malformed, not as a pass", () => {
		const data = freshDir();
		const repo = gitRepo();
		mkdirSync(evidenceDir(data), { recursive: true });
		writeFileSync(evidencePath(data, "control-x"), "{ not json");
		const checked = run(data, repo, "--check", "control-x");
		expect(checked.status).toBe(EXIT_MALFORMED);
	});
});

describe("control-evidence: the job list it reads", () => {
	it("reads the jobs the daemon would run", () => {
		const dir = freshDir();
		const file = join(dir, "cron.json");
		writeFileSync(file, JSON.stringify([{ id: "control-x", sentinel: "/d/x" }]));
		expect(readJobs(file)).toHaveLength(1);
		writeFileSync(file, JSON.stringify({ not: "an array" }));
		expect(() => readJobs(file)).toThrow();
	});
});
