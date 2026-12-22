/**
 * scripts/check-mock-teardown.mjs: the rule that a module mock is put back.
 *
 * The gate is driven against a fixture tree, so what is measured is the checker's
 * judgement, not this repo's files. Every refusal is paired with the pass it must not
 * confuse: a restored mock stays quiet, a leaking one is named with its line, and
 * `mock.restore()` is refused for the reason measured on bun 1.4.3 rather than by taste.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const CHECKER = join(import.meta.dir, "..", "check-mock-teardown.mjs");
const REPO = join(import.meta.dir, "..", "..");

let root: string;

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "mock-teardown-"));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

function write(file: string, body: string) {
	const path = join(root, file);
	mkdirSync(join(path, ".."), { recursive: true });
	writeFileSync(path, body);
	return path;
}

function run(rootDir = root) {
	const r = spawnSync(process.execPath, [CHECKER, `--root=${rootDir}`], {
		encoding: "utf8",
		timeout: 60000,
	});
	return { code: r.status, out: `${r.stdout ?? ""}${r.stderr ?? ""}` };
}

describe("a restored mock passes", () => {
	test("a mock re-mocked with the real exports in afterAll is restored", () => {
		write(
			"packages/a/one.test.ts",
			`import { afterAll, mock, test } from "bun:test";
const real = { ...(await import("./subject.ts")) };
mock.module("./subject.ts", () => ({ value: "stub" }));
test("uses the stub", () => {});
afterAll(() => { mock.module("./subject.ts", () => real); });
`,
		);
		const { code, out } = run();
		expect(code).toBe(0);
		expect(out).toContain("all restored");
	});

	test("a mock inside a teardown hook counts as the restore, wherever the stub was set", () => {
		write(
			"packages/a/two.test.ts",
			`import { afterEach, mock, test } from "bun:test";
const real = { ...(await import("./subject.ts")) };
test("stubs per test", () => {
  mock.module("./subject.ts", () => ({ value: "stub" }));
});
afterEach(() => { mock.module("./subject.ts", () => real); });
`,
		);
		expect(run().code).toBe(0);
	});
});

describe("a leaking mock is named", () => {
	test("a mock with no teardown fails, and the message has the file, the line and the specifier", () => {
		write(
			"packages/a/three.test.ts",
			`import { mock, test } from "bun:test";
test("stubs and forgets", () => {
  mock.module("../eight", () => ({ Agent: class {} }));
});
`,
		);
		const { code, out } = run();
		expect(code).toBe(1);
		expect(out).toContain("LEAK packages/a/three.test.ts:3");
		expect(out).toContain('"../eight"');
		expect(out).toContain("loaded after this one gets the stub");
	});

	test("one of two specifiers restored still fails, on the other one", () => {
		write(
			"packages/a/four.test.ts",
			`import { afterAll, mock, test } from "bun:test";
const realA = { ...(await import("./a.ts")) };
mock.module("./a.ts", () => ({ v: 1 }));
mock.module("./b.ts", () => ({ v: 2 }));
test("t", () => {});
afterAll(() => { mock.module("./a.ts", () => realA); });
`,
		);
		const { code, out } = run();
		expect(code).toBe(1);
		expect(out).toContain('"./b.ts"');
		expect(out).not.toContain("LEAK packages/a/four.test.ts:3");
	});

	test("mock.restore() in a teardown hook is refused, with the measured reason", () => {
		write(
			"packages/a/five.test.ts",
			`import { afterAll, mock, test } from "bun:test";
mock.module("./subject.ts", () => ({ value: "stub" }));
test("t", () => {});
afterAll(() => { mock.restore(); });
`,
		);
		const { code, out } = run();
		expect(code).toBe(1);
		expect(out).toContain("mock.restore()");
		expect(out).toContain("does not restore a module mock");
	});
});

describe("the check judges code, not text", () => {
	test("a mock.module in a fixture string or a comment is not a call", () => {
		write(
			"packages/a/six.test.ts",
			`import { test } from "bun:test";
const fixture = \`mock.module("./subject.ts", () => ({ value: "stub" }));\`;
// mock.module("../eight", () => ({ Agent: class {} }));
test("t", () => { expect(fixture.length).toBeGreaterThan(0); });
`,
		);
		const { code, out } = run();
		expect(code).toBe(0);
		expect(out).toContain("0 call(s)");
	});

	test("a non-test file is not scanned", () => {
		write("packages/a/subject.ts", `mock.module("./other.ts", () => ({}));\n`);
		const { code, out } = run();
		expect(code).toBe(0);
		expect(out).toContain("0 call(s)");
	});
});

describe("the escape hatch has to say why", () => {
	test("an exemption with a reason passes", () => {
		write(
			"packages/a/seven.test.ts",
			`import { mock, test } from "bun:test";
// mock-teardown: exempt - the module is mocked for the process lifetime on purpose, measured safe
mock.module("./subject.ts", () => ({ value: "stub" }));
test("t", () => {});
`,
		);
		expect(run().code).toBe(0);
	});

	test("an exemption without a reason still fails", () => {
		write(
			"packages/a/eight.test.ts",
			`import { mock, test } from "bun:test";
// mock-teardown: exempt
mock.module("./subject.ts", () => ({ value: "stub" }));
test("t", () => {});
`,
		);
		const { code, out } = run();
		expect(code).toBe(1);
		expect(out).toContain("needs a reason");
	});
});

describe("this repository", () => {
	test("every module mock in the tree is restored", () => {
		const { code, out } = run(REPO);
		expect(out).toContain("all restored");
		expect(code).toBe(0);
	});
});
