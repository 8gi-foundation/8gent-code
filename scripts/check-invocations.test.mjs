/**
 * check-invocations must be able to fail, and must fail for the right reason.
 *
 * Every fixture here is built in a temp directory. Nothing in this file reads
 * the real repository, so the tests stay true when the repo changes: a failing
 * test means the CHECK is wrong, not that the repo moved.
 *
 * The three load-bearing filters each get a test that builds the false positive
 * the filter exists to reject, and each rejection is asserted by name so a test
 * cannot pass for a reason other than the one it was written for.
 *
 * Run: bun test scripts/check-invocations.test.mjs
 */
import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), "check-invocations.mjs");

/** Run the checker against a temp tree and return its exit code and output. */
async function run(root) {
	const proc = Bun.spawn(
		[
			process.execPath,
			SCRIPT,
			"--root",
			root,
			"--manifest",
			join(root, "scripts/invocation-controls.json"),
		],
		{ cwd: root, stdout: "pipe", stderr: "pipe" },
	);
	const [stdout, stderr, code] = await Promise.all([
		new Response(proc.stdout).text(),
		new Response(proc.stderr).text(),
		proc.exited,
	]);
	return { code, stdout, output: `${stdout}${stderr}` };
}

/** Write a file, creating parent directories. Path is relative to the temp root. */
function put(root, relativePath, contents) {
	const absolute = join(root, relativePath);
	mkdirSync(dirname(absolute), { recursive: true });
	writeFileSync(absolute, contents);
	return absolute;
}

/**
 * Does the report contain a verdict line for `name`?
 *
 * Verdicts print in an aligned column ("WIRED   name (kind)"), so an exact
 * substring on "WIRED name" could never match. These anchor on the column
 * boundary, which is what a reader of the output actually sees.
 */
function isWired(output, name) {
	return new RegExp(`^\\s*WIRED\\s+${escapeRegExp(name)}\\b`, "m").test(output);
}

function isUnwired(output, name) {
	return new RegExp(`^\\s*UNWIRED\\s+${escapeRegExp(name)}\\b`, "m").test(output);
}

