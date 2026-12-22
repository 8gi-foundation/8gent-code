/**
 * Model-written code must not run without a boundary, and a refusal must not
 * be scored.
 *
 * The finding it exists for (#11): the RSI loop executed the model's output
 * with the full parent environment - every provider key, the forge token, the
 * 2FA seed readable from disk - and with no boundary at all.
 *
 * `childEnv()` closed the environment. It did not close the filesystem or the
 * network: measured with the docker daemon down, a generated fixture could
 * still read the 2FA seed from disk, write outside the work directory, and
 * reach the network. `tempdir` isolation confines neither, and the loop that
 * rewrites its own instructions does not run on that.
 *
 * So the grader refuses. And the refusal is not a score: the grader's own
 * catch used to turn it into `score: 0, stdout: ""`, which is exactly what a
 * failing benchmark looks like - so a refusal read as a failure, and the loop
 * learned from a benchmark it never ran.
 */
import { afterEach, describe, expect, it } from "bun:test";

import {
	ExecutionRefused,
	assertExecutionBoundary,
	childEnv,
} from "./execution-grader.js";

const ORIGINAL_OVERRIDE = process.env.RSI_ALLOW_UNSANDBOXED;

afterEach(() => {
	if (ORIGINAL_OVERRIDE === undefined) delete process.env.RSI_ALLOW_UNSANDBOXED;
	else process.env.RSI_ALLOW_UNSANDBOXED = ORIGINAL_OVERRIDE;
});

describe("the execution boundary", () => {
	it("refuses when the isolation is not docker", async () => {
		await expect(assertExecutionBoundary("tempdir")).rejects.toThrow(ExecutionRefused);
	});

	it("says what it measured, in the refusal", async () => {
		let message = "";
		try {
			await assertExecutionBoundary("process");
		} catch (err) {
			message = (err as Error).message;
		}
		expect(message).toContain('the isolation level is "process", not "docker"');
		expect(message).toContain("2FA seed");
	});

	it("refuses when the isolation is the tempdir", async () => {
		await expect(assertExecutionBoundary("tempdir")).rejects.toThrow(ExecutionRefused);
	});

	it("passes when the isolation is docker", async () => {
		await assertExecutionBoundary("docker");
	});

	it("can be overridden, loudly, for a deliberate local run", async () => {
		process.env.RSI_ALLOW_UNSANDBOXED = "1";
		await assertExecutionBoundary("tempdir");
	});
});

describe("the child's environment", () => {
	it("carries no API key", () => {
		process.env.TEST_ONLY_FAKE_KEY = "sk-should-not-be-visible";
		try {
			const env = childEnv({ FIXTURE_PATH: "/tmp/fixture.ts" });
			expect(env.TEST_ONLY_FAKE_KEY).toBeUndefined();
			expect(env.FIXTURE_PATH).toBe("/tmp/fixture.ts");
		} finally {
			delete process.env.TEST_ONLY_FAKE_KEY;
		}
	});

	it("carries the loader variables bun test cannot start without", () => {
		const env = childEnv({});
		expect(env.PATH).toBeDefined();
	});
});
