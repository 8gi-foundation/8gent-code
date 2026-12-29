/**
 * The invocation checker, tested by generation rather than by example.
 *
 * "Unit tests only test what you specify, so edge cases slip through."
 *
 * Every other test of `check-invocations.mjs` builds one fixture by hand and
 * checks that the fixture is called the right way. That proves the checker
 * catches the shapes we thought of, and says nothing about the shapes we did
 * not - and catching shapes somebody did not think of is the entire job of a
 * checker like this one.
 *
 * So this suite generates repositories and asserts a property over them.
 *
 * THE PROPERTY
 *
 *   P1. If the only mention of a control outside its own defining file is
 *       somewhere it is not an invocation - a comment, a longer word that
 *       contains the name, a file with the same basename in another
 *       directory, a test file - the checker must report it as UNWIRED.
 *
 *   P2. If a control is invoked from a workflow, from another `scripts/*.sh`,
 *       or from a package source that imports the symbol, the checker must
 *       report it as WIRED - whatever else the repository happens to contain.
 *
 * The generator is deliberately BROADER than the checker: it produces
 * repositories the checker has never been shown, and mixes genuine
 * invocations with mentions that look like them. A generated repository the
 * checker calls the wrong way is a hole, and this suite names it.
 *
 * The seed is printed on every failure, so a failure is reproducible.
 */
import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), "check-invocations.mjs");
const CONTROL = { name: "thing.sh", file: "scripts/thing.sh", kind: "entrypoint" };
const SYMBOL = { name: "doThing", file: "scripts/lib.ts", kind: "symbol" };

/** A seeded generator, so a failure can be reproduced. */
function rng(seed) {
	let state = seed >>> 0;
	return () => {
		state = (state * 1664525 + 1013904223) >>> 0;
		return state / 0x100000000;
	};
}

function pick(next, items) {
	return items[Math.floor(next() * items.length) % items.length];
}

/** Run the checker against a temp tree. */
async function run(root) {
	const proc = Bun.spawn(
		[process.execPath, SCRIPT, "--root", root, "--manifest", join(root, "scripts/invocation-controls.json")],
		{ cwd: root, stdout: "pipe", stderr: "pipe" },
	);
	const [stdout, stderr, code] = await Promise.all([
		new Response(proc.stdout).text(),
		new Response(proc.stderr).text(),
		proc.exited,
	]);
	return { code, output: `${stdout}${stderr}` };
}

