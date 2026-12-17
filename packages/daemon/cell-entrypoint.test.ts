/**
 * 8gi-ops#95: the image's one start command picks the mode by env. With no
 * CELL_MODE it is the board vessel, exactly as before; CELL_MODE=founder runs
 * the founder cell. A stand-in `bun` on PATH records what would have run.
 */

import { describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { removeDir } from "../../tests/temp-dirs";

const ROOT = resolve(import.meta.dir, "../..");
const ENTRYPOINT = join(ROOT, "scripts/board-vessel/entrypoint.sh");

function run(env: Record<string, string>): { code: number; ran: string; out: string } {
	const bin = mkdtempSync(join(tmpdir(), "cell-ep-"));
	try {
		const record = join(bin, "ran.txt");
		writeFileSync(join(bin, "bun"), `#!/bin/sh\necho "$@" > "${record}"\n`);
		chmodSync(join(bin, "bun"), 0o755);
		const p = Bun.spawnSync(["/bin/bash", ENTRYPOINT], {
			cwd: ROOT,
			env: { PATH: `${bin}:/usr/bin:/bin`, ...env },
		});
		let ran = "";
		try {
			ran = readFileSync(record, "utf8").trim();
		} catch {}
		return { code: p.exitCode ?? -1, ran, out: `${p.stdout}${p.stderr}` };
	} finally {
		removeDir(bin);
	}
}

describe("image start command", () => {
	test("the Dockerfile still starts the board vessel entrypoint", () => {
		const docker = readFileSync(join(ROOT, "Dockerfile"), "utf8");
		expect(docker).toContain('CMD ["/bin/sh", "/app/scripts/board-vessel/entrypoint.sh"]');
	});

	test("no CELL_MODE: the board vessel daemon, unchanged", () => {
		const r = run({ BOARD_MEMBER_CODE: "8EO" });
		expect(r.code).toBe(0);
		expect(r.ran).toBe("run packages/board-vessel/vessel.ts");
	});

	test("CELL_MODE=founder: the founder cell, never the board vessel", () => {
		const r = run({ CELL_MODE: "founder", CELL_TENANT: "acme", USAGE_SECRET: "x".repeat(40) });
		expect(r.code).toBe(0);
		expect(r.ran).toBe("run packages/daemon/cell.ts");
		expect(r.out).not.toContain("board-vessel] Starting");
		expect(r.out).not.toContain("x".repeat(40));
	});

	test("an unknown CELL_MODE refuses to start rather than run the board", () => {
		const r = run({ CELL_MODE: "boardroom" });
		expect(r.code).not.toBe(0);
		expect(r.ran).toBe("");
	});
});
