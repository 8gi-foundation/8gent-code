/**
 * The updater's channel branch: our own files first, GitHub as the mirror, and one plain line when neither answers.
 *
 * These are the red test for the failure this session measured: a vendor flag answered 404, and every installed copy
 * lost the ability to update - including its ability to take a security fix.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { createHash, generateKeyPairSync, sign as cryptoSign } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { channelBasesFor, channelPlatformKey } from "./channel-update";
import { type FetchLike, type SelfUpdateResult, describeResult, runSelfUpdate } from "./self-update";

const BASE = "https://downloads.8gi.org/8gent";
const ARTIFACT = "8gent-linux-x64";
const BYTES = new TextEncoder().encode("8gent Code v0.20.49");
const SHA = createHash("sha256").update(BYTES).digest("hex");

type Route = { body: unknown; status?: number };
type Init = Parameters<FetchLike>[1];

function fakeFetch(routes: Record<string, Route>): FetchLike & { calls: string[] } {
	const calls: string[] = [];
	const f = (async (url: string, _init?: Init) => {
		calls.push(url);
		const r = routes[url];
		const status = r ? (r.status ?? 200) : 404;
		const body = r?.body;
		return {
			ok: status >= 200 && status < 300,
			status,
			headers: { get: (_name: string) => null },
			json: async () => body,
			text: async () => (typeof body === "string" ? body : JSON.stringify(body)),
			arrayBuffer: async () => {
				const bytes =
					body instanceof Uint8Array ? body : new TextEncoder().encode(String(body ?? ""));
				return bytes.buffer.slice(
					bytes.byteOffset,
					bytes.byteOffset + bytes.byteLength,
				) as ArrayBuffer;
			},
		};
	}) as unknown as FetchLike & { calls: string[] };
	f.calls = calls;
	return f;
}

function channelRoutes(version = "0.20.49"): Record<string, Route> {
	return {
		[`${BASE}/stable`]: { body: version },
		[`${BASE}/stable.json`]: {
			body: { version, artifacts: [{ platform: "linux-x64", file: ARTIFACT, sha256: SHA }] },
		},
		[`${BASE}/releases/v${version}/${ARTIFACT}`]: { body: BYTES },
	};
}

const tempDirs: string[] = [];

afterAll(() => {
	for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

function tempInstall(): { dir: string; execPath: string } {
	const dir = mkdtempSync(join(tmpdir(), "8gent-channel-"));
	tempDirs.push(dir);
	const execPath = join(dir, "8gent");
	writeFileSync(execPath, "the old binary");
	return { dir, execPath };
}

describe("the channel switch", () => {
	test("the channel is on by default, and EIGHT_DOWNLOAD_BASE replaces the list", () => {
		expect(channelBasesFor({})).toEqual([BASE]);
		expect(channelBasesFor({ EIGHT_DOWNLOAD_BASE: "   " })).toEqual([BASE]);
		expect(channelBasesFor({ EIGHT_DOWNLOAD_BASE: BASE })).toEqual([BASE]);
		expect(channelBasesFor({ EIGHT_DOWNLOAD_BASE: "https://mirror.test" })).toEqual([
			"https://mirror.test",
		]);
		expect(channelBasesFor({ EIGHT_GITHUB_MIRROR: "https://gh.test" })).toEqual([
			BASE,
			"https://gh.test",
		]);
	});

	test("the platform name follows the channel's", () => {
		expect(channelPlatformKey("linux", "x64")).toBe("linux-x64");
		expect(channelPlatformKey("linux", "arm64")).toBe("linux-arm64");
		expect(channelPlatformKey("darwin", "arm64")).toBe("darwin-arm64");
		expect(channelPlatformKey("win32", "x64")).toBe("windows-x64");
		expect(channelPlatformKey("linux", "ia32")).toBe(null);
	});
});

describe("the updater's channel branch", () => {
	test("the channel is used and GitHub is never asked", async () => {
		const { dir, execPath } = tempInstall();
		const fetchImpl = fakeFetch(channelRoutes());
		const res = await runSelfUpdate({
			currentVersion: "0.20.48",
			channel: "binary",
			env: { EIGHT_DOWNLOAD_BASE: BASE, EIGHT_HOME: dir, EIGHT_ALLOW_UNSIGNED_CHANNEL: "1" },
			// The channel here is unsigned: this copy must not hold the release key.
			signingKey: "",
			execPath,
			platform: "linux",
			arch: "x64",
			fetchImpl,
			probeVersion: async () => "8gent Code v0.20.49",
			log: () => {},
		});
		expect(res.status).toBe("updated");
		expect(fetchImpl.calls.some((u) => u.includes("github.com"))).toBe(false);
		expect(readFileSync(execPath, "utf8")).toBe("8gent Code v0.20.49");
		const marker = readFileSync(join(dir, ".8gent", "install.json"), "utf8");
		expect(marker).toContain("version 0.20.49");
		expect(marker).toContain("previous 0.20.48");
	});

	test("a channel with the version already installed downloads no artifact", async () => {
		const { dir, execPath } = tempInstall();
		const fetchImpl = fakeFetch(channelRoutes("0.20.48"));
		const res = await runSelfUpdate({
			currentVersion: "0.20.48",
			channel: "binary",
			env: { EIGHT_DOWNLOAD_BASE: BASE, EIGHT_HOME: dir },
			execPath,
			platform: "linux",
			arch: "x64",
			fetchImpl,
			probeVersion: async () => "8gent Code v0.20.48",
			log: () => {},
		});
		expect(res.status).toBe("current");
		expect(fetchImpl.calls.some((u) => u.includes("/releases/"))).toBe(false);
		expect(readFileSync(execPath, "utf8")).toBe("the old binary");
	});

	test("when the channel and GitHub are both dead, one line names every source", async () => {
		const { dir, execPath } = tempInstall();
		const fetchImpl = fakeFetch({});
		const res = await runSelfUpdate({
			currentVersion: "0.20.48",
			channel: "binary",
			env: { EIGHT_DOWNLOAD_BASE: "https://dead.invalid", EIGHT_HOME: dir },
			execPath,
			platform: "linux",
			arch: "x64",
			fetchImpl,
			probeVersion: async () => "",
			log: () => {},
		});
		expect(res.status).toBe("failed");
		const line = describeResult(res);
		expect(line).not.toContain("\n");
		expect(line).toContain("dead.invalid");
		expect(line).toContain("GitHub releases");
		expect(line).toContain("Nothing was installed");
		expect(readFileSync(execPath, "utf8")).toBe("the old binary");
	});

	test("a channel with an older version never downgrades the running copy", async () => {
		const { dir, execPath } = tempInstall();
		const fetchImpl = fakeFetch(channelRoutes("0.20.47"));
		const res = await runSelfUpdate({
			currentVersion: "0.20.48",
			channel: "binary",
			env: { EIGHT_DOWNLOAD_BASE: BASE, EIGHT_HOME: dir, EIGHT_ALLOW_UNSIGNED_CHANNEL: "1" },
			// The channel here is unsigned: this copy must not hold the release key.
			signingKey: "",
			execPath,
			platform: "linux",
			arch: "x64",
			fetchImpl,
			probeVersion: async () => "8gent Code v0.20.47",
			log: () => {},
		});
		expect(res.status).toBe("refused-downgrade");
		expect(readFileSync(execPath, "utf8")).toBe("the old binary");
		expect(existsSync(join(dir, `0.20.47-${ARTIFACT}`))).toBe(false);
	});

	test("without EIGHT_DOWNLOAD_BASE the channel is still consulted, and the mirror takes over", async () => {
		const { dir, execPath } = tempInstall();
		const download = "https://github.com/8gi-foundation/8gent-code/releases/download/v0.20.49";
		const fetchImpl = fakeFetch({
			"https://api.github.com/repos/8gi-foundation/8gent-code/releases?per_page=100": {
				body: [
					{
						tag_name: "v0.20.49",
						assets: [
							{ name: ARTIFACT, browser_download_url: `${download}/${ARTIFACT}` },
							{ name: "SHA256SUMS", browser_download_url: `${download}/SHA256SUMS` },
						],
					},
				],
			},
			[`${download}/${ARTIFACT}`]: { body: BYTES },
			[`${download}/SHA256SUMS`]: { body: `${SHA}  ${ARTIFACT}\n` },
		});
		const res = await runSelfUpdate({
			currentVersion: "0.20.48",
			channel: "binary",
			env: { EIGHT_HOME: dir },
			execPath,
			platform: "linux",
			arch: "x64",
			fetchImpl,
			signingKey: "",
			probeVersion: async () => "8gent Code v0.20.49",
			log: () => {},
		});
		expect(res.status).toBe("updated");
		expect(fetchImpl.calls.some((u) => u.includes("downloads.8gi.org"))).toBe(true);
	});
});

/**
 * The channel authenticates the release (decisions 1b + 2a, 12 Dec 2026).
 *
 * The manifest is served by the same host as the artifact, so a digest that matches the manifest proves only that the
 * host meant to serve those bytes - not who published them. With a release key embedded, the channel must authenticate
 * the release exactly as the GitHub path does, and a release it cannot prove is refused: nothing is installed, and the
 * mirror is never asked, because the channel's pointer named a version and the mirror would install a different one.
 */