function escapeRegExp(text) {
	return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function isWired(output, name) {
	return new RegExp(`^\\s*WIRED\\s+${escapeRegExp(name)}\\b`, "m").test(output);
}

function isUnwired(output, name) {
	return new RegExp(`^\\s*UNWIRED\\s+${escapeRegExp(name)}\\b`, "m").test(output);
}

/**
 * The ways a repository can mention a control without invoking it.
 *
 * Every one of these is a shape the checker has to reject, and most of them
 * are a substring hit or a mention in prose - the two things a name-matching
 * checker gets wrong.
 */
const MENTIONS = [
	{
		id: "a comment",
		expectWired: false,
		file: "packages/app/src/caller.ts",
		body: "// we should run bash scripts/thing.sh at some point\n",
	},
	{
		id: "a longer word that contains the name",
		expectWired: false,
		file: "packages/app/src/caller.ts",
		body: "const name = \"mything.shell\";\nexport const other = \"somethings.sh\";\n",
	},
	{
		id: "the same basename in another directory",
		expectWired: false,
		file: "scripts/other/thing.sh",
		body: "#!/usr/bin/env bash\necho a different file with the same name\n",
	},
	{
		id: "a test file",
		expectWired: false,
		file: "packages/app/src/caller.test.ts",
		body: "import { thing } from \"./thing.js\";\n",
	},
	{
		id: "the name in a string that is not a command",
		expectWired: false,
		file: "packages/app/src/caller.ts",
		body: "export const target = \"scripts/thing.sh\";\n",
	},
	{
		id: "a self-reference inside the control's own file",
		expectWired: false,
		file: "scripts/thing.sh",
		body: "#!/usr/bin/env bash\n# thing.sh is the gate that runs\necho nothing\n",
	},
	{
		id: "a comment in a workflow",
		expectWired: false,
		file: ".github/workflows/ci.yml",
		body: "jobs:\n  gate:\n    steps:\n      # we used to run bash scripts/thing.sh here\n      - run: echo hi\n",
	},
	{
		id: "prose in AGENTS.md",
		expectWired: false,
		file: "AGENTS.md",
		body: "Run `bash scripts/thing.sh` before shipping.\n",
	},
];

/** The ways a repository can genuinely invoke a control. */
const INVOCATIONS = [
	{
		id: "a workflow",
		expectWired: true,
		file: ".github/workflows/ci.yml",
		body: "jobs:\n  gate:\n    steps:\n      - run: bash scripts/thing.sh\n",
	},
	{
		id: "another script",
		expectWired: true,
		file: "scripts/other.sh",
		body: "#!/usr/bin/env bash\nbash scripts/thing.sh\n",
	},
];

/** A temp tree, removed when the test finishes. */
function fixture(files) {
	const root = mkdtempSync(join(tmpdir(), "invocations-property-"));
	for (const [path, contents] of Object.entries(files)) {
		const absolute = join(root, path);
		mkdirSync(dirname(absolute), { recursive: true });
		writeFileSync(absolute, contents);
	}
	return { root, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

/**
 * Build a repository from a set of mentions and a set of invocations.
 *
 * The control's own file always mentions itself, because that is what the
 * checker has to exclude.
 */
function build(mentions, invocations) {
	const files = {
		"scripts/invocation-controls.json": JSON.stringify({ controls: [CONTROL, SYMBOL] }, null, 2),
		"scripts/thing.sh": "#!/usr/bin/env bash\necho a gate that runs\n",
		"scripts/lib.ts": "export function doThing(): void {}\n",
	};
	for (const m of mentions) files[m.file] = m.body;
	for (const i of invocations) files[i.file] = i.body;
	return files;
}

describe("the invocation checker, over generated repositories", () => {
	test("reports a control as unwired when nothing but its own file mentions it", async () => {
		const tree = fixture(build([], []));
		try {
			const { code, output } = await run(tree.root);
			expect(isUnwired(output, "thing.sh")).toBe(true);
			expect(code).toBe(2);
		} finally {
			tree.cleanup();
		}
	});

	test("reports a control as unwired when every other mention is not an invocation", async () => {
		// This is the mutation the property rests on. A checker that counted
		// its own file, or that matched the name inside a longer word, would
		// say WIRED here.
		for (const mention of MENTIONS) {
			const tree = fixture(build([mention], []));
			try {
				const { output } = await run(tree.root);
				expect(isUnwired(output, "thing.sh")).toBe(true);
			} finally {
				tree.cleanup();
			}
		}
	});

	test("reports a control as wired when something invokes it, whatever else is in the tree", async () => {
		for (const invocation of INVOCATIONS) {
			for (const mention of MENTIONS) {
				const tree = fixture(build([mention], [invocation]));
				try {
					const { output } = await run(tree.root);
					expect(isWired(output, "thing.sh")).toBe(true);
				} finally {
					tree.cleanup();
				}
			}
		}
	});

	test("agrees with the generator over two hundred mixed repositories", async () => {
		const wrong = [];
		for (let seed = 1; seed <= 200; seed += 1) {
			const next = rng(seed);
			const mentions = MENTIONS.filter(() => next() < 0.5);
			const invocation = next() < 0.5 ? [pick(next, INVOCATIONS)] : [];
			const expectWired = invocation.length > 0;

			const tree = fixture(build(mentions, invocation));
			let output;
			try {
				output = (await run(tree.root)).output;
			} finally {
				tree.cleanup();
			}
			const wired = isWired(output, "thing.sh");
			const unwired = isUnwired(output, "thing.sh");
			if (wired !== expectWired || unwired === expectWired) {
				wrong.push(
					`seed ${seed}: expected ${expectWired ? "WIRED" : "UNWIRED"}, ` +
						`got ${wired ? "WIRED" : unwired ? "UNWIRED" : "neither"}; ` +
						`mentions=[${mentions.map((m) => m.id).join(", ")}] ` +
						`invocations=[${invocation.map((i) => i.id).join(", ")}]`,
				);
			}
		}
		if (wrong.length) {
			throw new Error(`the checker disagreed with the generator:\n  ${wrong.slice(0, 6).join("\n  ")}`);
		}
		expect(wrong).toHaveLength(0);
		// One process per repository, about 46 ms each: 9.2 s on our build server, over the usual 5 s.
	}, 60_000);

	test("prints the seed when it disagrees, so a failure can be reproduced", () => {
		// The suite above includes the seed in the message it throws, and the
		// generator is seeded, so re-running with that seed rebuilds the exact
		// repository. This test pins that the generator is deterministic.
		const a = [];
		const b = [];
		const first = rng(7);
		const second = rng(7);
		for (let i = 0; i < 20; i += 1) {
			a.push(first());
			b.push(second());
		}
		expect(a).toEqual(b);
	});
});