function escapeRegExp(text) {
	return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** A temp tree, removed when the test finishes. */
function fixture(files) {
	const root = mkdtempSync(join(tmpdir(), "check-invocations-"));
	for (const [path, contents] of Object.entries(files)) put(root, path, contents);
	return {
		root,
		write: (path, contents) => put(root, path, contents),
		cleanup: () => rmSync(root, { recursive: true, force: true }),
	};
}

/**
 * The files every fixture starts from: a shell gate, a workflow that runs
 * something, and a manifest. Entrypoints may only be invoked from a workflow or
 * a `scripts/*.sh`, so both exist here and each test varies one of them.
 */
function baseFiles(controls) {
	return {
		"scripts/invocation-controls.json": JSON.stringify({ controls }, null, 2),
		"scripts/thing.sh": "#!/usr/bin/env bash\necho a gate that runs\n",
		".github/workflows/ci.yml": "jobs:\n  gate:\n    steps:\n      - run: bash scripts/thing.sh\n",
	};
}

const THING = { name: "thing.sh", file: "scripts/thing.sh", kind: "entrypoint" };
const GHOST = { name: "ghost.sh", file: "scripts/ghost.sh", kind: "entrypoint" };

describe("exit codes", () => {
	test("exit 0 when every declared control has an invocation site", async () => {
		const tree = fixture({
			...baseFiles([THING, { name: "doThing", file: "scripts/lib.ts", kind: "symbol" }]),
			"scripts/lib.ts": "export function doThing(): void {}\n",
			// A real caller: the name used, not re-declared.
			"packages/app/src/caller.ts": 'import { doThing } from "../../scripts/lib.js";\ndoThing();\n',
		});
		try {
			const { code, output } = await run(tree.root);
			expect(code).toBe(0);
			expect(output).toContain("PASS");
			expect(isWired(output, "thing.sh")).toBe(true);
			expect(isWired(output, "doThing")).toBe(true);
		} finally {
			tree.cleanup();
		}
	});

	test("exit 2 naming the control and its kind when it has no invocation site", async () => {
		const tree = fixture({
			...baseFiles([GHOST]),
			"scripts/ghost.sh": "#!/usr/bin/env bash\necho nobody runs me\n",
			// baseFiles wires thing.sh, not ghost.sh.
		});
		try {
			const { code, output } = await run(tree.root);
			expect(code).toBe(2);
			expect(isUnwired(output, "ghost.sh")).toBe(true);
			expect(output).toContain("unwired: ghost.sh (entrypoint)");
		} finally {
			tree.cleanup();
		}
	});

	test("exit 3 when the manifest is missing, and it never reads as a pass", async () => {
		const tree = fixture({ "scripts/thing.sh": "#!/usr/bin/env bash\ntrue\n" });
		try {
			const { code, output } = await run(tree.root);
			expect(code).toBe(3);
			expect(output).not.toContain("PASS");
			expect(output).toContain("manifest not found");
			// A missing manifest must say so loudly rather than silently
			// classifying nothing, which is the failure this code exists for.
			expect(output).toContain("NOT a pass");
		} finally {
			tree.cleanup();
		}
	});

	test("exit 3 when the manifest is unparseable", async () => {
		const tree = fixture({
			...baseFiles([THING]),
			"scripts/invocation-controls.json": "{ this is not json",
		});
		try {
			const { code, output } = await run(tree.root);
			expect(code).toBe(3);
			expect(output).not.toContain("PASS");
			expect(output).toContain("unparseable");
		} finally {
			tree.cleanup();
		}
	});

	test("exit 3 when a control has an unknown kind", async () => {
		const tree = fixture({
			...baseFiles([{ name: "thing.sh", file: "scripts/thing.sh", kind: "gate" }]),
		});
		try {
			const { code, output } = await run(tree.root);
			expect(code).toBe(3);
			expect(output).toContain("expected entrypoint or symbol");
		} finally {
			tree.cleanup();
		}
	});

	test("exit 3 when a control is missing its file field", async () => {
		const tree = fixture({ ...baseFiles([{ name: "thing.sh", kind: "entrypoint" }]) });
		try {
			const { code, output } = await run(tree.root);
			expect(code).toBe(3);
			expect(output).toContain(".file");
		} finally {
			tree.cleanup();
		}
	});
});

describe("filter 1: package.json is a script definition, not an invocation", () => {
	test("a control named only in package.json is UNWIRED (instance #26)", async () => {
		const tree = fixture({
			...baseFiles([THING]),
			// The name is DEFINED here and run nowhere. Counting this line as
			// proof the gate runs is the exact error this filter rejects.
			// (Rewire the workflow to name thing.sh so the only hit is here.)
			".github/workflows/ci.yml": "jobs:\n  gate:\n    steps:\n      - run: bun run typecheck\n",
			"package.json": JSON.stringify({ scripts: { "gate:go": "bash scripts/thing.sh" } }, null, 2),
		});
		try {
			const { code, output } = await run(tree.root);
			expect(code).toBe(2);
			expect(isUnwired(output, "thing.sh")).toBe(true);
			expect(output).toContain("package.json script definition");
		} finally {
			tree.cleanup();
		}
	});

	test("the same control is WIRED once a workflow actually runs it", async () => {
		const tree = fixture({
			...baseFiles([THING]),
			"package.json": JSON.stringify({ scripts: { "gate:go": "bash scripts/thing.sh" } }, null, 2),
		});
		try {
			const { code, output } = await run(tree.root);
			expect(code).toBe(0);
			expect(isWired(output, "thing.sh")).toBe(true);
		} finally {
			tree.cleanup();
		}
	});

	test("a const definition in a .ts file does not rescue a package.json-only control", async () => {
		const tree = fixture({
			...baseFiles([{ name: "gateName", file: "scripts/lib.ts", kind: "symbol" }]),
			".github/workflows/ci.yml": "jobs:\n  gate:\n    steps: []\n",
			"package.json": JSON.stringify({ scripts: { gateName: "node x.js" } }, null, 2),
			"scripts/lib.ts": "export function gateName(): void {}\n",
			// A `const` line is a declaration (filter 3), not a use, so the only
			// two hits - package.json (filter 1) and this (filter 3) - are rejected.
			"scripts/other.ts": "const gateName = 3;\n",
		});
		try {
			const { code, output } = await run(tree.root);
			expect(code).toBe(2);
			expect(isUnwired(output, "gateName")).toBe(true);
			expect(output).toContain("package.json script definition");
			expect(output).toContain("definition line");
		} finally {
			tree.cleanup();
		}
	});
});

describe("filter 2: yaml hits are keys, not invocations", () => {
	test("escalates_to is UNWIRED despite eight yaml hits (instance #15 shape)", async () => {
		const tree = fixture({
			...baseFiles([{ name: "escalates_to", file: "config/board.yaml", kind: "symbol" }]),
			".github/workflows/ci.yml": "jobs:\n  gate:\n    steps: []\n",
			"config/board.yaml": Array.from(
				{ length: 8 },
				(_, i) => `  vessel_${i}:\n    escalates_to: "8EO"`,
			).join("\n"),
		});
		try {
			const { code, output } = await run(tree.root);
			expect(code).toBe(2);
			expect(isUnwired(output, "escalates_to")).toBe(true);
			// Every hit was the defining file or a yaml key; none read as a use.
			expect(output).toContain("defining file (config/board.yaml)");
		} finally {
			tree.cleanup();
		}
	});

	test("a yaml key is rejected for a symbol but the yaml file itself does not wire it", async () => {
		// The defining file is elsewhere, so the yaml hits reach filter 2 rather
		// than the defining-file exclusion. This isolates the yaml filter alone.
		const tree = fixture({
			...baseFiles([{ name: "escalates_to", file: "scripts/schema.ts", kind: "symbol" }]),
			".github/workflows/ci.yml": "jobs:\n  gate:\n    steps: []\n",
			"scripts/schema.ts": "export type Row = { escalates_to: string };\n",
			// Three hits in a second yaml file: keys, not invocations.
			"config/other.yaml": "a:\n  escalates_to: x\nb:\n  escalates_to: y\nc:\n  escalates_to: z\n",
		});
		try {
			const { code, output } = await run(tree.root);
			expect(code).toBe(2);
			expect(isUnwired(output, "escalates_to")).toBe(true);
			expect(output).toContain("yaml key, not an invocation");
		} finally {
			tree.cleanup();
		}
	});

	test("the same yaml key becomes WIRED when a .ts reads it", async () => {
		const tree = fixture({
			...baseFiles([{ name: "escalates_to", file: "config/board.yaml", kind: "symbol" }]),
			"config/board.yaml": '  vessel_0:\n    escalates_to: "8EO"\n',
			// A read, not a declaration: no definition keyword before the name.
			"scripts/route.ts": "use(row.escalates_to);\n",
		});
		try {
			const { code, output } = await run(tree.root);
			expect(code).toBe(0);
			expect(isWired(output, "escalates_to")).toBe(true);
		} finally {
			tree.cleanup();
		}
	});

	test("a read assigned to a const on the same line is still rejected by filter 3", async () => {
		// The positional rule cannot tell `const t = row.escalates_to` (a read)
		// from `const escalates_to = 1` (a declaration). It errs toward
		// reporting, which is the stated direction. This pins that behaviour so
		// it cannot be "fixed" by accident.
		const tree = fixture({
			...baseFiles([{ name: "escalates_to", file: "config/board.yaml", kind: "symbol" }]),
			"config/board.yaml": '  vessel_0:\n    escalates_to: "8EO"\n',
			"scripts/route.ts": "const target = row.escalates_to;\n",
		});
		try {
			const { code, output } = await run(tree.root);
			expect(code).toBe(2);
			expect(isUnwired(output, "escalates_to")).toBe(true);
			expect(output).toContain("definition line");
		} finally {
			tree.cleanup();
		}
	});
});

describe("filter 3: a definition line is not an invocation", () => {
	test("a symbol declared but never called is UNWIRED", async () => {
		const tree = fixture({
			...baseFiles([{ name: "doThing", file: "scripts/lib.ts", kind: "symbol" }]),
			".github/workflows/ci.yml": "jobs:\n  gate:\n    steps: []\n",
			"scripts/lib.ts": "export function doThing(): void {}\n",
			// The only other mention re-declares it on a `const` line.
			"scripts/other.ts": "const doThing = 3;\n",
		});
		try {
			const { code, output } = await run(tree.root);
			expect(code).toBe(2);
			expect(isUnwired(output, "doThing")).toBe(true);
			expect(output).toContain("definition line");
		} finally {
			tree.cleanup();
		}
	});

	test("every definition keyword is rejected", async () => {
		const declarations = [
			"export function doThing() {}",
			"function doThing() {}",
			"const doThing = 1;",
			"interface doThing {}",
			"def doThing(): pass",
		];
		for (const declaration of declarations) {
			const tree = fixture({
				...baseFiles([{ name: "doThing", file: "scripts/lib.ts", kind: "symbol" }]),
				".github/workflows/ci.yml": "jobs:\n  gate:\n    steps: []\n",
				"scripts/lib.ts": "export function unrelated(): void {}\n",
				"scripts/other.ts": `${declaration}\n`,
			});
			try {
				const { code, output } = await run(tree.root);
				expect(`${declaration} -> ${code}`).toBe(`${declaration} -> 2`);
				expect(isUnwired(output, "doThing")).toBe(true);
			} finally {
				tree.cleanup();
			}
		}
	});

	test("a call assigned to a const on the same line is rejected as a definition", async () => {
		// `const result = doThing()` IS a call, but `const` precedes the name,
		// so the positional rule rejects it. The check errs toward reporting
		// rather than toward passing; this pins the direction so it cannot be
		// changed by accident.
		const tree = fixture({
			...baseFiles([{ name: "doThing", file: "scripts/lib.ts", kind: "symbol" }]),
			".github/workflows/ci.yml": "jobs:\n  gate:\n    steps: []\n",
			"scripts/lib.ts": "export function doThing(): void {}\n",
			"scripts/caller.ts": "const result = doThing();\n",
		});
		try {
			const { code, output } = await run(tree.root);
			expect(code).toBe(2);
			expect(isUnwired(output, "doThing")).toBe(true);
			expect(output).toContain("definition line");
		} finally {
			tree.cleanup();
		}
	});

	test("a bare call on its own line counts as an invocation", async () => {
		const tree = fixture({
			...baseFiles([{ name: "doThing", file: "scripts/lib.ts", kind: "symbol" }]),
			".github/workflows/ci.yml": "jobs:\n  gate:\n    steps: []\n",
			"scripts/lib.ts": "export function doThing(): void {}\n",
			"scripts/caller.ts": "doThing();\n",
		});
		try {
			const { code, output } = await run(tree.root);
			expect(code).toBe(0);
			expect(isWired(output, "doThing")).toBe(true);
		} finally {
			tree.cleanup();
		}
	});
});

describe("prose filter: a comment mentioning a name is not an invocation", () => {
	test("a control documented in a comment only is UNWIRED", async () => {
		const tree = fixture({
			...baseFiles([GHOST]),
			".github/workflows/ci.yml": "jobs:\n  gate:\n    steps: []\n",
			"scripts/ghost.sh": "#!/usr/bin/env bash\ntrue\n",
			// The name appears, but only in a comment: text that says the name
			// is not something that runs it.
			"scripts/other.ts": "/** ghost.sh is documented but never invoked */\n",
		});
		try {
			const { code, output } = await run(tree.root);
			expect(code).toBe(2);
			expect(isUnwired(output, "ghost.sh")).toBe(true);
			expect(output).toContain("comment or prose mention");
		} finally {
			tree.cleanup();
		}
	});

	test("the same control is WIRED when a workflow also invokes it", async () => {
		const tree = fixture({
			...baseFiles([GHOST]),
			"scripts/ghost.sh": "#!/usr/bin/env bash\ntrue\n",
			"scripts/other.ts": "// mentions ghost.sh in a comment\n",
			".github/workflows/ci.yml":
				"jobs:\n  gate:\n    steps:\n      - run: bash scripts/ghost.sh\n",
		});
		try {
			const { code, output } = await run(tree.root);
			expect(code).toBe(0);
			expect(isWired(output, "ghost.sh")).toBe(true);
		} finally {
			tree.cleanup();
		}
	});
});

describe("entrypoints are invoked only from a workflow or a scripts/*.sh", () => {
	test("a workflow run line wires an entrypoint", async () => {
		const tree = fixture({
			...baseFiles([GHOST]),
			"scripts/ghost.sh": "#!/usr/bin/env bash\ntrue\n",
			".github/workflows/ci.yml":
				"jobs:\n  gate:\n    steps:\n      - run: bash scripts/ghost.sh\n",
		});
		try {
			const { code, output } = await run(tree.root);
			expect(code).toBe(0);
			expect(isWired(output, "ghost.sh")).toBe(true);
		} finally {
			tree.cleanup();
		}
	});

	test("another scripts/*.sh wiring an entrypoint wires it", async () => {
		const tree = fixture({
			...baseFiles([GHOST]),
			".github/workflows/ci.yml": "jobs:\n  gate:\n    steps: []\n",
			"scripts/ghost.sh": "#!/usr/bin/env bash\ntrue\n",
			// gate.sh lives in scripts/ and shells out to ghost.sh.
			"scripts/gate.sh": "#!/usr/bin/env bash\nbash scripts/ghost.sh\n",
		});
		try {
			const { code, output } = await run(tree.root);
			expect(code).toBe(0);
			expect(isWired(output, "ghost.sh")).toBe(true);
		} finally {
			tree.cleanup();
		}
	});

	test("a .ts file mentioning an entrypoint does NOT wire it", async () => {
		const tree = fixture({
			...baseFiles([GHOST]),
			".github/workflows/ci.yml": "jobs:\n  gate:\n    steps: []\n",
			"scripts/ghost.sh": "#!/usr/bin/env bash\ntrue\n",
			"scripts/run.ts": 'spawn("bash", ["scripts/ghost.sh"]);\n',
		});
		try {
			const { code, output } = await run(tree.root);
			expect(code).toBe(2);
			expect(isUnwired(output, "ghost.sh")).toBe(true);
			expect(output).toContain("entrypoint needs a workflow file or scripts/*.sh");
		} finally {
			tree.cleanup();
		}
	});

	test("the defining file naming itself does not count (self-exclusion)", async () => {
		const tree = fixture({
			...baseFiles([GHOST]),
			".github/workflows/ci.yml": "jobs:\n  gate:\n    steps: []\n",
			// ghost.sh names itself, but that is the defining file.
			"scripts/ghost.sh": "#!/usr/bin/env bash\necho ghost.sh\n",
		});
		try {
			const { code, output } = await run(tree.root);
			expect(code).toBe(2);
			expect(output).toContain("defining file (scripts/ghost.sh)");
		} finally {
			tree.cleanup();
		}
	});
});

describe("the check's own files are the instrument, not the subject", () => {
	test("a hit inside the check's own test file does not wire a control", async () => {
		// The real failure this encodes: escalates_to appears 8 times in
		// config/board-vessels.yaml and is read by nothing, but this check's
		// test file builds synthetic `escalates_to` yaml lines as a fixture.
		// With the test file in scope the control scored WIRED against a
		// fixture in the checker meant to catch it.
		const tree = fixture({
			...baseFiles([{ name: "escalates_to", file: "config/board.yaml", kind: "symbol" }]),
			".github/workflows/ci.yml": "jobs:\n  gate:\n    steps: []\n",
			"config/board.yaml": '  vessel_0:\n    escalates_to: "8EO"\n',
			// Stands in for the real checker's test file: names the control, but
			// as a fixture, so it is not an invocation.
			"scripts/check-invocations.test.mjs": 'const fixture = "escalates_to: 8EO";\nuse(fixture);\n',
		});
		try {
			const { code, output } = await run(tree.root);
			expect(code).toBe(2);
			expect(isUnwired(output, "escalates_to")).toBe(true);
			expect(output).toContain("this check's own source or tests");
		} finally {
			tree.cleanup();
		}
	});

	test("a hit inside the checker's own source does not wire a control", async () => {
		const tree = fixture({
			...baseFiles([{ name: "closeWorkspaceDb", file: "scripts/db.ts", kind: "symbol" }]),
			".github/workflows/ci.yml": "jobs:\n  gate:\n    steps: []\n",
			"scripts/db.ts": "export function closeWorkspaceDb(): void {}\n",
			"scripts/check-invocations.mjs":
				"// documents closeWorkspaceDb as an example\ncall(closeWorkspaceDb);\n",
		});
		try {
			const { code, output } = await run(tree.root);
			expect(code).toBe(2);
			expect(isUnwired(output, "closeWorkspaceDb")).toBe(true);
		} finally {
			tree.cleanup();
		}
	});

	test("a real caller still wires the control even with the instrument files present", async () => {
		const tree = fixture({
			...baseFiles([{ name: "closeWorkspaceDb", file: "scripts/db.ts", kind: "symbol" }]),
			".github/workflows/ci.yml": "jobs:\n  gate:\n    steps: []\n",
			"scripts/db.ts": "export function closeWorkspaceDb(): void {}\n",
			"scripts/check-invocations.mjs": "// mentions closeWorkspaceDb in a comment\n",
			// The caller that actually matters.
			"packages/app/src/shutdown.ts":
				'import { closeWorkspaceDb } from "../../db.js";\ncloseWorkspaceDb();\n',
		});
		try {
			const { code, output } = await run(tree.root);
			expect(code).toBe(0);
			expect(isWired(output, "closeWorkspaceDb")).toBe(true);
		} finally {
			tree.cleanup();
		}
	});
});

describe("aliases", () => {
	test("an alias wires a control the workflow names differently", async () => {
		const tree = fixture({
			...baseFiles([
				{ name: "gate.sh", file: "scripts/gate.sh", kind: "entrypoint", aliases: ["gate:check"] },
			]),
			"scripts/gate.sh": "#!/usr/bin/env bash\ntrue\n",
			// The workflow runs the alias and never spells the filename.
			".github/workflows/ci.yml": "jobs:\n  gate:\n    steps:\n      - run: bun run gate:check\n",
		});
		try {
			const { code, output } = await run(tree.root);
			expect(code).toBe(0);
			expect(isWired(output, "gate.sh")).toBe(true);
			// The verdict says which term matched, so an alias hit is never
			// mistaken for a hit on the control's own name.
			expect(output).toContain("via alias 'gate:check'");
		} finally {
			tree.cleanup();
		}
	});

	test("without the alias, the same tree reports UNWIRED", async () => {
		const tree = fixture({
			...baseFiles([{ name: "gate.sh", file: "scripts/gate.sh", kind: "entrypoint" }]),
			"scripts/gate.sh": "#!/usr/bin/env bash\ntrue\n",
			".github/workflows/ci.yml": "jobs:\n  gate:\n    steps:\n      - run: bun run gate:check\n",
		});
		try {
			const { code, output } = await run(tree.root);
			expect(code).toBe(2);
			expect(isUnwired(output, "gate.sh")).toBe(true);
		} finally {
			tree.cleanup();
		}
	});
});

describe("search bounds", () => {
	test("skipped directories are not searched, and the bound is printed", async () => {
		const tree = fixture({
			...baseFiles([GHOST]),
			".github/workflows/ci.yml": "jobs:\n  gate:\n    steps: []\n",
			"scripts/ghost.sh": "#!/usr/bin/env bash\ntrue\n",
			// Hits in node_modules and in a dotfile directory are both ignored.
			"node_modules/dep/run.sh": "bash scripts/ghost.sh\n",
			".8gent/cache.sh": "bash scripts/ghost.sh\n",
		});
		try {
			const { code, output } = await run(tree.root);
			expect(code).toBe(2);
			expect(isUnwired(output, "ghost.sh")).toBe(true);
			expect(output).toContain("directories never entered");
			expect(output).toContain(".8gent");
			expect(output).toContain("node_modules");
		} finally {
			tree.cleanup();
		}
	});

	test(".github/workflows IS searched even though .github is a dot directory", async () => {
		const tree = fixture({
			...baseFiles([GHOST]),
			"scripts/ghost.sh": "#!/usr/bin/env bash\ntrue\n",
			".github/workflows/ci.yml":
				"jobs:\n  gate:\n    steps:\n      - run: bash scripts/ghost.sh\n",
		});
		try {
			const { code, output } = await run(tree.root);
			expect(code).toBe(0);
			expect(isWired(output, "ghost.sh")).toBe(true);
		} finally {
			tree.cleanup();
		}
	});

	test("the manifest is never its own controls' invocation site", async () => {
		const tree = fixture({
			...baseFiles([GHOST]),
			".github/workflows/ci.yml": "jobs:\n  gate:\n    steps: []\n",
			"scripts/ghost.sh": "#!/usr/bin/env bash\ntrue\n",
		});
		try {
			// The manifest contains "ghost.sh" as a control name; that must not
			// count as an invocation of itself.
			const { code, output } = await run(tree.root);
			expect(code).toBe(2);
			expect(isUnwired(output, "ghost.sh")).toBe(true);
		} finally {
			tree.cleanup();
		}
	});
});

describe("the number travels with its limits", () => {
	test("the report states what was searched and what counts as a match", async () => {
		const tree = fixture({ ...baseFiles([GHOST]), "scripts/ghost.sh": "true\n" });
		try {
			const { output } = await run(tree.root);
			expect(output).toContain("control(s) declared");
			expect(output).toContain("files considered");
			expect(output).toContain("read as text");
			expect(output).toContain("entrypoint ->");
			expect(output).toContain("symbol     ->");
			expect(output).toContain("never counted: package.json");
		} finally {
			tree.cleanup();
		}
	});

	test("the unwired verdict prints why each hit was rejected", async () => {
		const tree = fixture({
			...baseFiles([GHOST]),
			".github/workflows/ci.yml": "jobs:\n  gate:\n    steps: []\n",
			"scripts/ghost.sh": "#!/usr/bin/env bash\ntrue\n",
			"scripts/run.ts": 'run("ghost.sh");\n',
		});
		try {
			const { output } = await run(tree.root);
			// A verdict with no explanation is a number with no limits.
			expect(output).toContain("hit(s) rejected");
			expect(output).toContain("not scripts/run.ts");
		} finally {
			tree.cleanup();
		}
	});
});

describe("the failures this check exists for", () => {
	test("a control with its own tests but no workflow reach is UNWIRED (instance #8)", async () => {
		// scripts/excluded-parse-check.test.mjs had 8 tests and 130 lines and
		// was reachable from NO bun test invocation in any workflow. Existing
		// is not wired.
		const tree = fixture({
			...baseFiles([{ name: "gate.mjs", file: "scripts/gate.mjs", kind: "entrypoint" }]),
			".github/workflows/ci.yml": "jobs:\n  gate:\n    steps: []\n",
			"scripts/gate.mjs": "console.log('gate');\n",
			// The test file exists and names the gate; no workflow or shell runs it.
			"scripts/gate.test.mjs": 'import "./gate.mjs";\ntest("x", () => {});\n',
		});
		try {
			const { code, output } = await run(tree.root);
			expect(code).toBe(2);
			expect(isUnwired(output, "gate.mjs")).toBe(true);
		} finally {
			tree.cleanup();
		}
	});

	test("wiring check-freshness and then removing the wiring is caught both ways", async () => {
		// check-freshness.sh is unwired in the real repo by deliberate choice.
		// This proves the check reports it when absent, stops reporting it when
		// a workflow runs it, and reports it again the moment that line is gone.
		const tree = fixture({
			...baseFiles([
				{ name: "check-freshness.sh", file: "scripts/check-freshness.sh", kind: "entrypoint" },
			]),
			".github/workflows/ci.yml": "jobs:\n  gate:\n    steps: []\n",
			"scripts/check-freshness.sh": "#!/usr/bin/env bash\ngit ls-remote\n",
		});
		try {
			const absent = await run(tree.root);
			expect(absent.code).toBe(2);
			expect(isUnwired(absent.output, "check-freshness.sh")).toBe(true);

			// Wire it the way a workflow would.
			tree.write(
				".github/workflows/ci.yml",
				"jobs:\n  gate:\n    steps:\n      - run: bash scripts/check-freshness.sh\n",
			);
			const wired = await run(tree.root);
			expect(wired.code).toBe(0);
			expect(isWired(wired.output, "check-freshness.sh")).toBe(true);

			// Remove that one line. The check must go back to failing.
			tree.write(".github/workflows/ci.yml", "jobs:\n  gate:\n    steps: []\n");
			const removed = await run(tree.root);
			expect(removed.code).toBe(2);
			expect(isUnwired(removed.output, "check-freshness.sh")).toBe(true);
		} finally {
			tree.cleanup();
		}
	});
});
