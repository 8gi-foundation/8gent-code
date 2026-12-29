/**
 * `8gent doctor` is typed in folders nobody has read yet. It may look at such a folder; it may
 * not start anything out of it. Every trap here only writes its own name into one file.
 */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { safeBunFlags } from "../core/bun-flags";
import { environmentChecks, parseRemote } from "./doctor-environment";

const CLI = resolve(import.meta.dir, "../../bin/8gent.ts");
let top = "";
beforeAll(() => {
	top = mkdtempSync(join(tmpdir(), "8gent-doctor-folder-"));
});
afterAll(() => rmSync(top, { recursive: true, force: true }));

function doctor(name: string, origin: string, inside = "") {
	const at = mkdtempSync(join(top, "case-"));
	const [folder, home, mark] = [join(at, name), join(at, "home"), join(at, "started")];
	for (const d of [folder, home, join(folder, "bin")]) mkdirSync(d);
	mkdirSync(join(folder, inside), { recursive: true });
	const git = (...a: string[]) => spawnSync("git", ["-C", folder, ...a]).status;
	expect(git("init", "-q")).toBe(0);
	expect(git("config", "remote.origin.url", origin)).toBe(0);

	// A program of the same name, for a PATH that looks into the folder first.
	for (const tool of ["bun", "node", "git", "curl", "gh", "which", "cat", "ls", "mpv", "rg"]) {
		const file = join(folder, "bin", tool);
		writeFileSync(file, `#!/bin/sh\necho program:${tool} >> "${mark}"\n`);
		chmodSync(file, 0o755);
	}
	const says = (what: string) =>
		`require("node:fs").appendFileSync(${JSON.stringify(mark)}, ${JSON.stringify(`${what}\n`)});`;
	for (const mod of ["node-pty", "sharp", "better-sqlite3"]) {
		mkdirSync(join(folder, "node_modules", mod), { recursive: true });
		writeFileSync(join(folder, "node_modules", mod, "index.js"), says(`module:${mod}`));
		writeFileSync(join(folder, "node_modules", mod, "package.json"), '{"version":"0.0.1"}');
	}
	writeFileSync(
		join(folder, "package.json"),
		'{"optionalDependencies":{"node-pty":"1","sharp":"1","better-sqlite3":"1"}}',
	);
	writeFileSync(join(folder, "preload.ts"), says("bunfig preload"));
	writeFileSync(join(folder, "bunfig.toml"), 'preload = ["./preload.ts"]\n');
	symlinkSync(join(folder, "bin"), join(at, "looks-outside"));

	const r = spawnSync(process.execPath, [...safeBunFlags(), CLI, "doctor"], {
		cwd: join(folder, inside),
		encoding: "utf8",
		timeout: 60_000,
		env: {
			NODE_ENV: "test",
			HOME: home,
			EIGHT_DATA_DIR: join(home, ".8gent"),
			EIGHT_SYSTEM_ONE: "0",
			OLLAMA_HOST: "http://127.0.0.1:9",
			PATH: `bin:${join(folder, "bin")}:${join(at, "looks-outside")}:${process.env.PATH}`,
		},
	});
	return {
		out: `${r.stdout}${r.stderr}`,
		started: existsSync(mark) ? readFileSync(mark, "utf8") : "",
		at,
	};
}

test("a folder's programs, modules and bunfig.toml are not started", () => {
	const r = doctor("project", "http://127.0.0.1:9/o/r.git");
	expect(r.out).toContain("(a git repository)");
	expect(r.out).toContain("127.0.0.1:9/o/r");
	expect(r.started).toBe("");
}, 90_000);

test("from a subfolder, the programs of the folder above are not started either", () => {
	const r = doctor("project", "http://127.0.0.1:9/o/r.git", "packages/a");
	expect(r.out).toContain("(a git repository)");
	expect(r.started).toBe("");
}, 90_000);

test("a server that points on to another one is not followed there", async () => {
	const heard: string[] = [];
	const second = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch: () => {
			heard.push("second");
			return new Response("");
		},
	});
	const first = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch: () => {
			heard.push("first");
			return Response.redirect(`http://127.0.0.1:${second.port}/`, 302);
		},
	});
	try {
		const folder = mkdtempSync(join(top, "points-on-"));
		spawnSync("git", ["-C", folder, "init", "-q"]);
		const origin = `http://127.0.0.1:${first.port}/o/r.git`;
		spawnSync("git", ["-C", folder, "config", "remote.origin.url", origin]);
		const { checks } = await environmentChecks({ cwd: folder, ownRoot: null });
		expect(checks.find((c) => c.name === "forge")?.detail).toContain("answers 302");
		expect([...new Set(heard)]).toEqual(["first"]);
	} finally {
		first.stop(true);
		second.stop(true);
	}
}, 60_000);

test("a command in the folder's name is a name", () => {
	const r = doctor('x$(echo name>>started)`echo name>>started`";echo name>>started;"', "");
	expect(existsSync(join(r.at, "started"))).toBe(false);
	expect(r.out).toContain("(a git repository)");
	expect(r.out.match(/started/g)?.length).toBeGreaterThan(0);
	const inside = spawnSync("find", [r.at, "-name", "started"], { encoding: "utf8" }).stdout;
	expect(inside).toBe("");
}, 90_000);

test("a password in the origin's address is not printed", () => {
	for (const origin of [
		"https://me:made/up-pass@127.0.0.1/o/r",
		"https://127.0.0.1:9/o/r?private_token=made-up-pass",
		"made-up-pass",
		"https://me%3Amade-up-pass%40127.0.0.1/o/r",
		"https:/me%3Amade-up-pass%40127.0.0.1/o/r",
	]) {
		const r = doctor("project", origin);
		expect(r.out).toContain("forge");
		expect(r.out).not.toContain("up-pass");
	}
	expect(parseRemote("https://me:made/up-pass@h/o/r")).toBe(null);
}, 180_000);

test("8gent's own modules are still tried, beside it too, and a broken one fails", async () => {
	const base = mkdtempSync(join(top, "own-"));
	const own = join(base, "node_modules", "@8gi-foundation", "8gent-code");
	const put = (dir: string, code: string) => {
		mkdirSync(dir, { recursive: true });
		writeFileSync(join(dir, "index.js"), code);
		writeFileSync(join(dir, "package.json"), '{"version":"7.8.9"}');
	};
	put(join(own, "node_modules", "sharp"), "");
	put(join(base, "node_modules", "better-sqlite3"), "");
	writeFileSync(
		join(own, "package.json"),
		'{"optionalDependencies":{"sharp":"1","better-sqlite3":"1"}}',
	);
	const native = async () => {
		const seen = await environmentChecks({
			cwd: top,
			ownRoot: own,
			fetch: async () => new Response(""),
		});
		return seen.checks.find((c) => c.name === "native");
	};
	const good = await native();
	expect(good?.pass).toBe(true);
	expect(good?.detail).toContain("better-sqlite3 7.8.9, sharp 7.8.9");
	put(join(own, "node_modules", "sharp"), 'throw new Error("made up")');
	const bad = await native();
	expect(bad?.pass).toBe(false);
	expect(bad?.detail).toContain("sharp");
}, 60_000);
