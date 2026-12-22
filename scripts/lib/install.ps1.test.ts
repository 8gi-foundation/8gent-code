/**
 * scripts/install.ps1 against a fake release channel served on 127.0.0.1 (the
 * only non-https origin the installer accepts) and a fake GitHub releases
 * list, so the channel path can be driven end to end on a Windows machine.
 *
 * The artifact the installer downloads is a real .exe: the installer copies an
 * artifact that is not named .exe under one and then runs it, and Windows
 * cannot run a renamed batch file. The same fixture plays the minisign
 * verifier - it exits with the code FAKE_MINISIGN_EXIT asks for - because the
 * channel path has to be able to refuse a signature that does not verify.
 *
 * The behavioural cases need PowerShell 7 (pwsh) and a loopback the Windows
 * side can reach. Without them they are skipped, and the static cases below
 * still hold the installer to the contract's exact wording.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const SCRIPT = join(import.meta.dir, "..", "install.ps1");
const SCRIPT_TEXT = readFileSync(SCRIPT, "utf8");

/** The artifact name the channel's manifest carries for this platform. */
const ARTIFACT = "8gent-windows-x64.exe";
/** A release public key (base64). The fake verifier does not look at it. */
const KEY = "RWQ5wJ8kYl0m3sHcQf2v6pTnB4xD1eZgA7uK9rM0w=";

/**
 * The contract's exact words, as the installer spells them. The behavioural
 * cases below check the rendered messages; this list keeps the source honest
 * even where no PowerShell is around.
 */
const CONTRACT_MESSAGES = [
	"the release channel at $base has no SHA256SUMS for v$version; refusing an unverified binary; nothing installed",
	"the release channel at $base has no SHA256SUMS.minisig for v$version; refusing unsigned checksums; nothing installed",
	"SHA256SUMS for v$version from $base does not carry a valid release signature; nothing installed",
	"the signed SHA256SUMS for v$version does not list $file; refusing an unverified binary; nothing installed",
	"checksum mismatch for ${file}: the signed SHA256SUMS says $signedSha, the artifact is $actual; nothing installed",
	"checksum mismatch for ${file}: the signed SHA256SUMS says $signedSha, the manifest says $sha; nothing installed",
	"Cannot check the release signature: install minisign and run this again, or set EIGHT_ALLOW_UNVERIFIED=1 to skip it.",
	"The release signature was NOT checked (no minisign for this machine), as EIGHT_ALLOW_UNVERIFIED=1 asked.",
	"this release is not signed: only the SHA256 checksum is checked. Install the release signing key to require a signature.",
	"8gent install: $downloadBase did not answer with a usable release; using the GitHub releases instead.",
];

describe("scripts/install.ps1: the channel contract", () => {
	test("every exact message of the contract is in the installer", () => {
		for (const message of CONTRACT_MESSAGES) expect(SCRIPT_TEXT).toContain(message);
	});

	test("the channel path fetches the signed sums and their signature", () => {
		expect(SCRIPT_TEXT).toContain('"$base/releases/v$version/SHA256SUMS"');
		expect(SCRIPT_TEXT).toContain('"$base/releases/v$version/SHA256SUMS.minisig"');
	});

	test("the signed line and the signature suffix are the contract's", () => {
		expect(SCRIPT_TEXT).toContain(
			'"8gent v$($channel.Version) is on $downloadBase; its SHA256 matches the manifest"',
		);
		expect(SCRIPT_TEXT).toContain("'; the release signature verifies.'");
	});

	test("a refusal stops the install before anything is written", () => {
		const refuse = SCRIPT_TEXT.indexOf("$res.Status -eq 'refuse'");
		const write = SCRIPT_TEXT.indexOf("New-Item -ItemType Directory -Force -Path $installDir");
		expect(refuse).toBeGreaterThan(-1);
		expect(write).toBeGreaterThan(refuse);
	});
});

// --- the fake release site --------------------------------------------------

/**
 * One fixture binary: it prints a version, and it plays the verifier. The
 * name decides which: a process called minisign exits with the code
 * FAKE_MINISIGN_EXIT asks for, any other name prints the version.
 */
function fixtureSource(version: string): string {
	return `using System;
using System.Diagnostics;

class EightFixture {
	static int Main(string[] args) {
		var name = Process.GetCurrentProcess().ProcessName;
		if (name.StartsWith("minisign", StringComparison.OrdinalIgnoreCase)) {
			int code = 0;
			var asked = Environment.GetEnvironmentVariable("FAKE_MINISIGN_EXIT");
			if (!string.IsNullOrEmpty(asked)) int.TryParse(asked, out code);
			return code;
		}
		Console.WriteLine("8gent Code v${version}");
		return 0;
	}
}
`;
}

