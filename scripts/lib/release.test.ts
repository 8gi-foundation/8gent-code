/**
 * scripts/release.py: one command for the whole drop, and the checks that make it refuse.
 *
 * Driven as a black box: python3 runs it against a fixture repo, `minisign` is a fake on PATH, and the
 * channel is a real HTTP server on 127.0.0.1 serving the tree the publisher wrote. So the wire check is
 * exercised against bytes that actually travel, not against a mock of urllib.
 *
 * The refusals are the point: no key, a dirty tree, a channel that serves a different byte than the
 * manifest promised, and a channel that does not answer at all.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const SCRIPTS = join(import.meta.dir, "..");
const RELEASE = join(SCRIPTS, "release.py");
const PUBLISHER = join(SCRIPTS, "publish-release.py");
const VERSION = "0.20.49";
const ARTIFACT = "8gent-linux-x64";

/** A valid release public key: 42 bytes, "Ed" first. */
const PUBLIC_KEY = Buffer.concat([Buffer.from("Ed", "ascii"), Buffer.alloc(8, 7), Buffer.alloc(32, 9)]).toString("base64");

let dir: string;
let out: string;
let artifacts: string;
let repo: string;
let bin: string;
let server: ReturnType<typeof Bun.spawn> | null = null;

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "release-"));
	out = join(dir, "public");
	artifacts = join(dir, "dist");
	repo = join(dir, "repo");
	bin = join(dir, "bin");
	mkdirSync(artifacts, { recursive: true });
	mkdirSync(join(repo, "scripts"), { recursive: true });
	mkdirSync(out, { recursive: true });
	mkdirSync(bin, { recursive: true });
	writeFileSync(join(artifacts, ARTIFACT), "the bytes of the release\n");
	copyFileSync(PUBLISHER, join(repo, "scripts", "publish-release.py"));
	writeFileSync(join(repo, "scripts", "install.sh"), '#!/bin/sh\nEIGHT_SIGNING_KEY=""\nmain "$@"\n');
	writeFileSync(join(repo, "scripts", "install.ps1"), "$EightSigningKey = ''\n");
	writeFileSync(
		join(repo, "scripts", "release-signing.pub"),
		"# 8gent release signing key (minisign public key).\n#\n# Empty = no release key yet.\n",
	);
	writeFileSync(join(repo, ".gitignore"), "dist/\n");
	mkdirSync(join(repo, "dist"));
	git("init", "-q");
	git("add", "-A");
	git("-c", "user.email=test@8gi.org", "-c", "user.name=test", "commit", "-q", "-m", "fixture");
});

afterEach(() => {
	server?.kill();
	server = null;
	rmSync(dir, { recursive: true, force: true });
});

function git(...args: string[]) {
	const r = spawnSync("git", ["-C", repo, ...args], { encoding: "utf8" });
	if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
}

/** A fake minisign that signs by writing the .minisig. */
function fakeMinisign(): void {
	writeFileSync(
		join(bin, "minisign"),
		`#!/bin/bash
mode=""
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
sign) printf 'untrusted comment: fake signature\\n' > "$sig"; exit 0 ;;
verify) exit 0 ;;
esac
exit 0
`,
	);
	chmodSync(join(bin, "minisign"), 0o755);
}

/**
 * The channel: what the publisher wrote, served as bytes by python's http.server.
 *
 * It has to be a child process. The test drives release.py with spawnSync, which blocks this
 * event loop, so an in-process server could never answer a request - the client would wait out
 * its timeout and every assertion would measure the harness instead of the script.
 */
function serve(dirToServe: string): string {
	server?.kill();
	const probe = spawnSync(
		"python3",
		["-c", "import socket\ns=socket.socket()\ns.bind(('127.0.0.1',0))\nprint(s.getsockname()[1])\ns.close()"],
		{ encoding: "utf8" },
	);
	const port = Number((probe.stdout ?? "").trim());
	if (!port) throw new Error(`could not reserve a port: ${probe.stderr}`);
	server = Bun.spawn(
		["python3", "-m", "http.server", String(port), "--bind", "127.0.0.1", "--directory", dirToServe],
		{ stdout: "ignore", stderr: "ignore" },
	);
	const ready = spawnSync(
		"bash",
		["-c", `for i in $(seq 1 50); do (exec 3<>/dev/tcp/127.0.0.1/${port}) 2>/dev/null && exit 0; sleep 0.1; done; exit 1`],
		{ encoding: "utf8" },
	);
	if (ready.status !== 0) throw new Error(`the fixture http server did not answer on ${port}`);
	return `http://127.0.0.1:${port}`;
}

