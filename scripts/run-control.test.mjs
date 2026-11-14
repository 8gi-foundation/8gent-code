/**
 * The control sandbox must actually withhold what it claims to withhold.
 *
 * This is the test that matters for the whole arrangement. Everything else
 * about the sandbox - that the controls still run, that the evidence is
 * written - is plumbing. The property is the boundary: a control must not be
 * able to read the daemon's token, the provider credentials, or the Forgejo
 * runners' registration secrets.
 *
 * The test asks the sandbox directly, from inside it, and checks the answer.
 * A check that only reads the wrapper's source would be a check of a comment.
 *
 * If bubblewrap is not on this machine the test says so and stops. It is
 * taken out of the CI image, so a machine without it has not been restored
 * properly - and the wrapper refuses to run the controls in that state.
 */
import { afterEach, describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const WRAPPER = fileURLToPath(new URL("./run-control.sh", import.meta.url));
const REPO = join(fileURLToPath(new URL(".", import.meta.url)), "..");
/**
 * `os.homedir()` is the real home even when the test runner has replaced
 * `HOME` with a temp one - which it does, so that no test can touch the real
 * data dir. So the sandbox binary is found in the real home, while the DATA
 * DIR the test points the wrapper at is a temp one of its own.
 */
const BWRAP = join(homedir(), ".8gent", "bin", "bwrap");

const haveSandbox = existsSync(BWRAP);
const dataDirs = [];

afterEach(() => {
	while (dataDirs.length > 0) rmSync(dataDirs.pop(), { recursive: true, force: true });
});

/** A data dir of the test's own, so nothing it writes reaches the real one. */
function freshDataDir() {
	const dir = mkdtempSync(join(tmpdir(), "control-sandbox-"));
	dataDirs.push(dir);
	return dir;
}

/** Run the wrapper with the real sandbox and a data dir of the test's own. */
function runWrapper(dataDir, ...args) {
	return spawnSync("bash", [WRAPPER, ...args], {
		encoding: "utf8",
		env: {
			...process.env,
			EIGHT_BWRAP: BWRAP,
			EIGHT_CONTROL_TREE: REPO,
			EIGHT_DATA_DIR: dataDir,
		},
	});
}

describe("run-control", () => {
	it("refuses a usage error rather than running something", () => {
		const result = spawnSync("bash", [WRAPPER], { encoding: "utf8" });
		expect(result.status).toBe(2);
		expect(result.stderr).toContain("usage");
	});

	it("refuses to run unsandboxed when bubblewrap is missing", () => {
		const result = spawnSync("bash", [WRAPPER, "control-x", "echo hi"], {
			encoding: "utf8",
			env: { ...process.env, EIGHT_BWRAP: "/nonexistent/bwrap" },
		});
		expect(result.status).toBe(4);
		expect(result.stderr).toContain("cannot be sandboxed");
	});
});

describe.skipIf(!haveSandbox)("run-control: the sandbox withholds the secrets", () => {
	it("cannot read the daemon's token, its provider credentials or a runner secret", () => {
		const probe = [
			"for f in /home/artale/.8gent/daemon.token /home/artale/.8gent/auth-proxy.json",
			"/home/artale/.8gent/daemon.json /home/artale/runner-ship/.runner",
			"/home/artale/forgejo/runner/.runner; do",
			"if [ -r \"$f\" ]; then echo \"READABLE $f\"; else echo \"hidden $f\"; fi;",
			"done",
		].join(" ");
		const result = runWrapper(freshDataDir(), "control-boundary-probe", probe);
		expect(result.status).toBe(0);
		expect(result.stdout).not.toContain("READABLE");
		expect(result.stdout).toContain("hidden /home/artale/.8gent/daemon.token");
		expect(result.stdout).toContain("hidden /home/artale/runner-ship/.runner");
		expect(result.stdout).toContain("hidden /home/artale/forgejo/runner/.runner");
	});

	it("still gives the control its tree and its toolchain", () => {
		const result = runWrapper(
			freshDataDir(),
			"control-boundary-probe",
			"test -r /src/package.json && echo tree-ok; command -v node >/dev/null && echo node-ok; command -v bun >/dev/null && echo bun-ok",
		);
		expect(result.status).toBe(0);
		expect(result.stdout).toContain("tree-ok");
		expect(result.stdout).toContain("node-ok");
		expect(result.stdout).toContain("bun-ok");
		// This one spawns a real bubblewrap sandbox, and bun's default
		// per-test timeout is 5 seconds. On a loaded machine - the gates
		// running, a factory running, a merge retry running - the spawn
		// alone can take longer than that, and the test fails on the clock
		// rather than on the property. A test that fails under load is a
		// test nobody can trust, so the timeout is raised to match what the
		// test actually does.
	}, 30000);

	it("runs a real control and records the verdict against the commit", () => {
		const id = "control-sandbox-probe";
		const data = freshDataDir();
		const result = runWrapper(data, id, "bun run preflight:parse");
		expect(result.status).toBe(0);
		const file = join(data, "controls", `${id}.evidence.json`);
		expect(existsSync(file)).toBe(true);
		const evidence = JSON.parse(readFileSync(file, "utf8"));
		expect(evidence.control).toBe(id);
		expect(evidence.verdict).toBe("pass");
		expect(evidence.sha).toMatch(/^[0-9a-f]{40}$/);
	});

	it("records a failed control too, because that is also a fact", () => {
		const id = "control-sandbox-failure";
		const data = freshDataDir();
		const result = runWrapper(data, id, "exit 3");
		expect(result.status).toBe(3);
		const evidence = JSON.parse(
			readFileSync(join(data, "controls", `${id}.evidence.json`), "utf8"),
		);
		expect(evidence.verdict).toBe("fail");
		expect(evidence.exitCode).toBe(3);
	});
});