describe("the channel authenticates the release", () => {
	const VERSION = "0.20.49";
	const { publicKey, privateKey } = generateKeyPairSync("ed25519");
	const KEY_ID = Buffer.from("0123456789abcdef", "hex");
	/** A minisign public key (base64), the shape `RELEASE_SIGNING_KEY` holds. */
	const PUB = Buffer.concat([
		Buffer.from("Ed"),
		KEY_ID,
		publicKey.export({ format: "der", type: "spki" }).subarray(-32),
	]).toString("base64");

	/** A minisign signature over `message`, in the shape `verifyMinisign` accepts. */
	function minisig(message: Uint8Array, comment = "timestamp:1 file:SHA256SUMS"): string {
		const hashed = createHash("blake2b512").update(message).digest();
		const sig = cryptoSign(null, hashed, privateKey);
		const global = cryptoSign(null, Buffer.concat([sig, Buffer.from(comment)]), privateKey);
		return [
			"untrusted comment: signature from minisign secret key",
			Buffer.concat([Buffer.from("ED"), KEY_ID, sig]).toString("base64"),
			`trusted comment: ${comment}`,
			global.toString("base64"),
			"",
		].join("\n");
	}

	/** The channel's files for one release. `sums: null` or `sig: null` means the file is not served. */
	function channelFiles(o: {
		sums?: string | null;
		sig?: string | null;
		manifestSha?: string;
		bytes?: Uint8Array;
	} = {}): Record<string, Route> {
		const bytes = o.bytes ?? BYTES;
		const sha = createHash("sha256").update(bytes).digest("hex");
		const sums = o.sums === undefined ? `${sha}  ${ARTIFACT}\n` : o.sums;
		const routes: Record<string, Route> = {
			[`${BASE}/stable`]: { body: VERSION },
			[`${BASE}/stable.json`]: {
				body: {
					version: VERSION,
					artifacts: [{ platform: "linux-x64", file: ARTIFACT, sha256: o.manifestSha ?? sha }],
				},
			},
			[`${BASE}/releases/v${VERSION}/${ARTIFACT}`]: { body: bytes },
		};
		if (sums !== null) routes[`${BASE}/releases/v${VERSION}/SHA256SUMS`] = { body: sums };
		if (o.sig !== null) {
			routes[`${BASE}/releases/v${VERSION}/SHA256SUMS.minisig`] = {
				body: o.sig ?? minisig(new TextEncoder().encode(sums ?? "")),
			};
		}
		return routes;
	}

	/** One update against the channel, with the log lines kept. */
	async function update(
		fetchImpl: FetchLike,
		o: { base?: string; signingKey?: string; allowUnsigned?: boolean } = {},
	): Promise<{ res: SelfUpdateResult; logs: string[]; execPath: string }> {
		const { dir, execPath } = tempInstall();
		const logs: string[] = [];
		const res = await runSelfUpdate({
			currentVersion: "0.20.48",
			channel: "binary",
			env: {
				EIGHT_DOWNLOAD_BASE: o.base ?? BASE,
				EIGHT_HOME: dir,
				...(o.allowUnsigned ? { EIGHT_ALLOW_UNSIGNED_CHANNEL: "1" } : {}),
			},
			execPath,
			platform: "linux",
			arch: "x64",
			fetchImpl,
			signingKey: o.signingKey,
			probeVersion: async () => `8gent Code v${VERSION}`,
			log: (line) => logs.push(line),
		});
		return { res, logs, execPath };
	}

	test("a signed release installs, and the person is told the signature verifies", async () => {
		const fetchImpl = fakeFetch(channelFiles());
		const { res, logs, execPath } = await update(fetchImpl, { signingKey: PUB });
		expect(res.status).toBe("updated");
		expect(logs.join("\n")).toContain(
			`8gent v${VERSION} is on ${BASE}; its SHA256 matches the manifest; the release signature verifies.`,
		);
		expect(fetchImpl.calls.some((u) => u.includes("github.com"))).toBe(false);
		expect(readFileSync(execPath, "utf8")).toBe(`8gent Code v${VERSION}`);
	});

	test("a channel with no SHA256SUMS refuses, and the mirror is never asked", async () => {
		const fetchImpl = fakeFetch(channelFiles({ sums: null }));
		const { res, execPath } = await update(fetchImpl, { signingKey: PUB });
		expect(res.status).toBe("failed");
		expect(describeResult(res)).toBe(
			`the release channel at ${BASE} has no SHA256SUMS for v${VERSION}; refusing an unverified binary; nothing installed`,
		);
		expect(fetchImpl.calls.some((u) => u.includes("github.com"))).toBe(false);
		expect(readFileSync(execPath, "utf8")).toBe("the old binary");
	});

	test("a channel with no SHA256SUMS.minisig refuses, and the mirror is never asked", async () => {
		const fetchImpl = fakeFetch(channelFiles({ sig: null }));
		const { res, execPath } = await update(fetchImpl, { signingKey: PUB });
		expect(res.status).toBe("failed");
		expect(describeResult(res)).toBe(
			`the release channel at ${BASE} has no SHA256SUMS.minisig for v${VERSION}; refusing unsigned checksums; nothing installed`,
		);
		expect(fetchImpl.calls.some((u) => u.includes("github.com"))).toBe(false);
		expect(readFileSync(execPath, "utf8")).toBe("the old binary");
	});

	test("a signature that does not verify refuses, and the mirror is never asked", async () => {
		const fetchImpl = fakeFetch(
			channelFiles({ sig: minisig(new TextEncoder().encode("something else")) }),
		);
		const { res, execPath } = await update(fetchImpl, { signingKey: PUB });
		expect(res.status).toBe("failed");
		expect(describeResult(res)).toBe(
			`SHA256SUMS for v${VERSION} from ${BASE} does not carry a valid release signature; nothing installed`,
		);
		expect(fetchImpl.calls.some((u) => u.includes("github.com"))).toBe(false);
		expect(readFileSync(execPath, "utf8")).toBe("the old binary");
	});

	test("a signed digest that is not the artifact's refuses, and the mirror is never asked", async () => {
		const other = "b".repeat(64);
		const fetchImpl = fakeFetch(channelFiles({ sums: `${other}  ${ARTIFACT}\n` }));
		const { res, execPath } = await update(fetchImpl, { signingKey: PUB });
		expect(res.status).toBe("failed");
		expect(describeResult(res)).toBe(
			`checksum mismatch for ${ARTIFACT}: the signed SHA256SUMS says ${other}, the artifact is ${SHA}; nothing installed`,
		);
		expect(fetchImpl.calls.some((u) => u.includes("github.com"))).toBe(false);
		expect(readFileSync(execPath, "utf8")).toBe("the old binary");
	});

	test("a signed digest the manifest disagrees with refuses, and the mirror is never asked", async () => {
		const manifestSha = "c".repeat(64);
		const fetchImpl = fakeFetch(channelFiles({ manifestSha }));
		const { res, execPath } = await update(fetchImpl, { signingKey: PUB });
		expect(res.status).toBe("failed");
		expect(describeResult(res)).toBe(
			`checksum mismatch for ${ARTIFACT}: the signed SHA256SUMS says ${SHA}, the manifest says ${manifestSha}; nothing installed`,
		);
		expect(fetchImpl.calls.some((u) => u.includes("github.com"))).toBe(false);
		expect(readFileSync(execPath, "utf8")).toBe("the old binary");
	});

	test("with no key the channel is refused: its checksums come from the host that serves the bytes", async () => {
		const fetchImpl = fakeFetch(channelFiles());
		const { res, execPath } = await update(fetchImpl, { signingKey: "" });
		expect(res.status).toBe("failed");
		const msg = res.status === "failed" ? res.message : "";
		expect(msg).toContain("without a signature this build can check");
		expect(msg).toContain("EIGHT_ALLOW_UNSIGNED_CHANNEL=1");
		// The channel named a version, so the mirror must not install a different one silently.
		expect(fetchImpl.calls.some((u) => u.includes("github.com"))).toBe(false);
		expect(readFileSync(execPath, "utf8")).toBe("the old binary");
	});

	test("EIGHT_ALLOW_UNSIGNED_CHANNEL=1 installs it, and the person is told it is not signed", async () => {
		const fetchImpl = fakeFetch(channelFiles());
		const { res, logs, execPath } = await update(fetchImpl, {
			signingKey: "",
			allowUnsigned: true,
		});
		expect(res.status).toBe("updated");
		expect(logs.join("\n")).toContain(
			"this release is not signed: only the SHA256 checksum is checked. Install the release signing key to require a signature.",
		);
		expect(logs.join("\n")).toContain(
			`8gent v${VERSION} is on ${BASE}; its SHA256 matches the manifest.`,
		);
		expect(readFileSync(execPath, "utf8")).toBe(`8gent Code v${VERSION}`);
	});

	test("a channel that cannot be reached hands over to the mirror", async () => {
		const download = "https://github.com/8gi-foundation/8gent-code/releases/download/v0.20.49";
		const sumsText = `${SHA}  ${ARTIFACT}\n`;
		const inner = fakeFetch({
			"https://api.github.com/repos/8gi-foundation/8gent-code/releases?per_page=100": {
				body: [
					{
						tag_name: `v${VERSION}`,
						assets: [
							{ name: ARTIFACT, browser_download_url: `${download}/${ARTIFACT}` },
							{ name: "SHA256SUMS", browser_download_url: `${download}/SHA256SUMS` },
							{ name: "SHA256SUMS.minisig", browser_download_url: `${download}/SHA256SUMS.minisig` },
						],
					},
				],
			},
			[`${download}/${ARTIFACT}`]: { body: BYTES },
			[`${download}/SHA256SUMS`]: { body: sumsText },
			[`${download}/SHA256SUMS.minisig`]: { body: minisig(new TextEncoder().encode(sumsText)) },
		});
		const calls: string[] = [];
		const fetchImpl = (async (url: string, init?: Init) => {
			calls.push(url);
			if (url.includes("dead.invalid")) throw new Error("network is unreachable");
			return inner(url, init);
		}) as unknown as FetchLike & { calls: string[] };
		fetchImpl.calls = calls;

		const { res, logs, execPath } = await update(fetchImpl, {
			base: "https://dead.invalid",
			signingKey: PUB,
		});
		expect(res.status).toBe("updated");
		expect(logs.join("\n")).toContain(
			"8gent install: https://dead.invalid did not answer with a usable release; using the GitHub releases instead.",
		);
		expect(calls.some((u) => u.includes("github.com"))).toBe(true);
		expect(readFileSync(execPath, "utf8")).toBe(`8gent Code v${VERSION}`);
	});
});