interface RunOptions {
	version?: string;
	base?: string;
	publicKey?: string | null;
	secretKey?: string | null;
	uploadCmd?: string;
	allowDirty?: boolean;
	/** Written after the fixture has committed everything, so it is the only uncommitted change. */
	dirtyFile?: { path: string; body: string };
	dryRun?: boolean;
	channelOnly?: boolean;
	startServer?: boolean;
	/** What scripts/pack-smoke.ts left behind. Default: it passed on this commit. Null: it never ran. */
	started?: Record<string, unknown> | null;
}

function run(opts: RunOptions = {}) {
	const base = opts.base ?? (opts.startServer === false ? "http://127.0.0.1:9" : serve(out));
	if (opts.publicKey) {
		// The key is committed, like the real one: a key written after the commit leaves the tree
		// dirty, and the first thing this script does with a dirty tree is refuse.
		writeFileSync(join(repo, "scripts", "release-signing.pub"), `${opts.publicKey}\n`);
		spawnSync("git", ["-C", repo, "add", "-A"]);
		spawnSync("git", ["-C", repo, "-c", "user.email=test@8gi.org", "-c", "user.name=test", "commit", "-q", "-m", "key"]);
	}
	const args = [
		RELEASE,
		opts.version ?? VERSION,
		"--artifacts",
		artifacts,
		"--out",
		out,
		"--base",
		base,
		"--repo-root",
		repo,
	];
	if (opts.secretKey) {
		const secret = join(dir, "release.key");
		writeFileSync(secret, opts.secretKey);
		args.push("--secret-key-file", secret);
	}
	const stamp = join(repo, "dist", "pack-smoke.json");
	rmSync(stamp, { force: true });
	if (opts.started !== null) {
		const commit = spawnSync("git", ["-C", repo, "rev-parse", "HEAD"], { encoding: "utf8" }).stdout.trim();
		writeFileSync(stamp, JSON.stringify({ version: VERSION, commit, clean: true, ...opts.started }));
	}
	if (opts.dirtyFile) writeFileSync(join(repo, opts.dirtyFile.path), opts.dirtyFile.body);
	if (opts.uploadCmd) args.push("--upload-cmd", opts.uploadCmd);
	if (opts.allowDirty) args.push("--allow-dirty");
	if (opts.dryRun) args.push("--dry-run");
	if (opts.channelOnly) args.push("--channel-only");
	fakeMinisign();
	const env = { ...process.env, PATH: `${bin}:${process.env.PATH ?? "/usr/bin:/bin"}` };
	const r = spawnSync("python3", args, { encoding: "utf8", env, cwd: dir });
	return { code: r.status, out: `${r.stdout}${r.stderr}` };
}