function findPwsh(): string {
	if (process.platform === "win32") return Bun.which("pwsh.exe") ?? Bun.which("pwsh") ?? "";
	// WSL: the Windows PowerShell 7 install, when this machine has one.
	const candidates = ["/mnt/c/Program Files/PowerShell/7/pwsh.exe"];
	let users: string[] = [];
	try {
		users = readdirSync("/mnt/c/Users");
	} catch {}
	for (const user of users) candidates.push(`/mnt/c/Users/${user}/scoop/shims/pwsh.exe`);
	for (const candidate of candidates) if (existsSync(candidate)) return candidate;
	return Bun.which("pwsh.exe") ?? Bun.which("pwsh") ?? "";
}

/** A Windows path as the WSL side sees it (/mnt/c/...). */
function winToWsl(path: string): string {
	const m = /^([A-Za-z]):[\\/](.*)$/.exec(path);
	if (!m) return "";
	return `/mnt/${m[1].toLowerCase()}/${m[2].replace(/\\/g, "/")}`;
}

let routes = new Map<string, { body?: string | Uint8Array; status?: number }>();
let hits: string[] = [];
let server: ReturnType<typeof Bun.serve> | undefined;
let base = "";
let channelBase = "";
let releasesUrl = "";
let artifact = new Uint8Array();
let githubArtifact = new Uint8Array();
let pwsh = "";
let winTemp = "";
let workWin = "";
let workWsl = "";
let deadPort = 0;

const win = (...parts: string[]) => [workWin, ...parts].join("\\");
const wsl = (...parts: string[]) => [workWsl, ...parts].join("/");

function sha256(bytes: Uint8Array): string {
	return createHash("sha256").update(bytes).digest("hex");
}

/** The channel's static files, as the publisher would serve them. */
function publishChannel(spec: {
	version: string;
	manifestSha?: string;
	sumsSha?: string;
	sums?: boolean;
	signature?: boolean;
}) {
	const file = ARTIFACT;
	const real = sha256(artifact);
	const manifestSha = spec.manifestSha ?? real;
	const sumsSha = spec.sumsSha ?? real;
	routes.set("/channel/stable", { body: `${spec.version}\n` });
	routes.set("/channel/stable.json", {
		body: JSON.stringify({
			version: spec.version,
			artifacts: [{ platform: "windows-x64", file, sha256: manifestSha }],
		}),
	});
	routes.set(`/channel/releases/v${spec.version}/${file}`, { body: artifact });
	const sumsPath = `/channel/releases/v${spec.version}/SHA256SUMS`;
	const signaturePath = `/channel/releases/v${spec.version}/SHA256SUMS.minisig`;
	if (spec.sums === false) routes.delete(sumsPath);
	else routes.set(sumsPath, { body: `${sumsSha}  ${file}\n` });
	if (spec.signature === false) routes.delete(signaturePath);
	else routes.set(signaturePath, { body: "a signature\n" });
}

/** The GitHub releases list, so a fallback would have something to install. */
function publishGithub(version: string, opts: { signed?: boolean } = {}) {
	const file = ARTIFACT;
	const names = [file, "SHA256SUMS"];
	if (opts.signed) names.push("SHA256SUMS.minisig");
	for (const name of names) {
		routes.set(`/releases/download/v${version}/${name}`, {
			body:
				name === file
					? githubArtifact
					: name === "SHA256SUMS"
						? `${sha256(githubArtifact)}  ${file}\n`
						: "a signature\n",
		});
	}
	routes.set("/releases.json", {
		body: JSON.stringify([
			{
				tag_name: `v${version}`,
				draft: false,
				prerelease: false,
				assets: names.map((name) => ({
					name,
					browser_download_url: `${base}/releases/download/v${version}/${name}`,
				})),
			},
		]),
	});
}

