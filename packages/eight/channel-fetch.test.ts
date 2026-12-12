/**
 * `fetchVerifiedArtifact`'s properties. The one that matters most is the mismatch case: a bad hash must not produce a file,
 * because `swapInto` runs immediately after and a file on disk is a file that can be installed.
 */

import { describe, expect, test } from "bun:test";
import { ChannelExhausted } from "./release-channel.ts";
import {
	describeFetch,
	describeVerifiedRelease,
	fetchVerifiedArtifact,
	type BytesFetch,
} from "./channel-fetch.ts";

const { createHash } = require("node:crypto") as typeof import("node:crypto");
const GOOD = new TextEncoder().encode("the new binary");
// computed, not typed: a hand-written digest drifts from the bytes and then passes for the wrong reason
const SHA_GOOD = createHash("sha256").update(GOOD).digest("hex");
const MANIFEST = JSON.stringify({
	version: "0.20.49",
	artifacts: [{ platform: "linux-x64", file: "8gent-linux-x64.tar.gz", sha256: SHA_GOOD, size: GOOD.length }],
});

function textFetch(table: Record<string, { status: number; body: string }>) {
	const calls: string[] = [];
	const fn = (async (url: string) => {
		calls.push(url);
		const hit = table[url];
		return { ok: (hit?.status ?? 404) === 200, status: hit?.status ?? 404, text: async () => hit?.body ?? "" };
	}) as never as ((u: string) => Promise<{ ok: boolean; status: number; text: () => Promise<string> }>) & { calls: string[] };
	fn.calls = calls;
	return fn;
}

function byteFetch(table: Record<string, { status: number; bytes: Uint8Array }>) {
	const calls: string[] = [];
	const fn = (async (url: string) => {
		calls.push(url);
		const hit = table[url];
		return {
			ok: (hit?.status ?? 404) === 200,
			status: hit?.status ?? 404,
			arrayBuffer: async () => (hit?.bytes ?? new Uint8Array()).buffer,
		};
	}) as BytesFetch & { calls: string[] };
	fn.calls = calls;
	return fn;
}

const BASE = "https://ours.example/8gent";
const POINTER = { [`${BASE}/stable`]: { status: 200, body: "0.20.49\n" }, [`${BASE}/stable.json`]: { status: 200, body: MANIFEST } };

describe("nothing newer means no download", () => {
	test("already current: the manifest is read and the artifact is not fetched", async () => {
		const t = textFetch(POINTER);
		const b = byteFetch({});
		const r = await fetchVerifiedArtifact({
			bases: [BASE], platform: "linux-x64", currentVersion: "0.20.49",
			destDir: "/tmp/x", fetchImpl: t, fetchBytes: b, writeFile: () => undefined,
		});
		expect(r.status).toBe("current");
		// two text fetches (pointer, manifest) and zero artifact fetches
		expect(t.calls).toHaveLength(2);
		expect(b.calls).toHaveLength(0);
	});
});

describe("a newer version is staged, verified before it is written", () => {
	test("the bytes are written once, with the manifest's hash in the result", async () => {
		const written: { path: string; size: number }[] = [];
		const r = await fetchVerifiedArtifact({
			bases: [BASE], platform: "linux-x64", currentVersion: "0.20.48",
			destDir: "/tmp/stage", fetchImpl: textFetch(POINTER),
			fetchBytes: byteFetch({ [`${BASE}/releases/v0.20.49/8gent-linux-x64.tar.gz`]: { status: 200, bytes: GOOD } }),
			writeFile: (path, bytes) => written.push({ path, size: bytes.length }),
			allowUnsigned: true,
		});
		expect(r.status).toBe("ready");
		if (r.status !== "ready") return;
		expect(written).toHaveLength(1);
		expect(written[0].path).toBe("/tmp/stage/0.20.49-8gent-linux-x64.tar.gz");
		expect(r.bytes).toBe(GOOD.length);
		expect(r.sha256).toBe(SHA_GOOD);
	});

	test("a hash mismatch refuses AND writes nothing - no file means nothing to install", async () => {
		const written: string[] = [];
		const badManifest = JSON.stringify({
			version: "0.20.49",
			artifacts: [{ platform: "linux-x64", file: "8gent-linux-x64.tar.gz", sha256: "a".repeat(64) }],
		});
		await expect(
			fetchVerifiedArtifact({
				bases: [BASE], platform: "linux-x64", currentVersion: "0.20.48", destDir: "/tmp/stage",
				fetchImpl: textFetch({ [`${BASE}/stable`]: { status: 200, body: "0.20.49" }, [`${BASE}/stable.json`]: { status: 200, body: badManifest } }),
				fetchBytes: byteFetch({ [`${BASE}/releases/v0.20.49/8gent-linux-x64.tar.gz`]: { status: 200, bytes: GOOD } }),
				writeFile: (p) => written.push(p),
				allowUnsigned: true,
			}),
		).rejects.toThrow(/checksum mismatch for .*; nothing installed/);
		expect(written).toHaveLength(0);
	});
});

