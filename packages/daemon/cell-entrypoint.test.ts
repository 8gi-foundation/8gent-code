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

function run(
	env: Record<string, string>,
	argv: string[] = ["/bin/bash", ENTRYPOINT],
): { code: number; ran: string; out: string } {
	const bin = mkdtempSync(join(tmpdir(), "cell-ep-"));
	try {
		const record = join(bin, "ran.txt");
		writeFileSync(join(bin, "bun"), `#!/bin/sh\necho "$@" > "${record}"\n`);
		chmodSync(join(bin, "bun"), 0o755);
		const p = Bun.spawnSync(argv, {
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
	/**
	 * The image's own start command, as the container runtime would run it: the
	 * last exec-form CMD in the Dockerfile, with /app (the image's copy of the
	 * repo) mapped to this checkout. What it starts is the observable, not its text.
	 */
	function imageCmd(): string[] {
		const docker = readFileSync(join(ROOT, "Dockerfile"), "utf8");
		const cmds = [...docker.matchAll(/^CMD\s+(\[.*\])\s*$/gm)];
		const last = cmds.at(-1);
		if (!last) throw new Error("the Dockerfile has no exec-form CMD");
		const argv = JSON.parse(last[1]) as string[];
		return argv.map((a) => (a.startsWith("/app/") ? join(ROOT, a.slice(5)) : a));
	}

	test("the image's CMD, run with no CELL_MODE, starts the board vessel", () => {
		const r = run({ BOARD_MEMBER_CODE: "8EO" }, imageCmd());
		expect(r.code).toBe(0);
		expect(r.ran).toBe("run packages/board-vessel/vessel.ts");
	});

	test("the image's CMD, run with CELL_MODE=founder, starts the founder cell", () => {
		const r = run({ CELL_MODE: "founder", CELL_TENANT: "acme" }, imageCmd());
		expect(r.code).toBe(0);
		expect(r.ran).toBe("run packages/daemon/cell.ts");
	});

	test("no CELL_MODE: the board vessel daemon, unchanged", () => {
		const r = run({ BOARD_MEMBER_CODE: "8EO" });
		expect(r.code).toBe(0);
		expect(r.ran).toBe("run packages/board-vessel/vessel.ts");
	});

	test("CELL_MODE=founder: the founder cell, never the board vessel", () => {
		const r = run({ CELL_MODE: "founder", CELL_TENANT: "acme", USAGE_KEY: "a".repeat(64) });
		expect(r.code).toBe(0);
		expect(r.ran).toBe("run packages/daemon/cell.ts");
		expect(r.out).not.toContain("board-vessel] Starting");
		expect(r.out).not.toContain("a".repeat(64));
	});

	test("an unknown CELL_MODE refuses to start rather than run the board", () => {
		const r = run({ CELL_MODE: "boardroom" });
		expect(r.code).not.toBe(0);
		expect(r.ran).toBe("");
	});
});

describe("founder cell start command (cell.ts)", () => {
	function start(env: Record<string, string>) {
		const p = Bun.spawnSync([process.execPath, "run", "packages/daemon/cell.ts"], {
			cwd: ROOT,
			env: {
				PATH: process.env.PATH ?? "",
				CELL_MODE: "founder",
				CELL_TENANT: "acme",
				CELL_MODEL_URL: "http://127.0.0.1:9",
				CELL_DAILY_TOKEN_CAP: "1000",
				CELL_DATA_DIR: join(tmpdir(), "cell-never-started"),
				...env,
			},
			// A cell that wrongly starts is killed, not left running.
			timeout: 4_000,
		});
		return { code: p.exitCode ?? -1, out: `${p.stdout}${p.stderr}` };
	}

	test("the root usage secret in the env refuses to start, and is never printed", () => {
		const root = "root-usage-secret-must-never-be-echoed-0123456789";
		const r = start({ USAGE_SECRET: root });
		expect(r.code).toBe(1);
		expect(r.out.trim()).toBe("[cell] refusing to start: root usage secret present");
		expect(r.out).not.toContain(root);
	});

	test("the meter on with no rate refuses to start", () => {
		const r = start({ USAGE_URL: "http://127.0.0.1:9", USAGE_KEY: "a".repeat(64) });
		expect(r.code).toBe(1);
		expect(r.out).toContain("[cell] refusing to start: CELL_CENTS_PER_MTOK");
		expect(r.out).not.toContain("a".repeat(64));
	});
});
