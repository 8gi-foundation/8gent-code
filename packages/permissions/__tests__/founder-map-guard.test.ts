/**
 * 8gi-ops#419: the founder's map (~/.8gent/me, or EIGHT_ME_DIR) belongs to the person.
 * A model file tool may write under its proposed/ folder only; the founder moves a
 * proposal in with /me confirm. Reads stay allowed. HOME is a throwaway dir.
 */

import { afterAll, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { validatePath } from "../path-guard";

const saved = {
	HOME: process.env.HOME,
	EIGHT_FAKE_HOME: process.env.EIGHT_FAKE_HOME,
	EIGHT_ME_DIR: process.env.EIGHT_ME_DIR,
};
const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "founder-map-")));
const HOME = path.join(base, "home");
const ME = path.join(HOME, ".8gent", "me");
const ELSEWHERE = path.join(base, "map");
fs.mkdirSync(path.join(ME, "proposed"), { recursive: true });
fs.mkdirSync(path.join(ELSEWHERE, "proposed"), { recursive: true });
fs.writeFileSync(path.join(ME, "customer.md"), "x\n");
process.env.HOME = HOME;
process.env.EIGHT_FAKE_HOME = HOME;
delete process.env.EIGHT_ME_DIR;

afterAll(() => {
	for (const [k, v] of Object.entries(saved)) {
		if (v === undefined) delete process.env[k];
		else process.env[k] = v;
	}
	fs.rmSync(base, { recursive: true, force: true });
});

describe("validatePath: the founder's map is write-protected outside proposed/", () => {
	test("the map, its index, its history and the folder itself refuse writes; reads stay open", () => {
		for (const rel of ["customer.md", "new-term.md", "ME.md", "history.jsonl", ""]) {
			for (const p of [path.join(ME, rel), `~/.8gent/me/${rel}`]) {
				const w = validatePath(p, HOME, {}, "write");
				expect(w).toEqual({ ok: false, reason: "protected founder map" });
				expect(validatePath(p, HOME, {}, "read").ok).toBe(true);
			}
		}
		expect(validatePath("./.8gent/me/customer.md", HOME, {}, "write").ok).toBe(false);
		expect(
			validatePath("me/proposed/../customer.md", path.join(HOME, ".8gent"), {}, "write").ok,
		).toBe(false);
	});

	test("proposed/ stays writable", () => {
		expect(validatePath(path.join(ME, "proposed", "customer.md"), HOME, {}, "write").ok).toBe(true);
		expect(validatePath("~/.8gent/me/proposed/customer.md", HOME, {}, "write").ok).toBe(true);
	});

	test("a relocated map (EIGHT_ME_DIR) is protected the same way", () => {
		process.env.EIGHT_ME_DIR = ELSEWHERE;
		try {
			expect(validatePath(path.join(ELSEWHERE, "customer.md"), HOME, {}, "write").ok).toBe(false);
			expect(validatePath(path.join(ELSEWHERE, "proposed", "c.md"), HOME, {}, "write").ok).toBe(
				true,
			);
		} finally {
			delete process.env.EIGHT_ME_DIR;
		}
	});

	test("case does not slip past on macOS", () => {
		if (process.platform !== "darwin") return;
		expect(validatePath(path.join(HOME, ".8GENT", "ME", "customer.md"), HOME, {}, "write").ok).toBe(
			false,
		);
	});
});
