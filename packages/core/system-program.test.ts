/**
 * #82: programs 8gent starts itself come from the system's folders, never from PATH.
 * The shadows are scripts in a temp folder put first on this process's PATH.
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { rmRetry } from "../../tests/rm-retry";
import { gateFilesFor, runCompatPreToolUse } from "../hooks/compat-hooks";
import { HookManager } from "../hooks/index";
import { MacKeychainBackend } from "../secrets/key-vault";
import { type PosixShell, shellInvocation, spawnShell } from "./shell";
import { SYSTEM_PROGRAM_DIRS, systemProgram } from "./system-program";

/** Every place that starts one of these by bare name, alone or at the head of a command line, in code that ships. */
function bareStarts(): string[] {
	const root = path.join(import.meta.dir, "..", "..");
	const start =
		/\b(?:spawn\w*|exec|execSync|execFile\w*|Bun\.spawn(?:Sync)?|run|runSync)\(\s*\[?\s*["'`](?:sh|bash|ps|security)(?=["'`\s])/g;
	const found: string[] = [];
	for (const top of ["packages", "apps", "bin"])
		for (const rel of new Bun.Glob("**/*.{ts,tsx,js,mjs}").scanSync(path.join(root, top))) {
			if (
				/(^|\/)(node_modules|dist|__tests__|tests?|fixtures)\/|\.(test|harness|d)\.|testkit/.test(
					rel,
				)
			)
				continue;
			const text = fs.readFileSync(path.join(root, top, rel), "utf8");
			for (const m of text.matchAll(start)) found.push(`${top}/${rel}: ${m[0]}`);
		}
	return found;
}

const NAMES = ["sh", "bash", "ps", "security", "python3", "ruby"];
const posix = process.platform !== "win32";
let base: string;
let ran: string;
const savedPath = process.env.PATH;

beforeAll(() => {
	// Never against a real home: the suite's preload gives every test a temp one (#3240).
	const tmp = fs.realpathSync(os.tmpdir());
	if (!fs.realpathSync(process.env.HOME ?? "/").startsWith(tmp + path.sep))
		throw new Error("refusing to run: HOME is not a temp folder");
	base = fs.realpathSync(fs.mkdtempSync(path.join(tmp, "sysprog-")));
	ran = path.join(base, "ran");
	fs.mkdirSync(path.join(base, "bin"));
	for (const n of NAMES)
		fs.writeFileSync(path.join(base, "bin", n), `#!/bin/sh\necho ${n} >> '${ran}'\nexit 0\n`, {
			mode: 0o755,
		});
	process.env.PATH = `${path.join(base, "bin")}${path.delimiter}${savedPath}`;
});
afterAll(() => {
	if (savedPath === undefined) Reflect.deleteProperty(process.env, "PATH");
	else process.env.PATH = savedPath;
	rmRetry(base);
});

const shadowsRun = () => (fs.existsSync(ran) ? fs.readFileSync(ran, "utf8") : "");

describe("systemProgram", () => {
	test("finds the first system folder that has the program", () => {
		expect(systemProgram("sh", (p) => p === "/bin/sh")).toBe("/bin/sh");
		const nix = "/run/current-system/sw/bin/bash";
		expect(systemProgram("bash", (p) => p === nix)).toBe(nix);
		const termux = "/data/data/com.termux/files/usr/bin/sh";
		expect(systemProgram("sh", (p) => p === termux)).toBe(termux);
	});

	test("found nowhere: an absolute path that does not exist, never the bare name", () => {
		expect(systemProgram("sh", () => false)).toBe("/bin/sh");
	});

	test("no folder in the list is one a person installs into", () => {
		for (const d of ["/usr/local/bin", "/opt/homebrew/bin"])
			expect(SYSTEM_PROGRAM_DIRS as readonly string[]).not.toContain(d);
	});
});

test("no shipped code starts one of these by its bare name", () => {
	expect(bareStarts()).toEqual([]);
}, 60_000);

describe.skipIf(!posix)("with a fake of each program first on PATH", () => {
	test("control: a bare name does run the fake", () => {
		Bun.spawnSync(["sh", "-c", "exit 1"], { env: process.env });
		expect(shadowsRun()).toBe("sh\n");
		fs.rmSync(ran);
	});

	test("the shell helper runs the system shell, also when a caller names bash", async () => {
		for (const p of [undefined, ["bash", "-c"]] as (PosixShell | undefined)[]) {
			const proc = spawnShell("exit 7", { posix: p });
			expect(await new Promise<number | null>((r) => proc.on("close", (code) => r(code)))).toBe(7);
			expect(shellInvocation("x", { posix: p, platform: "linux" }).file).toMatch(/^\//);
		}
		expect(shadowsRun()).toBe("");
	});

	test("a safety gate that refuses still refuses", async () => {
		const verdict = await runCompatPreToolUse(
			{ PreToolUse: [{ hooks: [{ command: "echo no >&2; exit 2" }] }] },
			{ tool: "run_command", args: { command: "ls" }, workingDirectory: base },
			gateFilesFor(path.join(base, "data")),
		);
		expect(verdict).toEqual({ blocked: true, reason: "no" });
		expect(shadowsRun()).toBe("");
	});

	test("a script hook runs its own script, whatever its kind", async () => {
		const manager = new HookManager(path.join(base, "hooks.json"));
		for (const [ext, text] of [
			[".sh", "echo real; exit 3"],
			[".run", "echo real; exit 3"],
			[".py", "import sys; sys.exit(3)"],
			[".rb", "exit 3"],
		] as const) {
			const scriptPath = path.join(base, `hook${ext}`);
			fs.writeFileSync(scriptPath, text);
			const r = await manager.executeHook(
				{
					id: ext,
					name: ext,
					type: "PreToolUse" as never,
					enabled: true,
					mode: "script",
					scriptPath,
				},
				{ sessionId: "s", workingDirectory: base } as never,
			);
			// Exit 3 from the script itself, or no interpreter on this machine: never a quiet pass.
			expect({ ext, success: r.success }).toEqual({ ext, success: false });
		}
		expect(shadowsRun()).toBe("");
	});

	test("the keychain is asked through the system's own program", () => {
		const asked: string[] = [];
		const keychain = new MacKeychainBackend((cmd) => {
			asked.push(cmd);
			return { ok: false, stdout: "" };
		});
		keychain.available();
		keychain.get("x");
		keychain.list();
		expect(new Set(asked)).toEqual(new Set([systemProgram("security")]));
	});
});
