/**
 * Policy integrity must be part of the decision, not a diagnostic beside it.
 *
 * The finding it exists for (#16): the policy file's checksum was computed,
 * compared, and the mismatch was stored in `_integrityWarning` - and the
 * warning had exactly one reader in the whole repository, `verifyPolicies()`,
 * whose only real caller was a diagnostic command that prints a line and
 * bumps a counter. `evaluatePolicy()` - the function the host-CLI delegation
 * calls to decide whether to shell out - never read it.
 *
 * So a tampered policy file did not stop a delegation. It produced a red line
 * in a command the user has to know to run, and the decision was applied
 * against the modified rules.
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "bun:test";

const POLICIES = `version: 1
policies:
  - name: "test-block"
    action: run_command
    condition: "command contains test-blocked-marker"
    decision: block
    message: "Blocked by the test policy."
`;

const dirs: string[] = [];
const ORIGINAL_DATA_DIR = process.env.EIGHT_DATA_DIR;

afterEach(() => {
	// The engine reads the data directory when its module loads, so a test
	// that moves it must put it back: the other suites in this process share
	// the process, and a leaked directory leaves them without their policies.
	if (ORIGINAL_DATA_DIR === undefined) delete process.env.EIGHT_DATA_DIR;
	else process.env.EIGHT_DATA_DIR = ORIGINAL_DATA_DIR;
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/**
 * A fresh engine, over a data directory of the test's own.
 *
 * The engine's state - the loaded policies, the integrity warning - is module
 * level, so each case needs its own module instance. The query on the
 * specifier is what makes it a different one.
 */
async function engineOver(dataDir: string, tag: string) {
	process.env.EIGHT_DATA_DIR = dataDir;
	return await import(`./policy-engine.js?case=${tag}-${Math.random()}`);
}

function dataDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "policy-integrity-"));
	dirs.push(dir);
	return dir;
}

describe("policy integrity on the decision path", () => {
	it("applies the policy when the file has not been changed", async () => {
		const dir = dataDir();
		writeFileSync(join(dir, "policies.yaml"), POLICIES);
		// No stored checksum: the first load stores the hash and trusts it.
		const engine = await engineOver(dir, "clean");
		const decision = engine.evaluatePolicy("run_command", { command: "echo test-blocked-marker" });
		expect(decision.allowed).toBe(false);
		expect(decision.reason).toContain("Blocked by the test policy.");
	});

	it("refuses to apply the rules when the file has been changed", async () => {
		const dir = dataDir();
		writeFileSync(join(dir, "policies.yaml"), POLICIES);
		// A checksum that does not match what is on disk.
		writeFileSync(join(dir, "policy-checksum"), `${"0".repeat(64)}\n`);
		const engine = await engineOver(dir, "tampered");
		const decision = engine.evaluatePolicy("run_command", { command: "echo hello" });
		expect(decision.allowed).toBe(false);
		expect(decision.reason).toContain("Policy integrity check failed");
	});

	it("says the file was changed, not that the rule fired", async () => {
		// The reason must name the integrity failure, so the operator knows
		// the policy was not the reason the call was refused.
		const dir = dataDir();
		writeFileSync(join(dir, "policies.yaml"), POLICIES);
		writeFileSync(join(dir, "policy-checksum"), `${"0".repeat(64)}\n`);
		const engine = await engineOver(dir, "tampered-reason");
		const decision = engine.evaluatePolicy("run_command", { command: "echo hello" });
		expect(decision.reason).not.toContain("Blocked by the test policy.");
		expect(decision.reason).toContain("checksum mismatch");
	});

	it("still reports the mismatch through verifyPolicies()", async () => {
		// The diagnostic command keeps working; the gate is an addition, not
		// a replacement.
		const dir = dataDir();
		writeFileSync(join(dir, "policies.yaml"), POLICIES);
		writeFileSync(join(dir, "policy-checksum"), `${"0".repeat(64)}\n`);
		const engine = await engineOver(dir, "diagnostic");
		expect(engine.verifyPolicies().valid).toBe(false);
	});
});
