/**
 * The review gate must fail when no review happened.
 *
 * The gate announces the verdict with a MARKER on stdout and never calls
 * process.exit(): the shell reads the marker, not an exit code. An exit code can
 * be swallowed by the runtime (bun -e "process.exit(3)" exits 0 under WSL
 * interop), and a swallowed exit code turns this gate green when it should be
 * red - the one thing this gate exists to prevent. A marker cannot be swallowed.
 */
import { describe, expect, test } from "bun:test";
import { join } from "node:path";

const SCRIPT = join(import.meta.dir, "..", "..", "scripts", "require-review-verdict.ts");
const MARKER = "VERDICT OK";

/** Run the gate with the given stdin and return what it said. */
async function run(stdin: string): Promise<{ out: string; err: string }> {
	const proc = Bun.spawn(["bun", SCRIPT], { stdin: "pipe", stdout: "pipe", stderr: "pipe" });
	proc.stdin.write(stdin);
	await proc.stdin.end();
	const [out, err] = await Promise.all([
		new Response(proc.stdout).text(),
		new Response(proc.stderr).text(),
	]);
	await proc.exited;
	return { out, err };
}

describe("the review verdict gate", () => {
	test("a verdict is announced with the marker", async () => {
		const r = await run(JSON.stringify({ success: true, review: "[INFO] all good\nVERDICT OK" }));
		expect(r.out).toContain(MARKER);
		expect(r.err).toBe("");
	});

	test("a review whose last line is not a verdict is not a verdict", async () => {
		const r = await run(JSON.stringify({ success: true, review: "[INFO] all good" }));
		expect(r.out).not.toContain(MARKER);
		expect(r.err).toContain("carries no verdict");
	});

	test("a review that ends in VERDICT FAIL is not announced", async () => {
		const r = await run(JSON.stringify({ success: true, review: "[ERROR] broken\nVERDICT FAIL" }));
		expect(r.out).not.toContain(MARKER);
		expect(r.err).toContain("VERDICT FAIL");
	});

	test("an error result is not a verdict", async () => {
		const r = await run(JSON.stringify({ success: false, error: "no provider answered" }));
		expect(r.out).not.toContain(MARKER);
		expect(r.err).toContain("no verdict");
	});

	test("an empty review is not a verdict", async () => {
		const r = await run(JSON.stringify({ success: true, review: "" }));
		expect(r.out).not.toContain(MARKER);
		expect(r.err).toContain("empty");
	});

	test("no output at all is not a verdict", async () => {
		const r = await run("");
		expect(r.out).not.toContain(MARKER);
		expect(r.err).toContain("no review output");
	});

	test("output that is not JSON is not a verdict", async () => {
		const r = await run("the reviewer did not return JSON");
		expect(r.out).not.toContain(MARKER);
		expect(r.err).toContain("did not return JSON");
	});
});
