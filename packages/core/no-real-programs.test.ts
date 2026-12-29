/**
 * The guard of tests/preload-no-real-programs.ts goes off: a test run in which a test starts a
 * program that is not its stand-in fails, and the program itself never starts.
 */
import { afterAll, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

const root = path.resolve(import.meta.dirname, "..", "..");
const at = fs.mkdtempSync(path.join(os.tmpdir(), "no-real-programs-"));
afterAll(() => fs.rmSync(at, { recursive: true, force: true }));

const program = (dir: string, name: string) => {
	fs.mkdirSync(path.join(at, dir), { recursive: true });
	fs.writeFileSync(path.join(at, dir, name), `#!/bin/sh\necho ${dir} >> "${at}/ran"\n`, {
		mode: 0o755,
	});
};

/** One test file, run with the repo's own preloads; `person` stands for the person's programs. */
function run(body: string) {
	program("person", "claude");
	program("stand-in", "claude");
	fs.rmSync(path.join(at, "ran"), { force: true });
	const file = path.join(at, "one.test.ts");
	fs.writeFileSync(
		file,
		`import { test } from "bun:test";\nimport { spawnSync } from "node:child_process";\ntest("one", () => {\n${body}\n});\n`,
	);
	const r = spawnSync(
		process.execPath,
		["test", `--config=${path.join(root, "bunfig.toml")}`, file],
		{
			cwd: root,
			encoding: "utf8",
			env: {
				...process.env,
				PATH: [path.join(at, "person"), "/usr/bin", "/bin"].join(path.delimiter),
			},
		},
	);
	const ran = path.join(at, "ran");
	return { r, ran: fs.existsSync(ran) ? fs.readFileSync(ran, "utf8").trim() : "" };
}

test.skipIf(process.platform === "win32")(
	"a test that reaches past its stand-in fails, and the real program does not start",
	() => {
		const { r, ran } = run('\tspawnSync("claude", ["task"]);');
		expect(ran).toBe("");
		expect(r.stderr).toContain("reached for a real program instead of its stand-in: claude task");
		expect(r.status).not.toBe(0);
	},
	30_000,
);

test.skipIf(process.platform === "win32")(
	"a question about the version is answered by the stub, not by the real program",
	() => {
		const { r, ran } = run('\tspawnSync("claude", ["--version"]);');
		expect(ran).toBe("");
		expect(r.status).toBe(0);
	},
	30_000,
);

test.skipIf(process.platform === "win32")(
	"a test that brings its stand-in passes",
	() => {
		const { r, ran } = run(
			`\tspawnSync("claude", ["task"], { env: { ...process.env, PATH: ${JSON.stringify(path.join(at, "stand-in"))} + ":" + process.env.PATH } });`,
		);
		expect(ran).toBe("stand-in");
		expect(r.status).toBe(0);
	},
	30_000,
);