/** Set up the fixture, the fake site, and the loopback the Windows side uses. */
async function setup(): Promise<boolean> {
	pwsh = findPwsh();
	if (!pwsh) return false;
	const asked = Bun.spawnSync([pwsh, "-NoProfile", "-Command", "[System.IO.Path]::GetTempPath()"], {
		stdout: "pipe",
		stderr: "pipe",
	});
	winTemp = asked.stdout.toString().trim();
	if (!winTemp) return false;
	const wslTemp = winToWsl(winTemp);
	if (!wslTemp || !existsSync(wslTemp)) return false;
	// The work dir is one directory: the test writes it from the WSL side, the
	// installer reads it from the Windows side.
	workWsl = `${wslTemp.replace(/\/+$/, "")}/8gent-ps1-test-${process.pid}`;
	workWin = `${winTemp.replace(/[\\/]+$/, "")}\\8gent-ps1-test-${process.pid}`;
	mkdirSync(`${workWsl}/bin`, { recursive: true });

	// The fixture binary, compiled with the C# compiler that ships with
	// Windows. Without it there is nothing Windows can run.
	const cscWin = "C:\\Windows\\Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe";
	const csc = process.platform === "win32" ? cscWin : winToWsl(cscWin);
	if (!csc || !existsSync(csc)) return false;
	const compile = (version: string, name: string): Uint8Array | null => {
		writeFileSync(`${workWsl}/${name}.cs`, fixtureSource(version));
		const built = Bun.spawnSync(
			[csc, "-nologo", `-out:${win(name)}`, win(`${name}.cs`)],
			{ stdout: "pipe", stderr: "pipe" },
		);
		if (built.exitCode !== 0) return null;
		return new Uint8Array(readFileSync(`${workWsl}/${name}`));
	};
	artifact = compile("0.20.0", "channel-artifact") ?? new Uint8Array();
	if (artifact.length === 0) return false;
	githubArtifact = compile("0.19.0", "github-artifact") ?? new Uint8Array();
	if (githubArtifact.length === 0) return false;
	// The same bytes, under the verifier's name.
	writeFileSync(`${workWsl}/bin/minisign.exe`, artifact);
	// The installer under test, byte for byte.
	writeFileSync(`${workWsl}/install.ps1`, SCRIPT_TEXT);

	server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch(req) {
			const path = new URL(req.url).pathname;
			hits.push(path);
			if (path === "/ping") return new Response("served:/ping");
			const route = routes.get(path);
			if (!route) return new Response("not found", { status: 404 });
			if (route.status) return new Response(route.body ?? "", { status: route.status });
			return new Response(route.body ?? "");
		},
	});
	base = `http://127.0.0.1:${server.port}`;
	channelBase = `${base}/channel`;
	releasesUrl = `${base}/releases.json`;

	// A port nothing listens on: the channel is unreachable there.
	const dead = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("") });
	deadPort = dead.port;
	dead.stop(true);

	// Can the Windows side reach the loopback? (WSL forwards it; a plain
	// Windows machine can of course.) The spawn waits: the fake site is
	// served by this process, so it must keep answering while pwsh asks.
	const probe = Bun.spawn(
		[
			pwsh,
			"-NoProfile",
			"-Command",
			`try { (Invoke-WebRequest -UseBasicParsing '${base}/ping').Content } catch { 'NO' }`,
		],
		{ stdout: "pipe", stderr: "pipe" },
	);
	const probeOut = await new Response(probe.stdout).text();
	await probe.exited;
	return probeOut.includes("served:/ping");
}

const ready = await setup();

afterAll(() => {
	server?.stop(true);
	try {
		rmSync(workWsl, { recursive: true, force: true });
	} catch {}
});

interface Run {
	code: number;
	out: string;
	err: string;
	all: string;
}

/** PowerShell wraps long lines: compare the words, not the line breaks. */
function flat(text: string): string {
	return text.replace(/\s+/g, " ").trim();
}

async function runInstall(opts: {
	key?: string;
	minisignExit?: number;
	/** The verifier on PATH (false: nothing can check the signature). */
	verifier?: boolean;
	downloadBase?: string;
	allowUnverified?: boolean;
	extra?: Record<string, string>;
}): Promise<Run> {
	rmSync(`${workWsl}/bin/installed`, { recursive: true, force: true });
	const lines = [
		`$env:Path = '${opts.verifier === false ? "" : win("bin") + ";"}' + $env:Path`,
		`$env:EIGHT_INSTALL_DIR = '${win("bin", "installed")}'`,
		"$env:EIGHT_NO_MODIFY_PATH = '1'",
		`$env:EIGHT_RELEASES_URL = '${releasesUrl}'`,
		`$env:EIGHT_DOWNLOAD_BASE = '${opts.downloadBase ?? channelBase}'`,
		`$env:FAKE_MINISIGN_EXIT = '${opts.minisignExit ?? 0}'`,
	];
	if (opts.key) lines.push(`$env:EIGHT_TEST_SIGNING_KEY = '${opts.key}'`);
	if (opts.allowUnverified) lines.push("$env:EIGHT_ALLOW_UNVERIFIED = '1'");
	for (const [name, value] of Object.entries(opts.extra ?? {})) {
		lines.push(`$env:${name} = '${value}'`);
	}
	// The installer under test, with the refusal message written as it is:
	// PowerShell's own error view wraps it.
	writeFileSync(
		`${workWsl}/run.ps1`,
		`${lines.join("\r\n")}\r\ntry { & '${win("install.ps1")}' } catch { [Console]::Out.WriteLine("INSTALL-FAILED: " + $_.Exception.Message); exit 1 }\r\n`,
	);
	const p = Bun.spawn([pwsh, "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", win("run.ps1")], {
		stdout: "pipe",
		stderr: "pipe",
	});
	const [out, err] = await Promise.all([
		new Response(p.stdout).text(),
		new Response(p.stderr).text(),
	]);
	const code = await p.exited;
	return { code, out, err, all: flat(out + err) };
}

