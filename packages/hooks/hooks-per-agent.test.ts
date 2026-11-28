/**
 * Hooks run in the calling agent's directory, not the last-built agent's (#3147).
 *
 * The hook manager is one per process (it holds the registered hooks). Before
 * this fix every Agent, every ToolExecutor and every native run_command wrote
 * its directory into that shared manager, and shell, script and YAML hooks ran
 * in whatever directory was written last. So a second agent in the process
 * moved the first agent's hooks. Now each call carries its own directory.
 *
 * Runs in a subprocess with a throwaway HOME, since registering a hook
 * persists it to ~/.8gent/hooks.json.
 */

import { afterAll, beforeAll, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "hookdirs-")));
const savedApprove = process.env.EIGHT_HEADLESS_APPROVE;
afterAll(() => {
	if (savedApprove === undefined) delete process.env.EIGHT_HEADLESS_APPROVE;
	else process.env.EIGHT_HEADLESS_APPROVE = savedApprove;
	fs.rmSync(root, { recursive: true, force: true });
});

const shellLog = path.join(root, "shell.log");
const yamlLog = path.join(root, "yaml.log");
const dirA = path.join(root, "agent-a");
const dirB = path.join(root, "agent-b");

beforeAll(() => {
	// No terminal in a test run: opt in so the scripted commands run.
	process.env.EIGHT_HEADLESS_APPROVE = "1";
	const home = path.join(root, "home");
	for (const d of [home, dirA, dirB]) fs.mkdirSync(d, { recursive: true });
	const yaml = path.join(root, "hooks.yaml");
	fs.writeFileSync(yaml, `- event: PreToolUse\n  matcher: "*"\n  command: pwd >> '${yamlLog}'\n`);

	const probe = Bun.spawnSync(
		[
			process.execPath,
			path.join(import.meta.dir, "__tests__", "fixtures", "hook-dirs-probe.ts"),
			dirA,
			dirB,
			shellLog,
		],
		{
			env: {
					...process.env,
					HOME: home,
					// os.homedir() on Windows reads USERPROFILE, not HOME, so HOME alone
					// let the fixture register its hook in the REAL ~/.8gent/hooks.json -
					// pointing at a temp dir that is deleted afterwards, which breaks every
					// later command in the user own agent.
					EIGHT_DATA_DIR: path.join(home, ".8gent"),
					EIGHT_HOOKS_YAML: yaml,
				},
			stdout: "pipe",
			stderr: "pipe",
		},
	);
	const detail = `${probe.stdout.toString()}\n${probe.stderr.toString()}`;
	if (probe.exitCode !== 0) throw new Error(`probe exited ${probe.exitCode}\n${detail}`);
});

// POSIX only: the hooks are sh commands that append to a log file.
test.skipIf(process.platform === "win32")(
	"text-tool path: A's beforeCommand hook runs in A, not in B built after it",
	() => {
		expect(fs.readFileSync(shellLog, "utf8").trim().split("\n")).toEqual([dirA, dirB]);
	},
);

// POSIX only: the hooks are sh commands that append to a log file.
test.skipIf(process.platform === "win32")(
	"native path: the PreToolUse hook A fires runs in A, not in the last-built B",
	() => {
		expect(fs.readFileSync(yamlLog, "utf8").trim()).toBe(dirA);
	},
);
