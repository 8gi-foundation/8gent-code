/**
 * `fetchVerifiedArtifact`'s properties. The one that matters most is the mismatch case: a bad hash must not produce a file,
 * because `swapInto` runs immediately after and a file on disk is a file that can be installed.
 */

import { describe, expect, test } from "bun:test";
import { ChannelExhausted } from "./release-channel.ts";
import { describeFetch, fetchVerifiedArtifact, type BytesFetch } from "./channel-fetch.ts";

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
			}),
		).rejects.toThrow(/refusing an artifact/);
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
		const line = describeFetch({ status: "ready", version: "0.20.49", base: BASE, stagedPath: "/s", sha256: SHA_GOOD, bytes: 14 });
		expect(line).toContain("staged 8gent v0.20.49");
		expect(line).toContain("replaced next");
		expect(line).toContain("14 bytes");
	});
});
