/**
 * scripts/publish-release.py: the channel it writes, the fail-closed rules around
 * signing, and the read-back that catches a corrupted file.
 *
 * The publisher is driven as a black box: python3 runs it against a fixture tree, and
 * `minisign` is a fake on PATH (minisign is not installed on the machines that run
 * these tests). The fake signs by writing a .minisig file, and can be told to fail
 * the verification or to corrupt a file the way a truncated upload would.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
	chmodSync,
	copyFileSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const SCRIPTS = join(import.meta.dir, "..");
const PUBLISHER = join(SCRIPTS, "publish-release.py");
const VERSION = "0.20.49";
const ARTIFACT = "8gent-linux-x64";

/** A valid release public key: 42 bytes, "Ed" first. */
const PUBLIC_KEY = Buffer.concat([
	Buffer.from("Ed", "ascii"),
	Buffer.alloc(8, 7),
	Buffer.alloc(32, 9),
]).toString("base64");

let dir: string;
let out: string;
let artifacts: string;
let repo: string;
let bin: string;

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "publish-release-"));
	out = join(dir, "public");
	artifacts = join(dir, "dist");
	repo = join(dir, "repo");
	bin = join(dir, "bin");
	mkdirSync(artifacts, { recursive: true });
	mkdirSync(join(repo, "scripts"), { recursive: true });
	mkdirSync(bin, { recursive: true });
	writeFileSync(join(artifacts, ARTIFACT), "the bytes of the release\n");
	writeFileSync(join(repo, "scripts", "install.sh"), '#!/bin/sh\nEIGHT_SIGNING_KEY=""\nmain "$@"\n');
	writeFileSync(join(repo, "scripts", "install.ps1"), "$EightSigningKey = ''\n");
	writeFileSync(
		join(repo, "scripts", "release-signing.pub"),
		"# 8gent release signing key (minisign public key).\n#\n# Empty = no release key yet.\n",
	);
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

/** A fake minisign: signs by writing the .minisig, and can fail or corrupt on demand. */
function fakeMinisign(opts: { verifyFails?: boolean; corrupt?: boolean } = {}): void {
	const script = `#!/bin/bash
mode=""
msg=""
sig=""
while [ $# -gt 0 ]; do
	case "$1" in
	-S) mode=sign ;;
	-V) mode=verify ;;
	-m) msg="$2"; shift ;;
	-x) sig="$2"; shift ;;
	esac
	shift
done
case "$mode" in
sign)
	printf 'untrusted comment: fake signature\\n' > "$sig"
	${opts.corrupt ? 'for f in "$(dirname "$msg")"/8gent-*; do printf "corrupt\\n" >> "$f"; done' : ""}
	exit 0
	;;
verify)
	${opts.verifyFails ? "exit 1" : "exit 0"}
	;;
esac
exit 0
`;
	writeFileSync(join(bin, "minisign"), script);
	chmodSync(join(bin, "minisign"), 0o755);
}

interface RunOptions {
	repoRoot?: string;
	publicKey?: string | null;
	secretKey?: string | null;
	minisign?: { verifyFails?: boolean; corrupt?: boolean };
	uploadCmd?: string;
	env?: Record<string, string>;
}

function run(opts: RunOptions = {}) {
	const repoRoot = opts.repoRoot ?? repo;
	const pubFile = join(repoRoot, "scripts", "release-signing.pub");
	if (opts.publicKey) writeFileSync(pubFile, `${opts.publicKey}\n`);
	const args = [
		PUBLISHER,
		"--version",
		VERSION,
		"--artifacts",
		artifacts,
		"--out",
		out,
		"--repo-root",
		repoRoot,
	];
	if (opts.secretKey) {
		const secret = join(dir, "release.key");
		writeFileSync(secret, opts.secretKey);
		args.push("--secret-key-file", secret);
	}
	if (opts.uploadCmd) args.push("--upload-cmd", opts.uploadCmd);
	if (opts.minisign) fakeMinisign(opts.minisign);
	const env = {
		...process.env,
		PATH: `${bin}:${process.env.PATH ?? "/usr/bin:/bin"}`,
		...(opts.env ?? {}),
	};
	const r = spawnSync("python3", args, { encoding: "utf8", env, cwd: dir });
	return { code: r.status, out: `${r.stdout}${r.stderr}` };
}

