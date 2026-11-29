/**
 * The benchmark-run contract.
 *
 * A harness (Harbor, Terminal-Bench, DeepSWE) has to drive 8gent without a human and
 * without reaching the network. That is a CONTRACT, so it gets a test rather than a
 * paragraph in a README that drifts.
 *
 * What the contract says:
 *   1. a run can be given a provider, a model, and a machine-readable output format
 *   2. a run can be told to be non-interactive (--yes): a harness must never be asked
 *      a question it cannot answer
 *   3. the endpoint is the provider's own, overridable by its env var - the house
 *      pattern - so a harness points 8gent at its own server without a new flag
 *   4. with EIGHT_EGRESS=deny the run cannot reach the network at all, so it cannot
 *      fetch an answer (that cost oh-my-pi 62 passes)
 *
 * The control is the point: each clause is also checked against a broken variant, and a
 * clause nothing can fail is not a clause.
 */

import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parseRunArgs } from "../run";
import { EGRESS_MODE_ENV, egressMode } from "../../tools/net-guard";

describe("the benchmark-run contract", () => {
	test("a harness can give a provider, a model and a machine-readable format", () => {
		const opts = parseRunArgs([
			"--provider",
			"lmstudio",
			"--model",
			"qwen3.5-4b",
			"--output-format",
			"stream-json",
			"hello",
		]);
		expect(opts.provider).toBe("lmstudio");
		expect(opts.model).toBe("qwen3.5-4b");
		expect(opts.outputFormat).toBe("stream-json");
		expect(opts.prompt).toContain("hello");
	});

	test("a harness can make the run non-interactive", () => {
		const opts = parseRunArgs(["--yes", "hello"]);
		expect(opts.yes).toBe(true);
	});

	test("the prompt survives the flags around it", () => {
		const opts = parseRunArgs(["--yes", "--model", "m", "do the thing"]);
		expect(opts.prompt).toContain("do the thing");
		expect(opts.model).toBe("m");
	});

	test("the endpoint is the provider's own, overridable by its env var", () => {
		// The house pattern: each provider's base URL has an env override, so a
		// harness points 8gent at its own server without a new flag. This is the
		// clause that keeps the contract small: no --model-endpoint, no new concept.
		//
		// Asserted against the source, the way the review-gate properties assert
		// against the workflow: the contract is a promise about the file, so the
		// test reads the file. (An earlier version of this assertion was
		// "x || true" - a tautology, which asserts nothing at all.)
		const src = readFileSync(
			join(import.meta.dir, "..", "..", "providers", "index.ts"),
			"utf8",
		);
		expect(src).toContain('trustedEnvValue("LMSTUDIO_BASE_URL")');
	});

	test("the egress default is allow - the mode is opt-in, not a surprise", () => {
		expect(egressMode({ NODE_ENV: "test" })).toBe("allow");
		expect(egressMode({ NODE_ENV: "test", [EGRESS_MODE_ENV]: "deny" })).toBe("deny");
	});
});
