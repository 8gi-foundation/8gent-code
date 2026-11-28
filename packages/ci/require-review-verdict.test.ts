/**
 * The review gate must fail when no review happened.
 *
 * The gate is a script of its own on purpose: it reads stdin synchronously and
 * ends with an explicit process.exit(), so its exit code IS the gate. A script
 * with a top-level await can lose that exit code, and a swallowed exit code
 * turns this gate green when it should be red - the one thing this gate exists
 * to prevent.
 */
import { describe, expect, test } from "bun:test";
import { join } from "node:path";

const SCRIPT = join(import.meta.dir, "..", "..", "scripts", "require-review-verdict.ts");

/** Run the gate with the given stdin and return its exit code. */
async function run(stdin: string): Promise<number> {
	const proc = Bun.spawn(["bun", SCRIPT], { stdin: "pipe", stdout: "pipe", stderr: "pipe" });
	proc.stdin.write(stdin);
	await proc.stdin.end();
	await proc.exited;
	// A process that did not exit normally has no exit code; that is a failure,
	// not a pass.
	return proc.exitCode ?? 1;
}

describe("the review verdict gate", () => {
	test("a verdict passes", async () => {
		expect(await run(JSON.stringify({ success: true, review: "[INFO] all good" }))).toBe(0);
	});

	test("an error result fails", async () => {
		expect(await run(JSON.stringify({ success: false, error: "no provider answered" }))).toBe(1);
	});

	test("an empty review fails", async () => {
		expect(await run(JSON.stringify({ success: true, review: "" }))).toBe(1);
	});

	test("no output at all fails", async () => {
		expect(await run("")).toBe(1);
	});

	test("output that is not JSON fails", async () => {
		expect(await run("the reviewer did not return JSON")).toBe(1);
	});
});
