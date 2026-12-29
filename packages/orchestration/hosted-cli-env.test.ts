/**
 * The hosted CLI runtime starts its child with a named list, not this process's environment
 * (8gent-code#89 item 3). A stand-in program with the same name is the only one on PATH and
 * prints its environment; nothing real is started and nothing leaves the machine. Only names
 * are compared, never values.
 */

import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { HOSTED_CLI_ENV_NAMES, resetCLIAgents, spawnCLIAgent } from "./universal-spawner";

const NOT_ITS_BUSINESS = [
	"TELEGRAM_BOT_TOKEN",
	"OPENROUTER_API_KEY",
	"OPENAI_API_KEY",
	"GH_TOKEN",
	"AWS_SECRET_ACCESS_KEY",
	"SSH_AUTH_SOCK",
	"NODE_OPTIONS",
	"ZZ_HOSTED_CALLER",
];
const NAMES = [...HOSTED_CLI_ENV_NAMES, ...NOT_ITS_BUSINESS, "PATH", "EIGHT_SHELL_ENV_PASS"];
const saved = new Map([...NAMES, "EIGHT_UNATTENDED"].map((k) => [k, process.env[k]]));

let dir: string;
let bin: string;
beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "hosted-env-"));
	// Beside the folder it works in: a program inside that one is never started.
	bin = mkdtempSync(join(tmpdir(), "hosted-bin-"));
	writeFileSync(join(bin, "claude"), "#!/bin/sh\nexec /usr/bin/env\n", { mode: 0o755 });
	for (const k of [...HOSTED_CLI_ENV_NAMES, ...NOT_ITS_BUSINESS]) process.env[k] = "planted";
	// A value NODE_OPTIONS accepts, so nothing started from this test trips over it.
	process.env.NODE_OPTIONS = "--no-warnings";
	process.env.PATH = [bin, "/usr/bin", "/bin"].join(delimiter);
	Reflect.deleteProperty(process.env, "EIGHT_SHELL_ENV_PASS");
});
afterEach(() => {
	resetCLIAgents();
	rmSync(dir, { recursive: true, force: true });
	rmSync(bin, { recursive: true, force: true });
	for (const [k, v] of saved) {
		if (v === undefined) Reflect.deleteProperty(process.env, k);
		else process.env[k] = v;
	}
});

/** Start the stand-in and return what it saw. */
async function child(env?: Record<string, string>): Promise<Map<string, string>> {
	const r = await spawnCLIAgent("claude", "task", { workingDirectory: dir, env }).promise;
	expect(r.exitCode).toBe(0);
	return new Map(
		r.stdout.split("\n").map((l) => {
			const at = Math.max(0, l.indexOf("="));
			return [l.slice(0, at), l.slice(at + 1)] as const;
		}),
	);
}

const posix = process.platform !== "win32";

test.if(posix)("it gets what it needs to run and sign in", async () => {
	const seen = await child();
	const wanted = ["PATH", "HOME", ...HOSTED_CLI_ENV_NAMES];
	expect(wanted.filter((n) => !seen.has(n))).toEqual([]);
});

test.if(posix)("it gets no other secret, even from its caller", async () => {
	const seen = await child({ ZZ_HOSTED_CALLER: "x", TELEGRAM_BOT_TOKEN: "x" });
	expect(NOT_ITS_BUSINESS.filter((n) => seen.has(n))).toEqual([]);
});

test.if(posix)("the caller's depth wins over this process's", async () => {
	expect((await child({ EIGHT_AGENT_DEPTH: "3" })).get("EIGHT_AGENT_DEPTH")).toBe("3");
});

test.if(posix)("it is told that nobody is present", async () => {
	process.env.EIGHT_UNATTENDED = "1";
	expect((await child()).get("EIGHT_UNATTENDED")).toBe("1");
});

test.if(posix)("a person can name one more in EIGHT_SHELL_ENV_PASS", async () => {
	process.env.EIGHT_SHELL_ENV_PASS = "AWS_SECRET_ACCESS_KEY";
	const seen = await child();
	expect([seen.has("AWS_SECRET_ACCESS_KEY"), seen.has("TELEGRAM_BOT_TOKEN")]).toEqual([
		true,
		false,
	]);
});
