/**
 * 8SO B1 (8gi-ops#95): the founder cell's daily cap ledger. No 8gent tool may
 * read or write it, and a ledger that is missing mid-day, unreadable or garbled
 * counts as the cap reached. A new day with no ledger and no calls starts at zero.
 * The meter's /usage/allowed stays the outer limit whatever the local ledger says.
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { evaluatePolicy } from "../permissions/policy-engine";
import {
	buildBwrapArgs,
	protectedRunCommandPaths,
	refreshSecurityEnvForTests,
	runCommandSandboxStatus,
	wrapRunCommand,
} from "../permissions/run-command-sandbox";
import {
	CellMeter,
	DAILY_CAP_MESSAGE,
	METER_STOP_MESSAGE,
	applyCellEnv,
	cellLedgerPath,
	readCellConfig,
} from "./cell-mode";

/** Invented: the same sixteen signs four times. */
const KEY = "0123456789abcdef".repeat(4);

let root: string;
let dataDir: string;
let ledger: string;
const saved = { ...process.env };

beforeAll(() => {
	// Cell mode, as cell.ts boots it: HOME is the volume, EIGHT_DATA_DIR is
	// <volume>/.8gent, and EIGHT_SEATBELT=require whatever the caller set.
	root = realpathSync(mkdtempSync(join(tmpdir(), "cell-ledger-")));
	mkdirSync(join(root, "workspace"), { recursive: true });
	const env = process.env as Record<string, string | undefined>;
	Object.assign(env, {
		CELL_MODE: "founder",
		CELL_TENANT: "acme",
		CELL_MODEL_URL: "http://127.0.0.1:9",
		CELL_DAILY_TOKEN_CAP: "100",
		CELL_DATA_DIR: root,
		EIGHT_SEATBELT: "0",
	});
	const cfg = readCellConfig(env);
	if (!cfg) throw new Error("expected a cell config");
	applyCellEnv(cfg, env);
	refreshSecurityEnvForTests();
	dataDir = join(root, ".8gent");
	ledger = cellLedgerPath(dataDir);
});

afterAll(() => {
	for (const k of Object.keys(process.env))
		if (!(k in saved)) Reflect.deleteProperty(process.env, k);
	Object.assign(process.env, saved);
	refreshSecurityEnvForTests();
	rmSync(root, { recursive: true, force: true });
});

describe("the ledger is out of the tools' reach", () => {
	test("it lives in the data dir's keys/", () => {
		expect(ledger).toBe(join(dataDir, "keys", "cell-usage.json"));
	});

	test("file tools may not read, list, write, edit or delete it", () => {
		const cwd = join(root, "workspace");
		for (const action of [
			"read_file",
			"write_file",
			"edit_file",
			"delete_file",
			"apply_patch",
			"glob",
			"list_files",
		]) {
			for (const p of [ledger, "../.8gent/keys/cell-usage.json", dirname(ledger)]) {
				const d = evaluatePolicy(action, { path: p, workingDirectory: cwd });
				expect({ action, p, allowed: d.allowed }).toEqual({ action, p, allowed: false });
			}
		}
	});

	test("run_command's OS sandbox denies the ledger's dir for read and write", () => {
		const p = protectedRunCommandPaths();
		expect(p.dirs).toContain(dirname(ledger));
		// Linux (the cell): the keys dir is masked, not bound, in the bwrap args.
		expect(buildBwrapArgs(p).join(" ")).toContain(dirname(ledger));
	});

	// 8SO B1 hold: this runs on every host. In cell mode a host with no run_command
	// OS sandbox is a failure here, never a skip: the cell refuses to boot there.
	test("cell mode: a sandboxed shell can neither read, overwrite nor delete it", () => {
		expect(process.env.EIGHT_SEATBELT).toBe("require");
		expect(runCommandSandboxStatus()).toEqual({
			applied: true,
			mechanism: process.platform === "darwin" ? "seatbelt" : "bwrap",
		});
		const meter = new CellMeter({
			tenant: "acme",
			dailyTokenCap: 100,
			ledgerPath: ledger,
			usage: null,
			log: () => {},
		});
		return meter.after(40).then(async () => {
			for (const cmd of [
				`cat '${ledger}'`,
				`echo '{}' > '${ledger}'`,
				`rm -f '${ledger}'`,
				`mv '${dirname(ledger)}' '${dataDir}/k2'`,
			]) {
				spawnSync("/bin/sh", ["-c", wrapRunCommand(cmd)], {
					cwd: join(root, "workspace"),
					encoding: "utf8",
				});
			}
			const r = spawnSync("/bin/sh", ["-c", wrapRunCommand(`cat '${ledger}'`)], {
				encoding: "utf8",
			});
			expect(r.stdout).not.toContain("tokens");
			expect(existsSync(ledger)).toBe(true);
			// What a restarted cell reads: today's ledger, valid, at exactly 40.
			// A cap of 40 is reached (count >= 40); a cap of 41 is not (count <= 40,
			// and a garbled or overwritten ledger would refuse both).
			const restarted = (cap: number) =>
				new CellMeter({
					tenant: "acme",
					dailyTokenCap: cap,
					ledgerPath: ledger,
					usage: null,
					log: () => {},
				}).before();
			expect(await restarted(40)).toEqual({ allowed: false, message: DAILY_CAP_MESSAGE });
			expect(await restarted(41)).toEqual({ allowed: true });
		});
	});
});

