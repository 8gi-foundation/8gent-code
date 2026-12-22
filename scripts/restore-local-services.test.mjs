/**
 * The runner-boundary audit must be able to fail.
 *
 * `scripts/restore-local-services.sh --check` is the only thing that compares
 * a runner's configuration on the machine with the one the repository
 * declares. Before this suite it printed "DIFFERS from the repo" and "WORLD
 * READABLE" and then exited 0 whatever it had found - so to anything that
 * reads an exit code, a machine that had drifted was indistinguishable from
 * a machine that had not.
 *
 * The audit is a shell script with hardcoded paths, so the suite copies it,
 * points the copy at a temporary runner directory, and runs the copy. The
 * repository's real configs and the real runners are never touched.
 */
import { afterEach, describe, expect, it } from "bun:test";
import {
	chmodSync,
	copyFileSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

const REPO = join(import.meta.dir, "..");
const SCRIPT = join(REPO, "scripts", "restore-local-services.sh");
const CONFIG_DIR = join(REPO, "ci", "runner", "configs");

const dirs = [];

afterEach(() => {
	while (dirs.length > 0) rmSync(dirs.pop(), { recursive: true, force: true });
});

/**
 * A copy of the audit, pointed at a temporary runner directory.
 *
 * The runner directory is replaced wholesale and the docker-socket probe is
 * stubbed: the socket's presence is a property of the host the runners live
 * on, and the machine running this suite is not that host.
 *
 * The runner's PROCESSES are stubbed too, and that is what this suite was
 * missing. The audit counts the forgejo-runner processes on the machine and
 * compares the count with the number of runner directories, so on a machine
 * whose runners happen to be stopped the "clean" case failed - it asserted
 * the machine's state instead of the audit's. The copy counts the fixture's
 * own runners, and says the daemon is up. The repo's path is the machine's
 * path, so it is pointed at this checkout for the same reason.
 *
 * `runnerCount` says how many of the fixture's runners are running, and
 * `sessions` says whether each of them has its tmux session.
 */
function auditCopy({ runnerCount = null, sessions = true } = {}) {
	const root = mkdtempSync(join(tmpdir(), "runner-audit-"));
	dirs.push(root);
	const runnerDir = join(root, "runner-ship");
	mkdirSync(runnerDir, { recursive: true });

	let text = readFileSync(SCRIPT, "utf8");
	text = text.replace(/RUNNER_DIRS=\(\n(?:[^\n]*\n)*?\)/, `RUNNER_DIRS=(\n\t${runnerDir}\n)`);
	text = text.replace(/have_docker_socket\(\) \{[^}]*\}/, "have_docker_socket() { return 0; }");
	text = text.replaceAll("/home/artale/wide", REPO);
	text = text.replace(
		"runner_count=$(pgrep -x forgejo-runner | wc -l)",
		runnerCount === null ? "runner_count=${#RUNNER_DIRS[@]}" : `runner_count=${runnerCount}`,
	);
	text = text.replace(
		"daemon_count=$(pgrep -f 'packages/daemon/scripts/start-local' | wc -l)",
		"daemon_count=1",
	);
	if (sessions) {
		text = text.replace(
			/tmux has-session -t "\$name" 2>\/dev\/null \|\| missing="\$missing \$name"/,
			"true",
		);
	}
	const script = join(root, "restore.sh");
	writeFileSync(script, text, { mode: 0o755 });
	return { script, runnerDir };
}

/**
 * A copy of the audit that claims more runners than the machine has.
 *
 * The audit compares the number of running runners with the number of runner
 * directories. Five directories and four runners is a runner that is not
 * running, which every other check in the audit misses: they all read files.
 */
function auditCopyWithDirs(count, options = {}) {
	const { script } = auditCopy(options);
	const names = Array.from({ length: count }, (_, i) => `\t/nowhere/runner-${i}`).join("\n");
	const text = readFileSync(script, "utf8").replace(
		/RUNNER_DIRS=\(\n(?:\t[^\n]*\n)*?\)/,
		`RUNNER_DIRS=(\n${names}\n)`,
	);
	writeFileSync(script, text, { mode: 0o755 });
	return { script };
}

/** Run the copy with --check and hand back its exit code and output. */
function runAudit(script, env = {}) {
	const result = Bun.spawnSync(["bash", script, "--check"], {
		stdout: "pipe",
		stderr: "pipe",
		env: { ...process.env, ...env },
	});
	return {
		code: result.exitCode,
		out: `${result.stdout.toString()}${result.stderr.toString()}`,
	};
}

