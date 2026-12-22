/**
 * The availability check must prove the binary runs, not that a path resolves.
 *
 * The finding it exists for (#15): on Windows, `where` lists the extensionless
 * `#!/bin/sh` file before the `.cmd` shim, and a first-hit PATH scan hands back
 * a file `spawnSync` cannot execute. The shim also outlives its package, so
 * `claude --version` fails in PowerShell too - and nothing in the old check
 * could see that. It reported the CLI as available and the delegation failed
 * at the spawn with an opaque exit 1.
 *
 * The five cases are the five in the finding, before and after.
 */
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "bun:test";

import { checkHostCliAvailability, pickRunnable } from "./host-cli.js";

const ORIGINAL_PATH = process.env.PATH;
const ORIGINAL_FLAG = process.env.PROVIDERS_ALLOW_HOST_CLI;
const temps: string[] = [];

function tempDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "host-cli-"));
	temps.push(dir);
	return dir;
}

beforeEach(() => {
	process.env.PROVIDERS_ALLOW_HOST_CLI = "1";
});

afterEach(() => {
	process.env.PATH = ORIGINAL_PATH;
	if (ORIGINAL_FLAG === undefined) delete process.env.PROVIDERS_ALLOW_HOST_CLI;
	else process.env.PROVIDERS_ALLOW_HOST_CLI = ORIGINAL_FLAG;
	for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("the host CLI availability check", () => {
	it("says no when the opt-in flag is not set", () => {
		delete process.env.PROVIDERS_ALLOW_HOST_CLI;
		const result = checkHostCliAvailability("bun");
		expect(result.available).toBe(false);
		expect(result.reasonCode).toBe("flag");
	});

	it("says no when no binary is configured", () => {
		const result = checkHostCliAvailability("");
		expect(result.available).toBe(false);
		expect(result.reasonCode).toBe("unconfigured");
	});

	it("says no when the binary is not on PATH", () => {
		process.env.PATH = tempDir();
		const result = checkHostCliAvailability("definitely-not-here");
		expect(result.available).toBe(false);
		expect(result.reasonCode).toBe("not-on-path");
	});

	it("says no when the binary is there and does not start", () => {
		// The shim that outlived its package: the file exists, `where` finds
		// it, and the process exits non-zero.
		const dir = tempDir();
		const shim = join(dir, "claude");
		writeFileSync(shim, "#!/bin/sh\necho 'The system cannot find the path specified.' >&2\nexit 1\n");
		chmodSync(shim, 0o755);
		process.env.PATH = dir;
		const result = checkHostCliAvailability("claude");
		expect(result.available).toBe(false);
		expect(result.reasonCode).toBe("exited");
		expect(result.reason).toContain("did not start");
	});

	it("says yes when the binary runs", () => {
		const dir = tempDir();
		const bin = join(dir, "fake-cli");
		writeFileSync(bin, "#!/bin/sh\necho 'fake-cli 1.0.0'\n");
		chmodSync(bin, 0o755);
		process.env.PATH = dir;
		const result = checkHostCliAvailability("fake-cli");
		expect(result.available).toBe(true);
		expect(result.via).toBe("direct");
		expect(result.binary).toBe(bin);
	});

	it("picks a file this platform can run over one it cannot", () => {
		// On Windows the extensionless `#!/bin/sh` file is listed first by
		// `where`, and it is not a program the OS can start.
		const dir = tempDir();
		const script = join(dir, "thing");
		writeFileSync(script, "#!/bin/sh\n");
		chmodSync(script, 0o755);
		const dir2 = tempDir();
		const exe = join(dir2, "thing.exe");
		writeFileSync(exe, "");
		process.env.PATH = `${dir}${process.platform === "win32" ? ";" : ":"}${dir2}`;
		const picked = pickRunnable("thing");
		expect(picked).not.toBeNull();
		if (process.platform === "win32") {
			expect(picked?.path).toBe(exe);
			expect(picked?.via).toBe("direct");
		} else {
			expect(picked?.path).toBe(script);
		}
	});

	it("does not report a file it cannot execute as a binary", () => {
		const dir = tempDir();
		const notExec = join(dir, "locked");
		writeFileSync(notExec, "#!/bin/sh\n");
		chmodSync(notExec, 0o644);
		process.env.PATH = dir;
		const result = checkHostCliAvailability("locked");
		expect(result.available).toBe(false);
		const code = result.reasonCode;
		expect(code).toBeDefined();
		expect(["not-executable", "not-on-path"]).toContain(code as string);
	});
});