describe("a channel that promises an artifact it will not serve", () => {
	test("names the URL, not a bare status", async () => {
		const err = await fetchVerifiedArtifact({
			bases: [BASE], platform: "linux-x64", currentVersion: "0.20.48", destDir: "/tmp/stage",
			fetchImpl: textFetch(POINTER),
			fetchBytes: byteFetch({}), // 404 everywhere
			writeFile: () => undefined,
			allowUnsigned: true,
		}).catch((e) => e);
		expect(err).toBeInstanceOf(ChannelExhausted);
		expect((err as ChannelExhausted).message).toContain("8gent-linux-x64.tar.gz");
		expect((err as ChannelExhausted).message).toContain("404");
	});

	test("every base dead still produces the full attempt list", async () => {
		const err = await fetchVerifiedArtifact({
			bases: ["https://a.example", "https://b.example"], platform: "linux-x64", currentVersion: "0.20.48",
			destDir: "/tmp/stage", fetchImpl: textFetch({}), fetchBytes: byteFetch({}), writeFile: () => undefined,
		}).catch((e) => e);
		expect(err).toBeInstanceOf(ChannelExhausted);
		const e = err as ChannelExhausted;
		expect(e.attempts).toHaveLength(2);
		expect(e.message).toContain("Nothing was installed");
	});
});

describe("what a person is told before the running binary is touched", () => {
	test("current says nothing was downloaded", () => {
		expect(describeFetch({ status: "current", version: "0.20.49", base: BASE })).toContain("nothing downloaded");
	});

	test("ready says where it came from and that replacement is next", () => {
		const line = describeFetch({ status: "ready", version: "0.20.49", base: BASE, stagedPath: "/s", sha256: SHA_GOOD, bytes: 14, signed: false, warnings: [] });
		expect(line).toContain("staged 8gent v0.20.49");
		expect(line).toContain("replaced next");
		expect(line).toContain("14 bytes");
	});
});

/**
 * The channel authenticates the release (decisions 1b + 2a). The manifest is served by the same host as the artifact, so
 * a digest that matches it proves only that the host meant to serve those bytes. With a key embedded, the signed
 * SHA256SUMS are the authority and the manifest is checked against them.
 */
