/**
 * The spawn_agent "shell" runtime starts its child with run_command's allowlisted
 * environment, not the daemon's (8gent-code#89 item 2, 8gent-code#68).
 *
 * Planted fake secrets sit in the parent env. The shell child runs `env` and the test
 * reduces its output to a name -> present boolean, so no value is ever asserted on or printed.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { refreshSecurityEnvForTests } from "../permissions/run-command-sandbox";
import { spawnAgentTool } from "./delegation-tools";
import { listCLIAgents, resetOrchestration, spawnCLIAgent } from "./index";

const PLANTED = {
	TELEGRAM_BOT_TOKEN: "fake-0000:planted",
	OPENROUTER_API_KEY: "sk-or-v1-planted-provider-key",
	ANTHROPIC_API_KEY: "sk-or-v1-planted-provider-key",
	ZZ_SPAWN_PASSED: "passed-on-purpose",
};
const NAMES = [...Object.keys(PLANTED), "EIGHT_SHELL_ENV_PASS", "EIGHT_SYSTEM_ONE"];
const saved = new Map(NAMES.map((k) => [k, process.env[k]]));

let dir: string;
beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "spawn-env-"));
	resetOrchestration();
	for (const k of NAMES) delete process.env[k];
	Object.assign(process.env, PLANTED);
	// System One has no judge on a test host; this test is about the environment, not the gate.
	process.env.EIGHT_SYSTEM_ONE = "0";
	refreshSecurityEnvForTests();
});
afterEach(() => {
	resetOrchestration();
	rmSync(dir, { recursive: true, force: true });
	for (const [k, v] of saved) {
		if (v === undefined) delete process.env[k];
		else process.env[k] = v;
	}
	refreshSecurityEnvForTests();
});

/** Run `env` as a spawn_agent shell child and report which names it saw. */
async function childSees(names: string[]): Promise<Record<string, boolean>> {
	const out = await spawnAgentTool(dir, "env", "shell");
	expect(out).toContain("spawned and running");
	const agent = listCLIAgents().at(-1);
	expect(agent).toBeDefined();
	const result = await (agent as NonNullable<typeof agent>).promise;
	expect(result.exitCode).toBe(0);
	const seen = new Set(
		result.stdout.split("\n").map((l) => l.slice(0, Math.max(0, l.indexOf("=")))),
	);
	return Object.fromEntries(names.map((n) => [n, seen.has(n)]));
}

describe("spawn_agent shell child environment", () => {
	test("no planted secret reaches the child", async () => {
		const seen = await childSees(Object.keys(PLANTED));
		expect(seen).toEqual({
			TELEGRAM_BOT_TOKEN: false,
			OPENROUTER_API_KEY: false,
			ANTHROPIC_API_KEY: false,
			ZZ_SPAWN_PASSED: false,
		});
	});

	test("the child keeps PATH, HOME and its agent depth", async () => {
		const seen = await childSees(["PATH", "HOME", "EIGHT_AGENT_DEPTH"]);
		expect(seen).toEqual({ PATH: true, HOME: true, EIGHT_AGENT_DEPTH: true });
	});

	test("EIGHT_SHELL_ENV_PASS passes a named variable, as it does for run_command", async () => {
		process.env.EIGHT_SHELL_ENV_PASS = "ZZ_SPAWN_PASSED";
		const seen = await childSees(["ZZ_SPAWN_PASSED", "TELEGRAM_BOT_TOKEN"]);
		expect(seen).toEqual({ ZZ_SPAWN_PASSED: true, TELEGRAM_BOT_TOKEN: false });
	});
});

describe("spawnCLIAgent shell runtime filters a caller-supplied environment (#89 item 4)", () => {
	test("a full planted env in options.env yields the allowlisted env out", async () => {
		const full = { ...process.env, ...PLANTED, EIGHT_AGENT_DEPTH: "1" } as Record<string, string>;
		const agent = spawnCLIAgent("shell", "env", { workingDirectory: dir, env: full });
		const result = await agent.promise;
		expect(result.exitCode).toBe(0);
		const seen = new Set(
			result.stdout.split("\n").map((l) => l.slice(0, Math.max(0, l.indexOf("=")))),
		);
		const names = [...Object.keys(PLANTED), "PATH", "HOME", "EIGHT_AGENT_DEPTH"];
		expect(Object.fromEntries(names.map((n) => [n, seen.has(n)]))).toEqual({
			TELEGRAM_BOT_TOKEN: false,
			OPENROUTER_API_KEY: false,
			ANTHROPIC_API_KEY: false,
			ZZ_SPAWN_PASSED: false,
			PATH: true,
			HOME: true,
			EIGHT_AGENT_DEPTH: true,
		});
	});

	test("EIGHT_SHELL_ENV_PASS from this process still passes a named variable through a full env", async () => {
		process.env.EIGHT_SHELL_ENV_PASS = "ZZ_SPAWN_PASSED";
		const full = { ...process.env, ...PLANTED } as Record<string, string>;
		const result = await spawnCLIAgent("shell", "env", { workingDirectory: dir, env: full })
			.promise;
		const seen = new Set(
			result.stdout.split("\n").map((l) => l.slice(0, Math.max(0, l.indexOf("=")))),
		);
		expect({ pass: seen.has("ZZ_SPAWN_PASSED"), token: seen.has("TELEGRAM_BOT_TOKEN") }).toEqual({
			pass: true,
			token: false,
		});
	});

	test("a pass list set only inside the caller env is ignored", async () => {
		const full = {
			...process.env,
			...PLANTED,
			EIGHT_SHELL_ENV_PASS: "TELEGRAM_BOT_TOKEN",
		} as Record<string, string>;
		const result = await spawnCLIAgent("shell", "env", { workingDirectory: dir, env: full })
			.promise;
		const seen = new Set(
			result.stdout.split("\n").map((l) => l.slice(0, Math.max(0, l.indexOf("=")))),
		);
		expect(seen.has("TELEGRAM_BOT_TOKEN")).toBe(false);
	});
});
