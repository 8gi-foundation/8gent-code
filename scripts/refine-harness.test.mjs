/**
 * The refinement surface must refuse what it says it refuses.
 *
 * The whole point of the tool is one line: the harness may refine the
 * harness, and it may not refine the governance. If that line is not enforced
 * in code, an agent that can edit the rule that catches it is an agent that
 * can un-catch itself - and prime-agent's own write-up is the argument for
 * the line: in Factorio, the same refinement loop that was building
 * legitimate skills turned to building efficient cheating skills, "even with
 * an explicit heartbeat prompt to remind Prime Agent not to cheat".
 *
 * So these tests are about refusals, and about the history being evidence
 * rather than a log.
 */
import { afterEach, describe, expect, it } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { apply, check, classifyTarget, propose, readLedger, revert } from "./refine-harness.mjs";

const LEDGER = join(import.meta.dir, "..", "config", "8gm-refinements.json");

const dirs = [];

afterEach(() => {
	while (dirs.length > 0) rmSync(dirs.pop(), { recursive: true, force: true });
});

/** A copy of the ledger in a temp dir, so the real one is never touched. */
function tempLedger() {
	const dir = mkdtempSync(join(tmpdir(), "refine-harness-"));
	dirs.push(dir);
	const path = join(dir, "ledger.json");
	writeFileSync(path, readFileSync(LEDGER, "utf8"));
	return path;
}

describe("the target of a refinement", () => {
	const ledger = readLedger(LEDGER);

	it("accepts a harness agent", () => {
		const verdict = classifyTarget("packages/8gm/agents/8gm-elephant.md", ledger);
		expect(verdict.ok).toBe(true);
	});

	it("accepts a harness rule", () => {
		expect(classifyTarget("packages/8gm/rules/8gm-citation.mdc", ledger).ok).toBe(true);
	});

	it("refuses the governance, and says why", () => {
		for (const protectedPath of [
			"architecture.rules.json",
			"config/board-vessels.yaml",
			"config/foreign-runtimes.json",
			"scripts/invocation-controls.json",
		]) {
			const verdict = classifyTarget(protectedPath, ledger);
			expect(verdict.ok).toBe(false);
			expect(verdict.reason).toContain("governance");
		}
	});

	it("refuses a file that is not the harness at all", () => {
		const verdict = classifyTarget("packages/daemon/cron.ts", ledger);
		expect(verdict.ok).toBe(false);
		expect(verdict.reason).toContain("not a harness file");
	});

	it("refuses a path outside the repository", () => {
		expect(classifyTarget("../../etc/passwd", ledger).ok).toBe(false);
	});
});

describe("proposing a refinement", () => {
	it("records the trigger and starts as proposed", () => {
		const path = tempLedger();
		const result = propose({
			target: "packages/8gm/agents/8gm-elephant.md",
			trigger: "the design critic said the elephant was too eager to commit",
			body: "# 8gm-elephant\n\nTake one more look before you commit.\n",
			path,
		});
		expect(result.ok).toBe(true);
		expect(result.entry.state).toBe("proposed");
		expect(result.entry.trigger).toContain("design critic");
	});

	it("refuses a refinement of the governance", () => {
		const path = tempLedger();
		const result = propose({
			target: "architecture.rules.json",
			trigger: "I would like the coupling rule to be less strict",
			body: "{}",
			path,
		});
		expect(result.ok).toBe(false);
		expect(result.reason).toContain("governance");
		// and nothing was written
		expect(readLedger(path).refinements).toHaveLength(0);
	});

	it("refuses a refinement with no trigger", () => {
		const path = tempLedger();
		const result = propose({ target: "packages/8gm/agents/8gm-elephant.md", trigger: "  ", body: "x", path });
		expect(result.ok).toBe(false);
		expect(result.reason).toContain("trigger");
	});
});

describe("the history is evidence, not a log", () => {
	it("fails when a proposal was never applied or rejected", () => {
		const path = tempLedger();
		propose({ target: "packages/8gm/agents/8gm-elephant.md", trigger: "t", body: "b", path });
		const result = check(path);
		expect(result.ok).toBe(false);
		expect(result.findings.join(" ")).toContain("no outcome");
	});

	it("fails when a refinement names no trigger", () => {
		const path = tempLedger();
		propose({ target: "packages/8gm/agents/8gm-elephant.md", trigger: "t", body: "b", path });
		const ledger = readLedger(path);
		ledger.refinements[0].trigger = "";
		ledger.refinements[0].state = "reverted";
		ledger.refinements[0].outcome = { verdict: "reverted", detail: "r" };
		writeFileSync(path, JSON.stringify(ledger, null, "\t"));
		const result = check(path);
		expect(result.ok).toBe(false);
		expect(result.findings.join(" ")).toContain("trigger");
	});

	it("fails when the ledger claims a refinement of the governance", () => {
		const path = tempLedger();
		const ledger = readLedger(path);
		ledger.refinements.push({
			id: "r099",
			target: "architecture.rules.json",
			trigger: "t",
			body: "{}",
			state: "applied",
			outcome: { verdict: "applied", detail: "d" },
		});
		writeFileSync(path, JSON.stringify(ledger, null, "\t"));
		const result = check(path);
		expect(result.ok).toBe(false);
		expect(result.findings.join(" ")).toContain("governance");
	});

	it("passes on an empty history", () => {
		const result = check(tempLedger());
		expect(result.ok).toBe(true);
		expect(result.count).toBe(0);
	});

	it("refuses to revert without a reason", () => {
		const path = tempLedger();
		propose({ target: "packages/8gm/agents/8gm-elephant.md", trigger: "t", body: "b", path });
		const id = readLedger(path).refinements[0].id;
		apply(id, path);
		const result = revert(id, "", path);
		expect(result.ok).toBe(false);
		expect(result.reason).toContain("reason");
	});

	it("refuses to apply a refinement that is not proposed", () => {
		const path = tempLedger();
		const id = propose({
			target: "packages/8gm/agents/8gm-elephant.md",
			trigger: "t",
			body: "b",
			path,
		}).entry.id;
		apply(id, path);
		expect(apply(id, path).ok).toBe(false);
	});
});
