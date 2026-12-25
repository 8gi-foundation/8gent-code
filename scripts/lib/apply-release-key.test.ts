/**
 * scripts/apply-release-key.sh: the public key goes into all four copies, a bad key
 * is refused before anything is written, and a parity test that fails puts the tree
 * back the way it was.
 *
 * The applier is driven as a black box against a fixture tree (a --root directory
 * holding the four files), so the test does not need the whole repository and does
 * not need bun: the parity tests are run with BUN, which points at a stub.
 *
 * The four fixture files carry the anchors the real ones carry - the shape the
 * parity tests in the repository read - so the test does not break when the
 * installers around them change.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const SCRIPTS = join(import.meta.dir, "..");
const APPLIER = join(SCRIPTS, "apply-release-key.sh");

/** A valid release public key: 42 bytes, "Ed" first. */
const PUBLIC_KEY = Buffer.concat([
	Buffer.from("Ed", "ascii"),
	Buffer.alloc(8, 7),
	Buffer.alloc(32, 9),
]).toString("base64");

/** A key of the right length but the wrong algorithm bytes. */
const WRONG_ALG = Buffer.concat([
	Buffer.from("XX", "ascii"),
	Buffer.alloc(8, 7),
	Buffer.alloc(32, 9),
]).toString("base64");

let dir: string;
let root: string;
let bin: string;

function files(): { pub: string; sh: string; ps1: string; ts: string } {
	return {
		pub: join(root, "scripts", "release-signing.pub"),
		sh: join(root, "scripts", "install.sh"),
		ps1: join(root, "scripts", "install.ps1"),
		ts: join(root, "packages", "eight", "self-update.ts"),
	};
}

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "apply-release-key-"));
	root = join(dir, "tree");
	bin = join(dir, "bin");
	mkdirSync(join(root, "scripts", "lib"), { recursive: true });
	mkdirSync(join(root, "packages", "eight"), { recursive: true });
	mkdirSync(bin, { recursive: true });
	// The four copies, in the shape the repository keeps them in.
	writeFileSync(
		files().pub,
		[
			"# 8gent release signing key (minisign public key).",
			"#",
			"# Empty = no release key yet.",
			"#",
			"",
		].join("\n"),
	);
	writeFileSync(
		files().sh,
		["#!/usr/bin/env bash", 'EIGHT_SIGNING_KEY=""', 'main "$@"', ""].join("\n"),
	);
	writeFileSync(files().ps1, ["$EightSigningKey = ''", ""].join("\n"));
	writeFileSync(files().ts, ['export const RELEASE_SIGNING_KEY = "";', ""].join("\n"));
	// The parity tests, as placeholders: the applier checks that they are there
	// and runs them with BUN.
	writeFileSync(join(root, "scripts", "lib", "install-sh.test.ts"), "// stub\n");
	writeFileSync(join(root, "packages", "eight", "self-update.test.ts"), "// stub\n");
});

afterEach(() => rmSync(dir, { recursive: true, force: true }));

/** A stub bun: "bun test <file>" succeeds, unless FAIL_ON names that file. */
function stubBun(failOn = ""): string {
	const script = `#!/usr/bin/env bash
${
	failOn
		? `for arg in "$@"; do
	case "$arg" in
	*${failOn}) echo "FAIL $arg"; exit 1 ;;
	esac
done`
		: ""
}
echo "ok $@"
exit 0
`;
	const path = join(bin, "bun");
	writeFileSync(path, script);
	chmodSync(path, 0o755);
	return path;
}

function run(args: string[], env: Record<string, string> = {}) {
	const r = spawnSync("bash", [APPLIER, "--root", root, ...args], {
		encoding: "utf8",
		cwd: dir,
		env: { ...process.env, ...env },
	});
	return { code: r.status, out: `${r.stdout}${r.stderr}` };
}