describe("a signed release (a key is embedded)", () => {
	const FILE = "8gent-linux-x64.tar.gz";
	const ARTIFACT_URL = `${BASE}/releases/v0.20.49/${FILE}`;
	const SUMS = `${SHA_GOOD}  ${FILE}\n`;
	const SIG = "untrusted comment: a release signature\n";

	/** A signer that records what it was given, so the test sees the exact bytes that were signed. */
	function signer(accept = true) {
		const seen: { message: string; sigFile: string }[] = [];
		return {
			seen,
			signing: {
				key: "test-key",
				verify: (message: Uint8Array, sigFile: string) => {
					seen.push({ message: new TextDecoder().decode(message), sigFile });
					return accept;
				},
			},
		};
	}

	/** The channel's own files for v0.20.49: the pointer, the manifest, the sums and the signature. */
	function routes(sums: string | null = SUMS, sig: string | null = SIG, manifestSha = SHA_GOOD) {
		const t: Record<string, { status: number; body: string }> = {
			[`${BASE}/stable`]: { status: 200, body: "0.20.49\n" },
			[`${BASE}/stable.json`]: {
				status: 200,
				body: JSON.stringify({
					version: "0.20.49",
					artifacts: [{ platform: "linux-x64", file: FILE, sha256: manifestSha }],
				}),
			},
		};
		if (sums !== null) t[`${BASE}/releases/v0.20.49/SHA256SUMS`] = { status: 200, body: sums };
		if (sig !== null) t[`${BASE}/releases/v0.20.49/SHA256SUMS.minisig`] = { status: 200, body: sig };
		return t;
	}

	function stage(o: {
		routes: ReturnType<typeof routes>;
		signing?: { key: string; verify: (message: Uint8Array, sigFile: string) => boolean };
		written?: string[];
	}) {
		return fetchVerifiedArtifact({
			bases: [BASE],
			platform: "linux-x64",
			currentVersion: "0.20.48",
			destDir: "/tmp/stage",
			fetchImpl: textFetch(o.routes),
			fetchBytes: byteFetch({ [ARTIFACT_URL]: { status: 200, bytes: GOOD } }),
			writeFile: (p) => o.written?.push(p),
			signing: o.signing,
		});
	}

	test("the signed sums are the authority, and the release installs", async () => {
		const written: string[] = [];
		const s = signer();
		const r = await stage({ routes: routes(), signing: s.signing, written });
		expect(r.status).toBe("ready");
		if (r.status !== "ready") return;
		expect(r.signed).toBe(true);
		expect(r.warnings).toEqual([]);
		expect(written).toHaveLength(1);
		// the signature was checked over the sums' own bytes
		expect(s.seen[0].message).toBe(SUMS);
		expect(s.seen[0].sigFile).toBe(SIG);
		expect(describeVerifiedRelease(r)).toBe(
			`8gent v0.20.49 is on ${BASE}; its SHA256 matches the manifest; the release signature verifies.`,
		);
	});

	test("no SHA256SUMS refuses: nothing installed, and it is not an outage", async () => {
		const written: string[] = [];
		const err = await stage({ routes: routes(null), signing: signer().signing, written }).catch((e) => e);
		expect(err).toBeInstanceOf(Error);
		expect(err).not.toBeInstanceOf(ChannelExhausted);
		expect((err as Error).message).toBe(
			`the release channel at ${BASE} has no SHA256SUMS for v0.20.49; refusing an unverified binary; nothing installed`,
		);
		expect(written).toHaveLength(0);
	});

	test("a 403 for the sums refuses as well", async () => {
		const t = routes();
		t[`${BASE}/releases/v0.20.49/SHA256SUMS`] = { status: 403, body: "" };
		const err = await stage({ routes: t, signing: signer().signing }).catch((e) => e);
		expect(err).not.toBeInstanceOf(ChannelExhausted);
		expect((err as Error).message).toContain("has no SHA256SUMS for v0.20.49");
	});

	test("no SHA256SUMS.minisig refuses: unsigned checksums are not installed", async () => {
		const written: string[] = [];
		const err = await stage({ routes: routes(SUMS, null), signing: signer().signing, written }).catch((e) => e);
		expect(err).toBeInstanceOf(Error);
		expect(err).not.toBeInstanceOf(ChannelExhausted);
		expect((err as Error).message).toBe(
			`the release channel at ${BASE} has no SHA256SUMS.minisig for v0.20.49; refusing unsigned checksums; nothing installed`,
		);
		expect(written).toHaveLength(0);
	});

	test("a signature that does not verify refuses", async () => {
		const written: string[] = [];
		const err = await stage({ routes: routes(), signing: signer(false).signing, written }).catch((e) => e);
		expect(err).not.toBeInstanceOf(ChannelExhausted);
		expect((err as Error).message).toBe(
			`SHA256SUMS for v0.20.49 from ${BASE} does not carry a valid release signature; nothing installed`,
		);
		expect(written).toHaveLength(0);
	});

	test("signed sums that do not list our file refuse", async () => {
		const written: string[] = [];
		const sums = `${SHA_GOOD}  some-other-file\n`;
		const err = await stage({ routes: routes(sums), signing: signer().signing, written }).catch((e) => e);
		expect(err).not.toBeInstanceOf(ChannelExhausted);
		expect((err as Error).message).toBe(
			`the signed SHA256SUMS for v0.20.49 does not list ${FILE}; refusing an unverified binary; nothing installed`,
		);
		expect(written).toHaveLength(0);
	});

	test("a signed digest that is not the artifact's refuses", async () => {
		const written: string[] = [];
		const other = "b".repeat(64);
		const err = await stage({
			routes: routes(`${other}  ${FILE}\n`),
			signing: signer().signing,
			written,
		}).catch((e) => e);
		expect(err).not.toBeInstanceOf(ChannelExhausted);
		expect((err as Error).message).toBe(
			`checksum mismatch for ${FILE}: the signed SHA256SUMS says ${other}, the artifact is ${SHA_GOOD}; nothing installed`,
		);
		expect(written).toHaveLength(0);
	});

	test("a signed digest the manifest disagrees with refuses", async () => {
		const written: string[] = [];
		const manifestSha = "c".repeat(64);
		const err = await stage({
			routes: routes(SUMS, SIG, manifestSha),
			signing: signer().signing,
			written,
		}).catch((e) => e);
		expect(err).not.toBeInstanceOf(ChannelExhausted);
		expect((err as Error).message).toBe(
			`checksum mismatch for ${FILE}: the signed SHA256SUMS says ${SHA_GOOD}, the manifest says ${manifestSha}; nothing installed`,
		);
		expect(written).toHaveLength(0);
	});

	test("a host that cannot be reached is an outage, so the mirror may take over", async () => {
		const err = await fetchVerifiedArtifact({
			bases: [BASE],
			platform: "linux-x64",
			currentVersion: "0.20.48",
			destDir: "/tmp/stage",
			fetchImpl: (async () => {
				throw new Error("getaddrinfo ENOTFOUND");
			}) as never,
			fetchBytes: byteFetch({}),
			writeFile: () => undefined,
			signing: signer().signing,
		}).catch((e) => e);
		expect(err).toBeInstanceOf(ChannelExhausted);
	});
});