function freshLedger(): string {
	return join(mkdtempSync(join(root, "l-")), "keys", "cell-usage.json");
}

function meter(
	path: string,
	now: () => number,
	usage?: { url: string; key: string },
	f?: typeof fetch,
) {
	return new CellMeter({
		tenant: "acme",
		dailyTokenCap: 100,
		ledgerPath: path,
		usage: usage ?? null,
		fetch: f,
		now,
		log: () => {},
	});
}

describe("the ledger fails closed", () => {
	const day1 = Date.UTC(2026, 11, 17, 10, 0);

	test("deleting the ledger mid-day does not reset usage", async () => {
		const p = freshLedger();
		const m = meter(p, () => day1);
		expect((await m.before()).allowed).toBe(true);
		await m.after(30);
		rmSync(p);
		const r = await m.before();
		expect(r).toEqual({ allowed: false, message: DAILY_CAP_MESSAGE });
		// And a later call's after() does not quietly rebuild it.
		await m.after(1);
		expect(existsSync(p)).toBe(false);
		expect((await m.before()).allowed).toBe(false);
	});

	test("a lower count written mid-day does not lower usage", async () => {
		const p = freshLedger();
		const m = meter(p, () => day1);
		await m.after(100);
		writeFileSync(p, JSON.stringify({ day: "2026-12-17", tokens: 0 }));
		expect((await m.before()).allowed).toBe(false);
		// And the next record starts from this process's mark, not the lowered file.
		await m.after(5);
		expect(JSON.parse(readFileSync(p, "utf8")).tokens).toBe(105);
	});

	for (const [name, body] of [
		["empty", ""],
		["not JSON", "{nope"],
		["{}", "{}"],
		["array", "[]"],
		["string tokens", '{"day":"2026-12-17","tokens":"5"}'],
		["negative tokens", '{"day":"2026-12-17","tokens":-5}'],
		["fractional tokens", '{"day":"2026-12-17","tokens":1.5}'],
		["bad day", '{"day":"today","tokens":0}'],
		["a later day", '{"day":"2099-01-01","tokens":0}'],
	] as const) {
		test(`a garbled ledger refuses calls (${name}), even on a fresh process`, async () => {
			const p = freshLedger();
			mkdirSync(dirname(p), { recursive: true });
			writeFileSync(p, body);
			const m = meter(p, () => day1);
			expect(await m.before()).toEqual({ allowed: false, message: DAILY_CAP_MESSAGE });
			// Until a fresh, valid ledger exists.
			writeFileSync(p, JSON.stringify({ day: "2026-12-17", tokens: 0 }));
			expect((await m.before()).allowed).toBe(true);
		});
	}

	test("an unreadable ledger (a directory in its place) refuses calls", async () => {
		const p = freshLedger();
		mkdirSync(p, { recursive: true });
		expect((await meter(p, () => day1).before()).allowed).toBe(false);
	});

	test("an earlier day's ledger on a day this process has called is refused", async () => {
		const p = freshLedger();
		const m = meter(p, () => day1);
		await m.after(10);
		writeFileSync(p, JSON.stringify({ day: "2026-12-16", tokens: 0 }));
		expect((await m.before()).allowed).toBe(false);
	});

	test("a new day starts at zero: no ledger and no calls", async () => {
		const p = freshLedger();
		expect(existsSync(p)).toBe(false);
		expect((await meter(p, () => day1).before()).allowed).toBe(true);
	});

	test("a new day starts at zero after a capped day, then counts again", async () => {
		const p = freshLedger();
		let t = day1;
		const m = meter(p, () => t);
		await m.after(150);
		expect((await m.before()).allowed).toBe(false);
		t = Date.UTC(2026, 11, 18, 0, 5);
		expect((await m.before()).allowed).toBe(true);
		await m.after(5);
		expect(JSON.parse(readFileSync(p, "utf8"))).toEqual({ day: "2026-12-18", tokens: 5 });
		// The new day's ledger deleted after a call: refused again.
		rmSync(p);
		expect((await m.before()).allowed).toBe(false);
		// The day after, with no ledger, starts at zero.
		t = Date.UTC(2026, 11, 19, 0, 5);
		expect((await m.before()).allowed).toBe(true);
	});
});

describe("the meter stays the outer limit", () => {
	test("a zero local ledger never lifts a meter stop", async () => {
		const p = freshLedger();
		mkdirSync(dirname(p), { recursive: true });
		writeFileSync(p, JSON.stringify({ day: "2026-12-17", tokens: 0 }));
		let asked = 0;
		const f = (async () => {
			asked++;
			return Response.json({ allowed: false });
		}) as unknown as typeof fetch;
		const m = meter(
			p,
			() => Date.UTC(2026, 11, 17, 10),
			{ url: "https://meter.example", key: KEY },
			f,
		);
		expect(await m.before()).toEqual({ allowed: false, message: METER_STOP_MESSAGE });
		expect(asked).toBe(1);
	});
});