/** Put the repository's config on the machine, and a secret with mode 600. */
function installClean(runnerDir) {
	copyFileSync(join(CONFIG_DIR, "runner-ship.yml"), join(runnerDir, "config.yml"));
	writeFileSync(join(runnerDir, ".runner"), "secret", { mode: 0o600 });
	chmodSync(join(runnerDir, ".runner"), 0o600);
}

describe("the runner-boundary audit", () => {
	it("passes when the machine matches the repo", () => {
		const { script, runnerDir } = auditCopy();
		installClean(runnerDir);
		const { code, out } = runAudit(script);
		expect(out).toContain("matches the repo");
		expect(code).toBe(0);
	});

	it("fails when the machine's config differs from the repo's", () => {
		const { script, runnerDir } = auditCopy();
		installClean(runnerDir);
		writeFileSync(join(runnerDir, "config.yml"), "runner:\n  labels:\n    - ubuntu-latest:host\n");
		const { code, out } = runAudit(script);
		expect(out).toContain("DIFFERS from the repo");
		expect(code).not.toBe(0);
	});

	it("fails when the registration secret is readable by anyone else", () => {
		const { script, runnerDir } = auditCopy();
		installClean(runnerDir);
		chmodSync(join(runnerDir, ".runner"), 0o644);
		const { code, out } = runAudit(script);
		expect(out).toContain("WORLD READABLE");
		expect(code).not.toBe(0);
	});

	it("fails when the machine has no config at all", () => {
		const { script, runnerDir } = auditCopy();
		installClean(runnerDir);
		rmSync(join(runnerDir, "config.yml"));
		const { code, out } = runAudit(script);
		expect(out).toContain("NO CONFIG ON THE MACHINE");
		expect(code).not.toBe(0);
	});

	it("fails when a runner is configured but not running", () => {
		// Every other check in the audit reads a file, so a dead runner
		// passed all of them: the audit said the machine matched the repo
		// while the repo's own runner was gone.
		const { script } = auditCopyWithDirs(9, { runnerCount: 0 });
		const { code, out } = runAudit(script);
		expect(out).toContain("NOT ALL RUNNERS ARE RUNNING");
		expect(code).not.toBe(0);
	});

	it("names the runner that is not running, not just the count", () => {
		// A count is not a roster: "3 of 4" says nothing about whether the
		// estate's own runner is among the three. The directories exist and
		// match the repo, so the only thing missing is the session.
		const { script, runnerDir } = auditCopy({ sessions: false });
		installClean(runnerDir);
		const text = readFileSync(script, "utf8");
		const second = join(dirname(runnerDir), "runner-absent");
		mkdirSync(second, { recursive: true });
		installClean(second);
		const named = `RUNNER_DIRS=(\n\t${runnerDir}\n\t${second}\n)`;
		writeFileSync(script, text.replace(/RUNNER_DIRS=\(\n(?:\t[^\n]*\n)*?\)/, named), {
			mode: 0o755,
		});
		const { code, out } = runAudit(script);
		expect(out).toContain("RUNNERS NOT RUNNING");
		expect(out).toContain("runner-absent");
		expect(code).not.toBe(0);
	});

	it("fails when the runner is not there at all", () => {
		const { script, runnerDir } = auditCopy();
		installClean(runnerDir);
		rmSync(runnerDir, { recursive: true, force: true });
		const { code, out } = runAudit(script);
		expect(out).toContain("NOT PRESENT");
		expect(code).not.toBe(0);
	});

	it("does not touch the real runners", () => {
		// The suite rewrites the arrays in a copy; if the rewrite ever stops
		// matching, the audit would install configs on the live runners.
		const { script } = auditCopy();
		const text = readFileSync(script, "utf8");
		expect(text).not.toContain("/home/artale/runner-ship");
		expect(text).not.toContain("/home/artale/forgejo/runner");
		expect(existsSync(join(CONFIG_DIR, "runner-ship.yml"))).toBe(true);
	});

	it("fails when a credential at rest is readable by others", () => {
		// OpenCode's breach was stored provider keys, read by someone who
		// should not have had them. The daemon writes its token at 600 by
		// construction, and this says so when something else changes it: the
		// check is the property, not the write that produced it.
		const { script } = auditCopy();
		const dataDir = mkdtempSync(join(tmpdir(), "audit-data-"));
		try {
			mkdirSync(join(dataDir, "controls"), { recursive: true });
			writeFileSync(join(dataDir, "daemon.token"), "a secret", { mode: 0o644 });
			const { code, out } = runAudit(script, { EIGHT_DATA_DIR: dataDir });
			expect(out).toContain("daemon.token");
			expect(out).toContain("READABLE BY OTHERS");
			expect(code).not.toBe(0);
		} finally {
			rmSync(dataDir, { recursive: true, force: true });
		}
	});
});