/** The version of the installed 8gent, or nothing when nothing was installed. */
function installedVersion(): string | null {
	const exe = `${workWsl}/bin/installed/8gent.exe`;
	if (!existsSync(exe)) return null;
	const r = Bun.spawnSync([exe, "--version"]);
	const m = /8gent Code v(\d+\.\d+\.\d+)/.exec(r.stdout.toString());
	return m ? m[1] : null;
}

describe.skipIf(!ready)("scripts/install.ps1: the release channel authenticates the release", () => {
	test("a signed release installs", async () => {
		hits = [];
		publishChannel({ version: "0.20.0" });
		publishGithub("0.19.0");
		const r = await runInstall({ key: KEY });
		expect(r.code).toBe(0);
		expect(r.all).toContain(
			`8gent v0.20.0 is on ${channelBase}; its SHA256 matches the manifest; the release signature verifies.`,
		);
		expect(installedVersion()).toBe("0.20.0");
		// The mirror was never asked for anything.
		expect(hits).not.toContain("/releases.json");
	});

	test("no SHA256SUMS on the channel: refused, and no fallback", async () => {
		hits = [];
		publishChannel({ version: "0.20.0", sums: false });
		publishGithub("0.19.0");
		const r = await runInstall({ key: KEY });
		expect(r.code).not.toBe(0);
		expect(r.all).toContain(
			`the release channel at ${channelBase} has no SHA256SUMS for v0.20.0; refusing an unverified binary; nothing installed`,
		);
		expect(installedVersion()).toBeNull();
		expect(hits).not.toContain("/releases.json");
	});

	test("no SHA256SUMS.minisig on the channel: refused, and no fallback", async () => {
		hits = [];
		publishChannel({ version: "0.20.0", signature: false });
		publishGithub("0.19.0");
		const r = await runInstall({ key: KEY });
		expect(r.code).not.toBe(0);
		expect(r.all).toContain(
			`the release channel at ${channelBase} has no SHA256SUMS.minisig for v0.20.0; refusing unsigned checksums; nothing installed`,
		);
		expect(installedVersion()).toBeNull();
		expect(hits).not.toContain("/releases.json");
	});

	test("a signature that does not verify: refused, and no fallback", async () => {
		hits = [];
		publishChannel({ version: "0.20.0" });
		publishGithub("0.19.0");
		const r = await runInstall({ key: KEY, minisignExit: 1 });
		expect(r.code).not.toBe(0);
		expect(r.all).toContain(
			`SHA256SUMS for v0.20.0 from ${channelBase} does not carry a valid release signature; nothing installed`,
		);
		expect(installedVersion()).toBeNull();
		expect(hits).not.toContain("/releases.json");
	});

	test("the signed digest is not the artifact's: refused, and no fallback", async () => {
		hits = [];
		const other = "a".repeat(64);
		publishChannel({ version: "0.20.0", manifestSha: other, sumsSha: other });
		publishGithub("0.19.0");
		const r = await runInstall({ key: KEY });
		expect(r.code).not.toBe(0);
		expect(r.all).toContain(
			`checksum mismatch for ${ARTIFACT}: the signed SHA256SUMS says ${other}, the artifact is ${sha256(artifact)}; nothing installed`,
		);
		expect(installedVersion()).toBeNull();
		expect(hits).not.toContain("/releases.json");
	});

	test("the signed digest is not the manifest's: refused, and no fallback", async () => {
		hits = [];
		const other = "b".repeat(64);
		publishChannel({ version: "0.20.0", manifestSha: other, sumsSha: sha256(artifact) });
		publishGithub("0.19.0");
		const r = await runInstall({ key: KEY });
		expect(r.code).not.toBe(0);
		expect(r.all).toContain(
			`checksum mismatch for ${ARTIFACT}: the signed SHA256SUMS says ${sha256(artifact)}, the manifest says ${other}; nothing installed`,
		);
		expect(installedVersion()).toBeNull();
		expect(hits).not.toContain("/releases.json");
	});

	test("without a key the channel is refused: its checksums come from the host that serves the bytes", async () => {
		hits = [];
		publishChannel({ version: "0.20.0" });
		publishGithub("0.19.0");
		const r = await runInstall({ extra: { EIGHT_ALLOW_UNSIGNED_CHANNEL: "" } });
		expect(r.code).not.toBe(0);
		expect(r.all).toContain("publishes v0.20.0 without a signature this installer can check");
		expect(r.all).toContain("EIGHT_ALLOW_UNSIGNED_CHANNEL=1");
		expect(installedVersion()).toBeNull();
		expect(hits).not.toContain("/releases.json");
	});

	test("EIGHT_ALLOW_UNSIGNED_CHANNEL=1 installs it, and says the release is not signed", async () => {
		hits = [];
		publishChannel({ version: "0.20.0" });
		publishGithub("0.19.0");
		const r = await runInstall({ extra: { EIGHT_ALLOW_UNSIGNED_CHANNEL: "1" } });
		expect(r.code).toBe(0);
		expect(r.all).toContain(
			"this release is not signed: only the SHA256 checksum is checked. Install the release signing key to require a signature.",
		);
		expect(r.all).toContain(`8gent v0.20.0 is on ${channelBase}; its SHA256 matches the manifest.`);
		expect(installedVersion()).toBe("0.20.0");
		expect(hits).not.toContain("/releases.json");
	});

	test("no verifier and no opt-out: refused, and no fallback", async () => {
		hits = [];
		publishChannel({ version: "0.20.0" });
		publishGithub("0.19.0");
		const r = await runInstall({
			key: KEY,
			verifier: false,
			extra: { EIGHT_TEST_MINISIGN_URL: `${base}/no-minisign.zip` },
		});
		expect(r.code).not.toBe(0);
		expect(r.all).toContain(
			"Cannot check the release signature: install minisign and run this again, or set EIGHT_ALLOW_UNVERIFIED=1 to skip it.",
		);
		expect(installedVersion()).toBeNull();
		expect(hits).not.toContain("/releases.json");
	});

	test("EIGHT_ALLOW_UNVERIFIED=1: the install goes on, and says so", async () => {
		hits = [];
		publishChannel({ version: "0.20.0" });
		publishGithub("0.19.0");
		const r = await runInstall({
			key: KEY,
			verifier: false,
			allowUnverified: true,
			extra: { EIGHT_TEST_MINISIGN_URL: `${base}/no-minisign.zip` },
		});
		expect(r.code).toBe(0);
		expect(r.all).toContain(
			"The release signature was NOT checked (no minisign for this machine), as EIGHT_ALLOW_UNVERIFIED=1 asked.",
		);
		expect(r.all).not.toContain("the release signature verifies.");
		expect(installedVersion()).toBe("0.20.0");
	});

	test("an unreachable channel: the GitHub releases take over", async () => {
		hits = [];
		routes = new Map();
		publishGithub("0.19.0");
		const r = await runInstall({
			downloadBase: `http://127.0.0.1:${deadPort}/channel`,
		});
		expect(r.code).toBe(0);
		expect(r.all).toContain(
			`8gent install: http://127.0.0.1:${deadPort}/channel did not answer with a usable release; using the GitHub releases instead.`,
		);
		expect(installedVersion()).toBe("0.19.0");
		expect(hits).toContain("/releases.json");
	});

	test("the GitHub fallback still checks the release signature", async () => {
		hits = [];
		routes = new Map();
		publishGithub("0.19.0", { signed: true });
		const r = await runInstall({
			key: KEY,
			downloadBase: `http://127.0.0.1:${deadPort}/channel`,
		});
		expect(r.code).toBe(0);
		expect(r.all).toContain("Release signature on SHA256SUMS: verified.");
		expect(installedVersion()).toBe("0.19.0");
	});

	test("the GitHub fallback refuses a signature that does not verify", async () => {
		hits = [];
		routes = new Map();
		publishGithub("0.19.0", { signed: true });
		const r = await runInstall({
			key: KEY,
			minisignExit: 1,
			downloadBase: `http://127.0.0.1:${deadPort}/channel`,
		});
		expect(r.code).not.toBe(0);
		expect(r.all).toContain("does not carry a valid release signature");
		expect(installedVersion()).toBeNull();
	});
});