describe("release.py", () => {
	test("no release key: refuses before publishing anything, and names the fix", () => {
		const r = run({ secretKey: "secret", startServer: false });
		expect(r.code).toBe(2);
		expect(r.out).toContain("apply-release-key.sh");
		expect(existsSync(join(out, "stable"))).toBe(false);
	});

	test("a valid key gets through the same gate - the check can pass as well as fail", () => {
		const r = run({ publicKey: PUBLIC_KEY, secretKey: "secret" });
		expect(r.code).toBe(0);
		expect(r.out).toContain(`released ${VERSION}`);
	});

	test("a release nobody installed and started is refused, and so is a pass for something else", () => {
		const ready = { publicKey: PUBLIC_KEY, secretKey: "secret", startServer: false };
		for (const started of [null, { version: "0.20.48" }, { commit: "0".repeat(40) }, { clean: false }]) {
			const r = run({ ...ready, started });
			expect(r.code).toBe(2);
			expect(r.out).toContain("scripts/pack-smoke.ts");
			expect(existsSync(join(out, "stable"))).toBe(false);
		}
	});

	test("no secret key: refuses, and no artifact is signed", () => {
		const r = run({ publicKey: PUBLIC_KEY, startServer: false });
		expect(r.code).toBe(2);
		expect(r.out).toContain("MINISIGN_SECRET_KEY_FILE");
		expect(existsSync(join(out, "stable"))).toBe(false);
	});

	test("a version that is not semver is refused", () => {
		const r = run({ version: "latest", publicKey: PUBLIC_KEY, secretKey: "secret", startServer: false });
		expect(r.code).toBe(2);
		expect(r.out).toContain("is not semver");
	});

	test("a dirty tree is refused, because the recorded commit would not describe the bytes", () => {
		const refused = run({
			publicKey: PUBLIC_KEY,
			secretKey: "secret",
			startServer: false,
			dirtyFile: { path: "scripts/install.sh", body: "#!/bin/sh\n# edited after the commit\n" },
		});
		expect(refused.code).toBe(2);
		expect(refused.out).toContain("uncommitted changes");
		expect(existsSync(join(out, "stable"))).toBe(false);

		const allowed = run({ publicKey: PUBLIC_KEY, secretKey: "secret", allowDirty: true });
		expect(allowed.code).toBe(0);
	});

	test("the happy path: the channel serves the pointer, the manifest, the artifact and the installers", () => {
		const r = run({ publicKey: PUBLIC_KEY, secretKey: "secret" });
		expect(r.code).toBe(0);
		expect(r.out).toContain("ok  /stable names");
		expect(r.out).toContain(`ok  ${ARTIFACT} matches the manifest`);
		expect(r.out).toContain("ok  /install.sh is the one in scripts/");
	});

	test("a served artifact that is not the published byte fails the release", () => {
		const r = run({
			publicKey: PUBLIC_KEY,
			secretKey: "secret",
			uploadCmd: `printf 'tampered\\n' >> "${join(out, "releases", `v${VERSION}`, ARTIFACT)}"`,
		});
		expect(r.code).toBe(4);
		expect(r.out).toContain("serves");
		expect(r.out).toContain("the manifest says");
		expect(r.out).toContain("NOT released");
	});

	test("a pointer that names a different version fails the release", () => {
		const r = run({
			publicKey: PUBLIC_KEY,
			secretKey: "secret",
			uploadCmd: `printf '9.9.9\\n' > "${join(out, "stable")}"`,
		});
		expect(r.code).toBe(4);
		expect(r.out).toContain("'9.9.9'");
	});

	test("a base that does not answer fails the release, and names it", () => {
		const r = run({ publicKey: PUBLIC_KEY, secretKey: "secret", base: "http://127.0.0.1:9" });
		expect(r.code).toBe(4);
		expect(r.out).toContain("did not answer");
	});

	test("a dry run publishes locally and checks nothing over the wire", () => {
		const r = run({ publicKey: PUBLIC_KEY, secretKey: "secret", base: "http://127.0.0.1:9", dryRun: true });
		expect(r.code).toBe(0);
		expect(r.out).toContain("dry run");
		expect(readFileSync(join(out, "stable"), "utf8").trim()).toBe(VERSION);
	});

	describe("files marked to stay off GitHub (#232)", () => {
		// Split here, so that this file does not carry the marker itself.
		const marker = `Not for Git${"Hub"}`;
		const ready = { publicKey: PUBLIC_KEY, secretKey: "secret" };

		/** A GitHub remote that is a bare repository in the temp folder, with the fixture's first commit on it. */
		function fakeGitHub(): void {
			const remote = join(dir, "github.git");
			spawnSync("git", ["init", "-q", "--bare", remote]);
			git("remote", "add", "public", remote);
			git("push", "-q", "public", "HEAD:refs/heads/main");
		}

		test("a marked file among the uploads stops the release before anything is written", () => {
			writeFileSync(join(artifacts, ARTIFACT), `bytes ${marker} bytes`);
			const r = run({ ...ready, startServer: false, channelOnly: true });
			expect(r.code).toBe(2);
			expect(r.out).toContain(ARTIFACT);
			expect(existsSync(join(out, "stable"))).toBe(false);
		});

		test("a marked file in an older commit stops it too, unless the commits stay home", () => {
			fakeGitHub();
			writeFileSync(join(repo, "gaps.md"), marker);
			git("add", "-A");
			git("-c", "user.email=test@8gi.org", "-c", "user.name=test", "commit", "-q", "-m", "gaps");
			git("rm", "-q", "gaps.md");
			git("-c", "user.email=test@8gi.org", "-c", "user.name=test", "commit", "-q", "-m", "no gaps");
			const r = run({ ...ready, startServer: false });
			expect(r.code).toBe(2);
			expect(r.out).toContain("gaps.md");
			expect(existsSync(join(out, "stable"))).toBe(false);
			expect(run({ ...ready, channelOnly: true }).code).toBe(0);
		});

		test("clean commits and a GitHub remote: released", () => {
			fakeGitHub();
			const r = run(ready);
			expect(r.code).toBe(0);
			expect(r.out).not.toContain("commits were not checked for");
		});

		test("a remote behind an ssh nickname: named, never by its address", () => {
			git("remote", "add", "public", "gh-nickname:someone/thing.git");
			const r = run(ready);
			expect(r.code).toBe(0);
			expect(r.out).toContain("commits were not checked for: 'public'");
			expect(r.out).not.toContain("gh-nickname");
		});

		test("a GitHub remote that does not answer: refused", () => {
			git("remote", "add", "public", join(dir, "gone", "github.git"));
			const r = run({ ...ready, startServer: false });
			expect(r.code).toBe(2);
			expect(existsSync(join(out, "stable"))).toBe(false);
		});
	});
});
