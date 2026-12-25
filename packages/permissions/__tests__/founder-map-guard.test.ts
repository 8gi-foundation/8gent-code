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
import { preSpawnRefusal } from "../pre-spawn-backstops";
import {
	buildRunCommandProfile,
	protectedRunCommandPaths,
	refreshSecurityEnvForTests,
} from "../run-command-sandbox";

const saved = {
	HOME: process.env.HOME,
	EIGHT_FAKE_HOME: process.env.EIGHT_FAKE_HOME,
	EIGHT_ME_DIR: process.env.EIGHT_ME_DIR,
	EIGHT_DATA_DIR: process.env.EIGHT_DATA_DIR,
	EIGHT_HOME: process.env.EIGHT_HOME,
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
delete process.env.EIGHT_DATA_DIR;
delete process.env.EIGHT_HOME;
refreshSecurityEnvForTests();

afterAll(() => {
	for (const [k, v] of Object.entries(saved)) {
		if (v === undefined) delete process.env[k];
		else process.env[k] = v;
	}
	refreshSecurityEnvForTests();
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

// 8SO F1 on #83: run_command reached the map with no check at all.
describe("run_command: the founder's map is not the shell's to write", () => {
	const refused = (c: string, cwd = base) => preSpawnRefusal(c, cwd) !== null;

	test("the 8SO probes are refused before any card", () => {
		fs.writeFileSync(path.join(base, "a.md"), "x\n");
		for (const c of [
			"echo 'x' > ~/.8gent/me/customer.md",
			"printf '{}' >> ~/.8gent/me/history.jsonl",
			"cp /tmp/a.md ~/.8gent/me/customer.md",
			`cp ${path.join(base, "a.md")} ${ME}/`,
			"cd ~/.8gent/me && echo x > customer.md",
			"rm ~/.8gent/me/ME.md",
			"mv ~/.8gent/me/proposed/customer.md ~/.8gent/me/customer.md",
			"echo x > ~/.8gent/me/proposed/../customer.md",
			"sed -i '' s/a/b/ $HOME/.8gent/me/customer.md",
			"python3 -c \"open('/x/.8gent/me/customer.md','w')\"",
		])
			expect({ c, refused: refused(c) }).toEqual({ c, refused: true });
	});

	test("proposed/ and reads stay open", () => {
		for (const c of [
			"echo x > ~/.8gent/me/proposed/customer.md",
			"cat ~/.8gent/me/customer.md",
			"grep -r client ~/.8gent/me",
			"ls ~/.8gent/memory",
		])
			expect({ c, refused: refused(c) }).toEqual({ c, refused: false });
	});

	test("a relocated map (EIGHT_ME_DIR) is refused the same way", () => {
		process.env.EIGHT_ME_DIR = ELSEWHERE;
		try {
			expect(refused(`echo x > ${ELSEWHERE}/customer.md`)).toBe(true);
			expect(refused(`echo x > ${ELSEWHERE}/proposed/customer.md`)).toBe(false);
		} finally {
			delete process.env.EIGHT_ME_DIR;
		}
	});

	test("the run_command sandbox denies writes to the map folder (and EIGHT_ME_DIR)", () => {
		const dot = path.join(HOME, ".8gent");
		expect(protectedRunCommandPaths().dirs).toContain(path.join(dot, "me"));
		expect(buildRunCommandProfile()).toContain(`(subpath "${path.join(dot, "me")}")`);
		process.env.EIGHT_ME_DIR = ELSEWHERE;
		try {
			expect(protectedRunCommandPaths().dirs).toContain(ELSEWHERE);
		} finally {
			delete process.env.EIGHT_ME_DIR;
		}
	});
});
