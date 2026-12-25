/**
 * The program is packed as the release packs it, and then started. A file that does not parse, or an
 * import of a name that is not there, fails the packing: every lazily loaded file is in it too.
 * `--version` from the source tree is no such proof, because it answers before most files load.
 */
import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import pkg from "../../package.json";

const root = resolve(import.meta.dir, "../..");

test("the packed program starts and says its version", () => {
	const dir = mkdtempSync(join(tmpdir(), "packed-start-"));
	const run = (...args: string[]) => {
		const r = Bun.spawnSync([process.execPath, ...args], {
			cwd: root,
			env: { ...process.env, HOME: dir },
		});
		return { code: r.exitCode, text: `${r.stdout}${r.stderr}` };
	};
	try {
		const packed = run("scripts/build-bundles.ts", "--out", join(dir, "dist"));
		expect(packed.code, packed.text).toBe(0);
		const started = run(join(dir, "dist", "cli.js"), "--version");
		expect(started.code, started.text).toBe(0);
		expect(started.text).toContain(pkg.version);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}, 120_000);