describe("an unsigned release (no key is embedded)", () => {
	const FILE = "8gent-linux-x64.tar.gz";
	const ARTIFACT_URL = `${BASE}/releases/v0.20.49/${FILE}`;
	const SUMS = `${SHA_GOOD}  ${FILE}\n`;

	function routes(sums: string | null = SUMS) {
		const t: Record<string, { status: number; body: string }> = {
			[`${BASE}/stable`]: { status: 200, body: "0.20.49\n" },
			[`${BASE}/stable.json`]: {
				status: 200,
				body: JSON.stringify({
					version: "0.20.49",
					artifacts: [{ platform: "linux-x64", file: FILE, sha256: SHA_GOOD }],
				}),
			},
		};
		if (sums !== null) t[`${BASE}/releases/v0.20.49/SHA256SUMS`] = { status: 200, body: sums };
		return t;
	}

	test("an unsigned channel is refused before the artifact is fetched: its host cannot vouch for its own bytes", async () => {
		const written: string[] = [];
		let downloaded = 0;
		const err = await fetchVerifiedArtifact({
			bases: [BASE],
			platform: "linux-x64",
			currentVersion: "0.20.48",
			destDir: "/tmp/stage",
			fetchImpl: textFetch(routes()),
			fetchBytes: async () => {
				downloaded += 1;
				throw new Error("the artifact must not be downloaded for an unauthenticated release");
			},
			writeFile: (p) => written.push(p),
		}).catch((e) => e);
		expect(err).not.toBeInstanceOf(ChannelExhausted);
		expect((err as Error).message).toContain(
			`${BASE} publishes v0.20.49 without a signature this build can check`,
		);
		expect((err as Error).message).toContain("EIGHT_ALLOW_UNSIGNED_CHANNEL=1");
		expect(downloaded).toBe(0);
		expect(written).toHaveLength(0);
	});

	test("EIGHT_ALLOW_UNSIGNED_CHANNEL=1 installs it, and says the release is not signed", async () => {
		const written: string[] = [];
		const r = await fetchVerifiedArtifact({
			bases: [BASE],
			platform: "linux-x64",
			currentVersion: "0.20.48",
			destDir: "/tmp/stage",
			fetchImpl: textFetch(routes()),
			fetchBytes: byteFetch({ [ARTIFACT_URL]: { status: 200, bytes: GOOD } }),
			writeFile: (p) => written.push(p),
			allowUnsigned: true,
		});
		expect(r.status).toBe("ready");
		if (r.status !== "ready") return;
		expect(r.signed).toBe(false);
		expect(r.warnings).toEqual([
			"this release is not signed: only the SHA256 checksum is checked. Install the release signing key to require a signature.",
		]);
		expect(written).toHaveLength(1);
		expect(describeVerifiedRelease(r)).toBe(
			`8gent v0.20.49 is on ${BASE}; its SHA256 matches the manifest.`,
		);
	});

	test("sums that disagree with the manifest refuse: nothing is installed", async () => {
		const written: string[] = [];
		const other = "d".repeat(64);
		const err = await fetchVerifiedArtifact({
			bases: [BASE],
			platform: "linux-x64",
			currentVersion: "0.20.48",
			destDir: "/tmp/stage",
			fetchImpl: textFetch(routes(`${other}  ${FILE}\n`)),
			fetchBytes: byteFetch({ [ARTIFACT_URL]: { status: 200, bytes: GOOD } }),
			writeFile: (p) => written.push(p),
			allowUnsigned: true,
		}).catch((e) => e);
		expect(err).not.toBeInstanceOf(ChannelExhausted);
		expect((err as Error).message).toBe(
			`checksum mismatch for ${FILE}: ${BASE}/releases/v0.20.49/SHA256SUMS says ${other}, the manifest says ${SHA_GOOD}; nothing installed`,
		);
		expect(written).toHaveLength(0);
	});
});
