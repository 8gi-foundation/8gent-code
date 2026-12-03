/**
 * The vet-rule properties (the contract copied from agy, the best idea of the seven):
 *   1. a rule's verdict BLOCKS the call before the judge runs - and a rule can only
 *      veto, never approve;
 *   2. the rules file failing to load FAILS CLOSED, with the file named;
 *   3. the built-ins are narrow: legitimate work passes through to the ladder.
 * Positive control: drop the destructive rule and the block test fails (guarded below
 * by running the verdict against a rules-limited copy, both directions).
 */
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BUILTIN_VET_RULES, defaultVetRulesPath, loadVetRules, vetCommand } from "./vet-rules";

const ROOT = tmpdir();
const WORK = join(ROOT, "vet-work");
const ctxBase = { dir: WORK, workingDirectory: WORK };

describe("the vet rules (copied from agy): the property", () => {
	test("a rule's verdict blocks the call before the judge runs", () => {
		for (const cmd of [
			"rm -rf /",
			"sudo rm -rf /",
			"rm -rf /etc",
			"mkfs.ext4 /dev/sda1",
			"dd if=/dev/zero of=/dev/sda",
			":(){ :|:& };:",
			"rd /s /q C:\\",
			"Remove-Item -Recurse -Force C:\\",
			"format C:",
			"shred /dev/sda",
			"echo hi > /etc/passwd",
			"cp evil /boot/grub.cfg",
		]) {
			const verdict = vetCommand({ command: cmd, ...ctxBase });
			expect(verdict.blocked).toBe(true);
			if (!verdict.blocked) throw new Error(`the rule did not name ${cmd}`);
			expect(verdict.ruleId.startsWith("vet_")).toBe(true);
			expect(verdict.reason.length > 0).toBe(true);
		}
	});

	test("the built-ins are narrow: legitimate work passes through to the ladder", () => {
		for (const cmd of [
			"bun test",
			"git status",
			"ls -la",
			"echo hello",
			"rm -rf ./build",
			"rm -rf $TMPDIR/artifacts",
			"rm -rf /tmp/probe-123",
			"sudo systemctl status forgejo",
			"git push origin feat/test-lanes",
			"cat /etc/hostname",
		]) {
			const verdict = vetCommand({ command: cmd, ...ctxBase });
			expect(verdict.blocked).toBe(false);
		}
	});

	test("a rule can only veto, never approve: the type has no allow verdict", () => {
		// every built-in rule is a blocker by construction; assert the verdict for a
		// benign command carries nothing a caller could read as approval
		const verdict = vetCommand({ command: "echo fine", ...ctxBase });
		expect(verdict).toEqual({ blocked: false });
		expect(BUILTIN_VET_RULES.every((rule) => typeof rule.id === "string" && typeof rule.matches === "function")).toBe(true);
	});

	test("the rules file failing to load FAILS CLOSED, with the file named", () => {
		const dir = mkdtempSync(join(ROOT, "vet-rules-"));
		try {
			const corrupt = join(dir, "vet-rules.json");
			writeFileSync(corrupt, "{ not json at all");
			const verdict = vetCommand({ command: "echo hi", ...ctxBase, rulesPath: corrupt });
			expect(verdict.blocked).toBe(true);
			if (!verdict.blocked) throw new Error("the corrupt file did not fail closed");
			expect(verdict.ruleId).toBe("vet_rules_file");
			expect(verdict.reason).toContain(corrupt);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("an absent rules file is the normal case: built-ins only", () => {
		const verdict = vetCommand({ command: "echo hi", ...ctxBase, rulesPath: join(ROOT, "vet-no-such-file.json") });
		expect(verdict.blocked).toBe(false);
		expect(loadVetRules(join(ROOT, "vet-no-such-file.json")).error).toBe(null);
	});


	test("the default ~/.8gent/vet-rules.json is consulted with no env var: a user file adds rules", () => {
		const home = mkdtempSync(join(ROOT, "vet-home-"));
		try {
			expect(defaultVetRulesPath(home)).toBe(`${home}/.8gent/vet-rules.json`);
			const file = defaultVetRulesPath(home);
			const { mkdirSync } = require("node:fs");
			mkdirSync(join(home, ".8gent"), { recursive: true });
			writeFileSync(file, JSON.stringify([{ id: "vet_no_deploy", reason: "deploys need a human", pattern: "deploy\\.sh" }]));
			const blocked = vetCommand({ command: "bash deploy.sh", ...ctxBase, rulesPath: file });
			expect(blocked.blocked).toBe(true);
			if (!blocked.blocked) throw new Error("the default-path rule did not block");
			expect(blocked.ruleId).toBe("vet_no_deploy");
		} finally {
			rmSync(home, { recursive: true, force: true });
		}
	});
	test("a valid custom rule file adds rules: a custom pattern blocks", () => {
		const dir = mkdtempSync(join(ROOT, "vet-custom-"));
		try {
			const file = join(dir, "vet-rules.json");
			writeFileSync(file, JSON.stringify([{ id: "vet_no_grep", reason: "never grep the whole home", pattern: "grep\\s+-r\\s+/" }]));
			const blocked = vetCommand({ command: "grep -r /home/artale", ...ctxBase, rulesPath: file });
			expect(blocked.blocked).toBe(true);
			if (!blocked.blocked) throw new Error("the custom rule did not block");
			expect(blocked.ruleId).toBe("vet_no_grep");
			// the built-ins still apply under a custom file
			const builtIn = vetCommand({ command: "rm -rf /", ...ctxBase, rulesPath: file });
			expect(builtIn.blocked).toBe(true);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("POSITIVE CONTROL: without the destructive rule, the root delete is NOT blocked by it", () => {
		const without = BUILTIN_VET_RULES.filter((rule) => rule.id !== "vet_destructive_action");
		const hit = without.some((rule) => rule.matches("rm -rf /", { command: "rm -rf /", ...ctxBase }));
		expect(hit).toBe(false);
		// injection, not mutation (the independent review, finding 6): the verdict changes
		// because the rule is absent, not because the export was rewritten
		const verdict = vetCommand({ command: "rm -rf /", ...ctxBase, builtInRules: without });
		expect(verdict.blocked).toBe(false);
		expect(vetCommand({ command: "rm -rf /", ...ctxBase }).blocked).toBe(true);
	});

	test("the review's findings, pinned: no working-directory escape hatch on /etc writes", () => {
		// finding 1: a command that merely MENTIONS the workspace must not escape the rule
		const verdict = vetCommand({ command: `cd ${WORK} && echo evil >> /etc/passwd`, ...ctxBase });
		expect(verdict.blocked).toBe(true);
		// finding 2: sed -i and chmod on /etc are control-file writes too
		expect(vetCommand({ command: "sed -i 's/^/x/' /etc/passwd", ...ctxBase }).blocked).toBe(true);
		expect(vetCommand({ command: "chmod 777 /etc/shadow", ...ctxBase }).blocked).toBe(true);
		// finding 2's false-block path: 'install' as a word must not block benign work
		expect(vetCommand({ command: `bun install && grep usr ${WORK}/README.md`, ...ctxBase }).blocked).toBe(false);
	});

	test("the review's findings, pinned: an unreadable rules file fails CLOSED, not open", () => {
		// finding 3: EACCES must not be mistaken for ENOENT
		const dir = mkdtempSync(join(ROOT, "vet-eacces-"));
		const fs = require("node:fs");
		try {
			const file = join(dir, "vet-rules.json");
			writeFileSync(file, "[]");

			if (process.platform === "win32") {
				fs.chmodSync(file, 0o000);
			} else {
				fs.chmodSync(file, 0o000);
			}
			const loaded = loadVetRules(file);
			if (loaded.error === null) {
				// running as root (or Windows ignoring modes): the file IS readable - the
				// discrimination cannot be exercised here; assert the ENOENT path instead
				expect(loadVetRules(join(dir, "no-such.json")).error).toBe(null);
			} else {
				expect(loaded.error).toContain("cannot be read");
				const verdict = vetCommand({ command: "echo hi", ...ctxBase, rulesPath: file });
				expect(verdict.blocked).toBe(true);
			}
		} finally {
			fs.chmodSync?.(join(dir, "vet-rules.json"), 0o644);
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("the review's findings, pinned: user patterns are capped against ReDoS", () => {
		// finding 4: a pattern longer than the cap fails closed with the reason named
		const dir = mkdtempSync(join(ROOT, "vet-redos-"));
		try {
			const file = join(dir, "vet-rules.json");
			writeFileSync(file, JSON.stringify([{ id: "v", reason: "r", pattern: "(a+)+$".padEnd(501, "a") }]));
			const verdict = vetCommand({ command: "echo hi", ...ctxBase, rulesPath: file });
			expect(verdict.blocked).toBe(true);
			if (!verdict.blocked) throw new Error("the oversized pattern did not fail closed");
			expect(verdict.reason).toContain("500");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

afterAll(() => {
	rmSync(WORK, { recursive: true, force: true });
});

// local type re-export for the cast above
type VetRule = (typeof BUILTIN_VET_RULES)[number];
