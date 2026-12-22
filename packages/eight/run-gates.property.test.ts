/**
 * User-supplied completion gates, copied from prime's --autonomous-gate.
 *
 * The properties:
 *   - EVERY gate runs (each gets its own GateRun, full timeout, scrubbed env);
 *   - the merged outcome fails if ANY gate fails, and the first failure names its gate;
 *   - pass only when ALL pass;
 *   - an unverified gate propagates;
 *   - run.ts parses --gate repeatably and wires it into both check calls.
 *
 * The positive control: runAllChecks ignoring a failing gate must fail the test - the
 * merge IS the feature.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { runAllChecks } from "./done-gate";

const ROOT = join(import.meta.dir, "../..");
type GateRun = (command: string, timeoutSec: number, env: Record<string, string | undefined>) => Promise<string>;

const run = (script: Record<string, string>): GateRun => async (command) => {
	const body = script[command];
	if (body === undefined) throw new Error(`unexpected command: ${command}`);
	return body;
};

const FAIL_OUTPUT = "Exit code 1:\nFAIL src/x.test.ts - expected 1, got 2";

describe("the copied completion gates", () => {
	test("every gate runs, once each", async () => {
		const ran: string[] = [];
		const g: GateRun = async (command) => {
			ran.push(command);
			return "all gates green\n";
		};
		const outcome = await runAllChecks(g, ["echo one", "echo two"], 10, {});
		expect(outcome.read.kind).toBe("pass");
		expect(ran).toEqual(["echo one", "echo two"]);
	});

	test("a failing gate fails the merge, and names its gate", async () => {
		const g = run({ "echo pass": "all gates green\n", "echo fail": FAIL_OUTPUT });
		const outcome = await runAllChecks(g, ["echo pass", "echo fail"], 10, {});
		expect(outcome.read.kind).toBe("fail");
		if (outcome.read.kind === "fail") {
			expect(outcome.read.firstFailure).toContain("echo fail");
		}
	});

	test("pass only when ALL pass - one green gate is not done", async () => {
		const g = run({ "echo pass": "all gates green\n", "echo fail": FAIL_OUTPUT });
		const outcome = await runAllChecks(g, ["echo fail", "echo pass"], 10, {});
		expect(outcome.read.kind).toBe("fail");
	});

	test("an unverified gate propagates", async () => {
		const g = run({ "echo slow": "TIMEOUT after 10s; the command was stopped\n" });
		const outcome = await runAllChecks(g, ["echo slow"], 10, {});
		expect(outcome.read.kind).toBe("unverified");
	});

	test("run.ts parses --gate repeatably and wires it into both check calls", () => {
		const src = readFileSync(join(ROOT, "packages/eight/run.ts"), "utf8");
		// the flag accumulates
		expect(src).toContain('gates = [...(gates ?? []), next]');
		// and reaches both check calls
		expect(src).toContain("gateCommands: opts.gates");
		const occurrences = src.split("gateCommands: opts.gates").length - 1;
		expect(occurrences).toBe(2);
	});

	test("done-gate treats the gate list as one check surface (baseline carries commands)", () => {
		const src = readFileSync(join(ROOT, "packages/eight/done-gate.ts"), "utf8");
		expect(src).toContain("gateCommands");
		expect(src).toContain("commands.join(\" && \")");
	});
});