describe("publish-release.py", () => {
	test("two platforms carrying the same bytes are refused, and nothing is published", () => {
		// The real shape of the defect: a musl row that is a copy of the glibc build.
		// It downloads, its checksum matches, its size matches, and it cannot start.
		copyFileSync(join(artifacts, ARTIFACT), join(artifacts, "8gent-linux-musl-x64"));
		const r = run({ publicKey: PUBLIC_KEY, secretKey: "secret", minisign: {} });
		expect(r.code).toBe(2);
		expect(r.out).toContain("REFUSING");
		expect(r.out).toContain("linux-musl-x64 and linux-x64");
		expect(r.out).toContain("cannot start");
		// Nothing landed: no pointer, no version directory.
		expect(existsSync(join(out, "stable"))).toBe(false);
		expect(existsSync(join(out, "releases", `v${VERSION}`))).toBe(false);
	});

	test("the same two platforms with their own bytes are published side by side", () => {
		writeFileSync(join(artifacts, "8gent-linux-musl-x64"), "the musl bytes, a different interpreter\n");
		const r = run({ publicKey: PUBLIC_KEY, secretKey: "secret", minisign: {} });
		expect(r.code).toBe(0);
		const manifest = JSON.parse(readFileSync(join(out, "stable.json"), "utf8"));
		expect(manifest.artifacts.map((a: { platform: string }) => a.platform).sort()).toEqual([
			"linux-musl-x64",
			"linux-x64",
		]);
		const hashes = manifest.artifacts.map((a: { sha256: string }) => a.sha256);
		expect(new Set(hashes).size).toBe(2);
	});

	test("writes the channel: pointer, manifest, artifact, sums, per-version manifest and the installers", () => {
		const r = run({ publicKey: PUBLIC_KEY, secretKey: "secret", minisign: {} });
		expect(r.code).toBe(0);
		expect(r.out).not.toContain("unsigned");
		expect(existsSync(join(out, "releases", `v${VERSION}`, "SHA256SUMS.minisig"))).toBe(true);
		expect(readFileSync(join(out, "stable"), "utf8")).toBe(`${VERSION}\n`);
		const manifest = JSON.parse(readFileSync(join(out, "stable.json"), "utf8"));
		expect(manifest.version).toBe(VERSION);
		expect(manifest.artifacts).toHaveLength(1);
		expect(manifest.artifacts[0].file).toBe(ARTIFACT);
		expect(manifest.artifacts[0].platform).toBe("linux-x64");
		expect(manifest.artifacts[0].sha256).toMatch(/^[0-9a-f]{64}$/);
		expect(manifest.artifacts[0].size).toBeGreaterThan(0);
		expect(readFileSync(join(out, "releases", `v${VERSION}`, ARTIFACT), "utf8")).toBe(
			"the bytes of the release\n",
		);
		const sums = readFileSync(join(out, "releases", `v${VERSION}`, "SHA256SUMS"), "utf8");
		expect(sums).toContain(manifest.artifacts[0].sha256);
		expect(sums).toContain(ARTIFACT);
		// The per-version manifest: the same shape as stable.json, for a pinned version.
		const release = JSON.parse(
			readFileSync(join(out, "releases", `v${VERSION}`, "release.json"), "utf8"),
		);
		expect(release).toEqual(manifest);
		// The installers at the channel root, byte for byte.
		expect(readFileSync(join(out, "install.sh"), "utf8")).toBe(
			readFileSync(join(repo, "scripts", "install.sh"), "utf8"),
		);
		expect(readFileSync(join(out, "install.ps1"), "utf8")).toBe(
			readFileSync(join(repo, "scripts", "install.ps1"), "utf8"),
		);
	});

	test("the artifact names a release actually produces are published, and the rest are named", () => {
		// A release builds raw binaries (scripts/build-binaries.ts): 8gent-linux-x64,
		// 8gent-windows-x64.exe. The channel installer downloads the artifact and runs
		// it, so a tarball cannot be served as a platform's artifact - and a file that
		// is not published has to be named, not dropped in silence.
		writeFileSync(join(artifacts, "8gent-windows-x64.exe"), "MZ");
		writeFileSync(join(artifacts, "8gent-linux-x64.tar.gz"), "not runnable");
		writeFileSync(join(artifacts, "8gent-windows-x64-baseline.exe"), "MZ");
		const r = run({ publicKey: PUBLIC_KEY, secretKey: "secret", minisign: {} });
		expect(r.code).toBe(0);
		const manifest = JSON.parse(readFileSync(join(out, "stable.json"), "utf8"));
		expect(manifest.artifacts.map((a: { platform: string }) => a.platform).sort()).toEqual([
			"linux-x64",
			"windows-x64",
		]);
		expect(manifest.artifacts.map((a: { file: string }) => a.file)).toContain("8gent-linux-x64");
		// The tarball and the baseline build are not published, and both are named.
		expect(r.out).toContain("8gent-linux-x64.tar.gz");
		expect(r.out).toContain("windows-x64-baseline");
		expect(r.out).toContain("not a known platform");
		expect(() =>
			readFileSync(join(out, "releases", `v${VERSION}`, "8gent-linux-x64.tar.gz")),
		).toThrow();
	});

	test("the read-back catches a corrupted file", () => {
		const r = run({ publicKey: PUBLIC_KEY, secretKey: "secret", minisign: { corrupt: true } });
		expect(r.code).not.toBe(0);
		expect(r.out).toContain("re-read hash");
	});

	test("a public key without a secret key refuses", () => {
		const r = run({ publicKey: PUBLIC_KEY });
		expect(r.code).toBe(3);
		expect(r.out).toContain("REFUSING");
	});

	test("a secret key without a public key refuses", () => {
		const r = run({ secretKey: "secret" });
		expect(r.code).toBe(3);
		expect(r.out).toContain("REFUSING");
	});

	test("neither key: nothing is written, because every client would refuse what it advertised", () => {
		// Was "ships unsigned, with a notice". The clients now refuse a channel release no
		// pinned key can authenticate, so an unsigned publish would advertise a release that
		// nothing installs - a dead channel with a green exit code.
		const r = run();
		expect(r.code).toBe(3);
		expect(r.out).toContain("REFUSING: no release signing key");
		expect(r.out).toContain("nothing was written");
		expect(existsSync(join(out, "stable"))).toBe(false);
		expect(existsSync(join(out, "stable.json"))).toBe(false);
		expect(existsSync(join(out, "releases"))).toBe(false);
	});

	test("a signature that does not verify refuses, and nothing is uploaded", () => {
		const marker = join(dir, "uploaded");
		const r = run({
			publicKey: PUBLIC_KEY,
			secretKey: "secret",
			minisign: { verifyFails: true },
			uploadCmd: `touch ${JSON.stringify(marker)}`,
		});
		expect(r.code).toBe(3);
		expect(r.out).toContain("REFUSING");
		expect(() => readFileSync(marker)).toThrow();
	});

	test("a signed release carries the signature and the upload runs", () => {
		const marker = join(dir, "uploaded");
		const r = run({
			publicKey: PUBLIC_KEY,
			secretKey: "secret",
			minisign: {},
			uploadCmd: `touch ${JSON.stringify(marker)}`,
		});
		expect(r.code).toBe(0);
		expect(readFileSync(join(out, "releases", `v${VERSION}`, "SHA256SUMS.minisig"), "utf8")).toContain(
			"fake signature",
		);
		expect(readFileSync(marker, "utf8")).toBe("");
	});
});
