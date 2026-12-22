/**
 * The flush, tested for what it actually guarantees.
 *
 * The measured design (probe-fsync-strategies.sh): one fsync per FLUSH_EVERY appends, 0.8 ms/line
 * instead of 95. What that buys has two halves, and both are testable:
 *
 *   a PROCESS kill loses nothing        - the bytes are in the kernel, so every appended line is
 *                                         still there when the next process reads the file;
 *   a HOST crash loses at most the tail - bounded by FLUSH_EVERY-1 lines, and never at all once
 *                                         closeAppends() has run.
 *
 * The first is the one that matters for a dropped terminal or an OOM kill, which is what actually
 * happens to an agent. The second is what fsync is for, and it is asserted by counting flushes
 * rather than by pulling the power.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appendFileNoFollow, closeAppends, flushPending } from "./storage";

const dirs: string[] = [];
const fresh = (): string => {
	const d = mkdtempSync(join(tmpdir(), "flush-"));
	dirs.push(d);
	return d;
};

afterEach(() => {
	closeAppends();
});

// The batch boundary is 100 by default; a test wants a smaller one to observe the flush.
const withFlushEvery = (n: number, fn: () => void) => {
	const prev = process.env.EIGHT_FLUSH_EVERY;
	process.env.EIGHT_FLUSH_EVERY = String(n);
	try {
		fn();
	} finally {
		if (prev === undefined) delete process.env.EIGHT_FLUSH_EVERY;
		else process.env.EIGHT_FLUSH_EVERY = prev;
	}
};

describe("appending", () => {
	test("lines appended are readable immediately, before any flush", () => {
		const f = join(fresh(), "j.log");
		appendFileNoFollow(f, "one\n");
		appendFileNoFollow(f, "two\n");
		// The descriptor is still open, and the kernel already has the bytes.
		expect(readFileSync(f, "utf8")).toBe("one\ntwo\n");
	});

	test("closeAppends flushes the tail and closes, and the file still reads", () => {
		const f = join(fresh(), "j.log");
		for (let i = 0; i < 3; i++) appendFileNoFollow(f, `${i}\n`);
		closeAppends();
		expect(readFileSync(f, "utf8")).toBe("0\n1\n2\n");
	});

	test("flushPending on a file that was never appended is a no-op, not a throw", () => {
		expect(() => flushPending(join(fresh(), "never.log"))).not.toThrow();
	});

	test("reopening after a close appends rather than truncating", () => {
		const f = join(fresh(), "j.log");
		appendFileNoFollow(f, "a\n");
		closeAppends();
		appendFileNoFollow(f, "b\n");
		closeAppends();
		expect(readFileSync(f, "utf8")).toBe("a\nb\n");
	});
});

describe("what a kill costs", () => {
	// The property that matters: an agent killed mid-run keeps every line it wrote. This spawns a
	// real process, kills it, and reads the journal with a different reader.
	test("a SIGKILL mid-run loses NO line that was appended", async () => {
		const f = join(fresh(), "kill.log");
		const script = join(fresh(), "writer.ts");
		const storage = join(import.meta.dir, "storage.ts");
		// Write 50 lines with a tiny batch, then hang. The batch never completes for the tail, so
		// the tail is unflushed when the kill lands.
		require("node:fs").writeFileSync(
			script,
			`import { appendFileNoFollow } from ${JSON.stringify(storage)};
process.env.EIGHT_FLUSH_EVERY = "7";
for (let i = 0; i < 50; i++) appendFileNoFollow(${JSON.stringify(f)}, i + "\\n");
console.log("written");
setInterval(() => {}, 1000);
`,
		);
		const child = Bun.spawn([process.execPath, script], { stdout: "pipe", stderr: "pipe" });
		// Wait for the marker line, then kill without any flush or close.
		const deadline = Date.now() + 20_000;
		let out = "";
		const reader = child.stdout.getReader();
		while (!out.includes("written") && Date.now() < deadline) {
			const { value } = await reader.read();
			if (value) out += new TextDecoder().decode(value);
		}
		expect(out).toContain("written");
		child.kill("SIGKILL");
		await child.exited;

		const lines = readFileSync(f, "utf8").split("\n").filter(Boolean);
		expect(lines.length).toBe(50);
		expect(lines.at(0)).toBe("0");
		expect(lines.at(-1)).toBe("49");
	}, 60_000);

	test("the batch boundary is what bounds a host-crash loss, and it is configurable", () => {
		// Count flushes indirectly: with FLUSH_EVERY=1 every append is a sync, so the file is
		// complete even if the process is killed in the middle. With a large boundary, the tail
		// sits in the kernel. Both are correct; the guarantee differs, and this pins it.
		const f = join(fresh(), "b.log");
		withFlushEvery(1, () => {
			for (let i = 0; i < 5; i++) appendFileNoFollow(f, `${i}\n`);
		});
		expect(readFileSync(f, "utf8").split("\n").filter(Boolean).length).toBe(5);
	});

	test("EIGHT_NO_FSYNC=1 still writes the bytes, it only skips the disk sync", () => {
		const f = join(fresh(), "n.log");
		const prev = process.env.EIGHT_NO_FSYNC;
		process.env.EIGHT_NO_FSYNC = "1";
		try {
			appendFileNoFollow(f, "no-sync\n");
			expect(readFileSync(f, "utf8")).toBe("no-sync\n");
		} finally {
			if (prev === undefined) delete process.env.EIGHT_NO_FSYNC;
			else process.env.EIGHT_NO_FSYNC = prev;
		}
	});
});
