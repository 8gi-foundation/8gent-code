/**
 * Commands the model runs never see the daemon's secrets (8gent-code#68).
 *
 * Native run_command bound the whole process environment to its shell, and the
 * git/gh argv tools spawned with `{ ...process.env }`, so TELEGRAM_BOT_TOKEN and
 * every provider key the daemon held reached any command the model ran. Both now
 * build the child env from the allowlist in eight/harness/child-env.ts, the same
 * one the tool executor's run_command already uses.
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fakeExecutable } from "../../tests/fake-exe";
import { getPermissionManager, resetPermissionManager } from "../permissions";
import { refreshSecurityEnvForTests } from "../permissions/run-command-sandbox";

const TOKEN = "fake-0000:planted";
const PROVIDER_KEY = "sk-or-v1-planted-provider-key";
const PLANTED: Record<string, string> = {
	TELEGRAM_BOT_TOKEN: TOKEN,
	OPENROUTER_API_KEY: PROVIDER_KEY,
	ANTHROPIC_API_KEY: PROVIDER_KEY,
};

const scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "run-command-env-")));
const work = path.join(scratch, "project");
const NAMES = [
	...Object.keys(PLANTED),
	"PATH",
	"EIGHT_DATA_DIR",
	"EIGHT_FAKE_HOME",
	"EIGHT_SYSTEM_ONE",
	"EIGHT_HEADLESS_APPROVE",
	"EIGHT_DECIDE_OLLAMA_HOST",
	"OLLAMA_HOST",
];
const saved = new Map(NAMES.map((k) => [k, process.env[k]]));

type Exec = (input: unknown, options: unknown) => Promise<string>;
let call: (name: string, input?: Record<string, unknown>) => Promise<string>;

beforeAll(async () => {
	fs.mkdirSync(work, { recursive: true });
	fs.mkdirSync(path.join(scratch, "home"), { recursive: true });
	Object.assign(process.env, PLANTED);
	process.env.EIGHT_DATA_DIR = path.join(scratch, "data");
	process.env.EIGHT_FAKE_HOME = path.join(scratch, "home");
	process.env.EIGHT_SYSTEM_ONE = "0";
	process.env.EIGHT_HEADLESS_APPROVE = "1";
	process.env.EIGHT_DECIDE_OLLAMA_HOST = "http://127.0.0.1:9";
	process.env.OLLAMA_HOST = "http://127.0.0.1:9";
	refreshSecurityEnvForTests();

	// A stand-in git and gh that print the environment they were started with.
	const bin = path.join(scratch, "bin");
	fs.mkdirSync(bin);
	const printEnv = `for (const [k, v] of Object.entries(process.env)) console.log(k + "=" + v);\n`;
	// The tools read the repository's settings with git first, so everything but status is real git.
	const real = JSON.stringify(Bun.which("git"));
	fakeExecutable(
		bin,
		"git",
		`if (process.argv.includes("status")) { ${printEnv} } else {
	const r = require("node:child_process").spawnSync(${real}, process.argv.slice(2), { stdio: "inherit" });
	process.exit(r.status ?? 1);
}\n`,
	);
	fakeExecutable(bin, "gh", printEnv);
	process.env.PATH = `${bin}${path.delimiter}${saved.get("PATH")}`;

	resetPermissionManager();
	const pm = getPermissionManager();
	pm.enableInfiniteMode();
	pm.requestPermission = async () => true;

	const ai = await import("./tools");
	ai.setToolContext({ workingDirectory: work });
	const tools = ai.agentTools as unknown as Record<string, { execute: Exec }>;
	call = (name, input = {}) => tools[name].execute(input, { toolCallId: "t", messages: [] });
});

afterAll(() => {
	resetPermissionManager();
	for (const [k, v] of saved) {
		if (v === undefined) Reflect.deleteProperty(process.env, k);
		else process.env[k] = v;
	}
	refreshSecurityEnvForTests();
	fs.rmSync(scratch, { recursive: true, force: true });
});

/** The child really ran and printed its env, and no planted secret is in it. */
function expectNoSecret(out: string) {
	expect(out).toContain("PATH=");
	// Only the offending lines are reported, never the whole environment.
	const leaked = out
		.split("\n")
		.filter(
			(l) =>
				Object.keys(PLANTED).some((n) => l.startsWith(`${n}=`)) ||
				l.includes(TOKEN) ||
				l.includes(PROVIDER_KEY),
		);
	expect(leaked).toEqual([]);
}

describe("a command the model runs cannot read the daemon's secrets (#68)", () => {
	test("run_command: `env` lists no secret", async () => {
		expectNoSecret(await call("run_command", { command: "env" }));
	});

	test("git argv tools: git's environment holds no secret", async () => {
		expectNoSecret(await call("git_status"));
	});

	// gh takes its own allowlist (GH_ENV_NAMES), so it needs its own case. GH_TOKEN
	// reaches gh on purpose and is not in the planted set.
	test("gh argv tools: gh's environment holds no secret", async () => {
		expectNoSecret(await call("gh_pr_list"));
	});
});
