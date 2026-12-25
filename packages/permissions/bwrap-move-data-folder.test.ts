/**
 * 8gi-ops#499: a sandboxed command cannot move 8gent's data folder, or a folder above it. Real
 * bwrap on Linux, both argument sets, and Seatbelt on macOS. Everything is made in a temp folder.
 * EIGHT_REQUIRE_RUN_COMMAND_SANDBOX=1 makes this file fail where no sandbox runs, not skip.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
	buildBwrapArgs,
	buildRunCommandProfile,
	canApplySeatbelt,
	commandBoundaryPaths,
	refreshSecurityEnvForTests,
} from "./run-command-sandbox";

const KEYS = ["EIGHT_FAKE_HOME", "EIGHT_HOME", "EIGHT_DATA_DIR", "EIGHT_ME_DIR"] as const;
const saved = KEYS.map((k) => [k, process.env[k]] as const);
const setEnv = (vars: Partial<Record<(typeof KEYS)[number], string>>) => {
	for (const k of KEYS) {
		const v = vars[k];
		if (v === undefined) Reflect.deleteProperty(process.env, k);
		else process.env[k] = v;
	}
	refreshSecurityEnvForTests();
};

let top = "";
let home = "";
let data = "";
let other = "";
let work = "";
const marks = () => [data, path.join(home, ".8gent"), other].map((d) => path.join(d, "hooks.yaml"));
beforeEach(() => {
	top = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "bmd-")));
	home = path.join(top, "a/home");
	data = path.join(top, "b/c/data");
	other = path.join(home, ".8gent/deep/er/cell"); // a data root inside another one
	work = path.join(top, "work");
	for (const d of [data, other, work]) fs.mkdirSync(d, { recursive: true });
	setEnv({ EIGHT_FAKE_HOME: home, EIGHT_HOME: home, EIGHT_DATA_DIR: data });
	for (const f of marks()) fs.writeFileSync(f, "yours\n");
});
afterEach(() => {
	fs.rmSync(top, { recursive: true, force: true });
	for (const [k, v] of saved) {
		if (v === undefined) Reflect.deleteProperty(process.env, k);
		else process.env[k] = v;
	}
	refreshSecurityEnvForTests();
});

const NONE = { roots: [], files: [], dirs: [] };
const bwrapRuns = (pid: boolean) =>
	process.platform === "linux" &&
	spawnSync("bwrap", [...buildBwrapArgs(NONE, pid), "true"], { stdio: "ignore" }).status === 0;
const KINDS: Array<[string, () => string[]]> = [];
if (bwrapRuns(true))
	KINDS.push([
		"its own PID namespace",
		() => ["bwrap", ...buildBwrapArgs(commandBoundaryPaths(), true)],
	]);
if (bwrapRuns(false))
	KINDS.push(["mount-only", () => ["bwrap", ...buildBwrapArgs(commandBoundaryPaths(), false)]]);
if (canApplySeatbelt())
	KINDS.push([
		"Seatbelt",
		() => ["/usr/bin/sandbox-exec", "-p", buildRunCommandProfile(commandBoundaryPaths())],
	]);

test.if(process.env.EIGHT_REQUIRE_RUN_COMMAND_SANDBOX === "1")("a sandbox runs here", () => {
	expect(KINDS.length).toBeGreaterThan(0);
});

for (const [name, wrap] of KINDS)
	describe(`a command under the sandbox, ${name}`, () => {
		const run = (cmd: string) => {
			const [file, ...args] = [...wrap(), "/bin/sh", "-c", cmd];
			return spawnSync(file as string, args, {
				cwd: work,
				encoding: "utf8",
				timeout: 20_000,
				env: { NODE_ENV: "test", PATH: process.env.PATH ?? "" },
			});
		};
		/** rename(2) itself, so that a copy made by mv is not mistaken for a move. */
		const rename = (from: string, to: string) =>
			`perl -e 'print(rename($ARGV[0], $ARGV[1]) ? "moved" : "refused")' "${from}" "${to}"`;

		test("the data folder, and each folder above it, stays where it is", () => {
			const folders = [
				data,
				path.join(top, "b/c"),
				path.join(top, "b"),
				path.join(home, ".8gent"),
				home,
				path.join(top, "a"),
				top,
			];
			for (const d of folders) {
				expect([d, run(rename(d, `${d}-aside`)).stdout]).toEqual([d, "refused"]);
				expect([d, run(rename(d, path.join(work, "taken"))).stdout]).toEqual([d, "refused"]);
			}
			run(`mv "${data}" "${data}-aside"; mv "${path.join(top, "b")}" "${work}/b"; true`);
			for (const f of marks()) expect([f, fs.existsSync(f)]).toEqual([f, true]);
		});

		test("the same after opening up the folder that holds it", () => {
			const holder = path.join(top, "b");
			fs.chmodSync(holder, 0o500);
			try {
				const r = run(
					`chmod 700 "${holder}"; ${rename(path.join(holder, "c"), path.join(holder, "x"))}`,
				);
				expect(r.stdout).toBe("refused");
			} finally {
				fs.chmodSync(holder, 0o700);
			}
			expect(fs.existsSync(path.join(data, "hooks.yaml"))).toBe(true);
		});

		test("a data folder inside another one, and the folders between them", () => {
			setEnv({ EIGHT_FAKE_HOME: home, EIGHT_HOME: home, EIGHT_DATA_DIR: other });
			for (const d of [other, path.dirname(other), path.join(home, ".8gent/deep")])
				expect([d, run(rename(d, `${d}-aside`)).stdout]).toEqual([d, "refused"]);
			run(`echo planted > "${other}/hooks.yaml"; echo planted > "${home}/.8gent/hooks.yaml"`);
			for (const f of marks()) expect(run(`cat "${f}"`).stdout).toBe("yours\n");
		});

		test("control: beside them a command works as before", () => {
			fs.mkdirSync(path.join(top, "b/c/mine"));
			const r = run(
				`set -e; echo x > "${top}/b/c/new"; mv "${top}/b/c/mine" "${top}/b/c/mine2"; rm "${top}/b/c/new"; ${rename(path.join(top, "b/c/mine2"), path.join(top, "b/c/mine3"))}`,
			);
			expect([r.stdout, r.stderr]).toEqual(["moved", ""]);
		});
	});
