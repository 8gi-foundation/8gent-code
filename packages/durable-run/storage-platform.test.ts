/**
 * What the platform itself says about a private folder.
 *
 * The refusal "folder is writable by others" is a POSIX promise, and it is kept there: the
 * POSIX-only test that pins it still stands. On Windows the mode bits are SYNTHESISED - a
 * folder reports 0777 whatever its real permissions - so the check could not be evaluated
 * and every durable run was refused.
 *
 * So the promise is stated per platform, and this test asserts both:
 *   - POSIX: a folder others can write is REFUSED.
 *   - Windows: the same folder is KEPT, because the protection there is the inherited ACL
 *     of the user's own folder.
 *
 * This test fails on the parent commit, which is what makes it a guard.
 */
import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { preparePrivateFolder } from "./storage";

describe("the platform's own notion of a private folder", () => {
	test("a folder others can write: refused on POSIX, kept on Windows", () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "durable-platform-"));
		try {
			fs.chmodSync(dir, 0o777);
			if (process.platform === "win32") {
				expect(() => preparePrivateFolder(dir)).not.toThrow();
			} else {
				expect(() => preparePrivateFolder(dir)).toThrow(/writable by others/);
			}
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	test("a folder the platform reports as private is accepted on every platform", () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "durable-platform-ok-"));
		try {
			fs.chmodSync(dir, 0o700);
			expect(() => preparePrivateFolder(dir)).not.toThrow();
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});
});