/** The key the four copies carry, read the way the parity tests read them. */
function embeddedKeys(): { pub: string; sh: string; ps1: string; ts: string } {
	const pub = readFileSync(files().pub, "utf8")
		.split("\n")
		.filter((l) => l.trim() && !l.startsWith("#"))
		.join("")
		.trim();
	const sh = /^EIGHT_SIGNING_KEY="([^"]*)"$/m.exec(readFileSync(files().sh, "utf8"))?.[1] ?? "";
	const ps1 =
		/^\$EightSigningKey = '([^']*)'$/m.exec(readFileSync(files().ps1, "utf8"))?.[1] ?? "";
	const ts =
		/^export const RELEASE_SIGNING_KEY = "([^"]*)";$/m.exec(readFileSync(files().ts, "utf8"))?.[1] ??
		"";
	return { pub, sh, ps1, ts };
}

describe("apply-release-key.sh", () => {
	test("a valid key is written into all four copies", () => {
		const r = run([PUBLIC_KEY], { BUN: stubBun() });
		expect(r.code).toBe(0);
		const keys = embeddedKeys();
		expect(keys.pub).toBe(PUBLIC_KEY);
		expect(keys.sh).toBe(PUBLIC_KEY);
		expect(keys.ps1).toBe(PUBLIC_KEY);
		expect(keys.ts).toBe(PUBLIC_KEY);
		// The commit command is printed; nothing is committed.
		expect(r.out).toContain("git commit");
		expect(r.out).toContain("scripts/release-signing.pub");
		expect(r.out).not.toContain("Committed");
	});

	test("a key file is accepted too", () => {
		const pubFile = join(dir, "8gent-release.pub");
		writeFileSync(pubFile, `untrusted comment: minisign public key\n${PUBLIC_KEY}\n`);
		const r = run([pubFile], { BUN: stubBun() });
		expect(r.code).toBe(0);
		expect(embeddedKeys().pub).toBe(PUBLIC_KEY);
	});

	test("a key that is not base64 is refused, and nothing is written", () => {
		const before = files();
		const snapshot = {
			pub: readFileSync(before.pub, "utf8"),
			sh: readFileSync(before.sh, "utf8"),
			ps1: readFileSync(before.ps1, "utf8"),
			ts: readFileSync(before.ts, "utf8"),
		};
		const r = run(["not base64 at all!"]);
		expect(r.code).not.toBe(0);
		expect(r.out).toContain("not base64");
		expect(readFileSync(before.pub, "utf8")).toBe(snapshot.pub);
		expect(readFileSync(before.sh, "utf8")).toBe(snapshot.sh);
		expect(readFileSync(before.ps1, "utf8")).toBe(snapshot.ps1);
		expect(readFileSync(before.ts, "utf8")).toBe(snapshot.ts);
	});

	test("a key of the wrong length is refused, and nothing is written", () => {
		const short = Buffer.concat([Buffer.from("Ed", "ascii"), Buffer.alloc(8, 7)]).toString(
			"base64",
		);
		const before = readFileSync(files().sh, "utf8");
		const r = run([short]);
		expect(r.code).not.toBe(0);
		expect(r.out).toContain("not 42");
		expect(readFileSync(files().sh, "utf8")).toBe(before);
	});

	test("a key with the wrong algorithm bytes is refused", () => {
		const r = run([WRONG_ALG]);
		expect(r.code).not.toBe(0);
		expect(r.out).toContain("Ed");
	});

	test("a parity test that fails refuses, and the four copies are put back", () => {
		const before = files();
		const snapshot = {
			pub: readFileSync(before.pub, "utf8"),
			sh: readFileSync(before.sh, "utf8"),
			ps1: readFileSync(before.ps1, "utf8"),
			ts: readFileSync(before.ts, "utf8"),
		};
		const r = run([PUBLIC_KEY], { BUN: stubBun("self-update.test.ts") });
		expect(r.code).not.toBe(0);
		expect(r.out).toContain("packages/eight/self-update.test.ts");
		expect(r.out).toContain("put back");
		expect(readFileSync(before.pub, "utf8")).toBe(snapshot.pub);
		expect(readFileSync(before.sh, "utf8")).toBe(snapshot.sh);
		expect(readFileSync(before.ps1, "utf8")).toBe(snapshot.ps1);
		expect(readFileSync(before.ts, "utf8")).toBe(snapshot.ts);
	});
});
