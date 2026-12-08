/**
 * The properties that make this channel survivable, starting with the one that failed today.
 *
 * The red test is the third: every base dead must produce a loud, complete failure and no install. That is today's exact
 * shape - three GitHub URLs answering 404 - turned into something the suite refuses to let back in.
 */

import { describe, expect, test } from "bun:test";
import {
	artifactUrl,
	ChannelExhausted,
	defaultBases,
	parseManifest,
	parseStable,
	resolveChannel,
	verifyArtifact,
	type FetchLike,
} from "./release-channel.ts";

const SHA = "a".repeat(64);
const MANIFEST = JSON.stringify({
	version: "0.20.49",
	artifacts: [
		{ platform: "linux-x64", file: "8gent-linux-x64.tar.gz", sha256: SHA, size: 42 },
		{ platform: "windows-x64", file: "8gent-windows-x64.zip", sha256: "b".repeat(64) },
	],
});

/** A fetch that serves a fixed table and 404s everything else - the shape of a real outage. */
function tableFetch(table: Record<string, { status: number; body: string }>): FetchLike & { calls: string[] } {
	const calls: string[] = [];
	const fn = (async (url: string) => {
		calls.push(url);
		const hit = table[url];
		return {
			ok: (hit?.status ?? 404) >= 200 && (hit?.status ?? 404) < 300,
			status: hit?.status ?? 404,
			text: async () => hit?.body ?? "",
		};
	}) as FetchLike & { calls: string[] };
	fn.calls = calls;
	return fn;
}

describe("the pointer and the manifest are parsed strictly", () => {
	test("stable is one version, with or without the v", () => {
		expect(parseStable("0.20.49\n")).toBe("0.20.49");
		expect(parseStable("v0.20.49")).toBe("0.20.49");
		expect(parseStable("0.10.8-beta.11")).toBe("0.10.8-beta.11");
	});

	test("anything else is refused rather than guessed", () => {
		expect(() => parseStable("")).toThrow();
		expect(() => parseStable("latest")).toThrow();
		expect(() => parseStable("<html>")).toThrow();
		expect(() => parseStable("0.20")).toThrow();
	});

	test("a manifest without the platform refuses, and names what it does have", () => {
		expect(() => parseManifest(MANIFEST, "linux-arm64")).toThrow(/no artifact for linux-arm64.*linux-x64/);
	});

	test("a sha256 that is not a 64-hex digest refuses", () => {
		const bad = JSON.stringify({ version: "1.0.0", artifacts: [{ platform: "linux-x64", file: "a", sha256: "nope" }] });
		expect(() => parseManifest(bad, "linux-x64")).toThrow(/not a 64-hex digest/);
	});

	test("an artifact row missing a field refuses, rather than defaulting one", () => {
		const bad = JSON.stringify({ version: "1.0.0", artifacts: [{ platform: "linux-x64", sha256: SHA }] });
		expect(() => parseManifest(bad, "linux-x64")).toThrow(/missing platform\/file\/sha256/);
	});
});

describe("resolution, and the mirror behaviour that replaces a vendor", () => {
	test("ours answers first and the artifact is found", async () => {
		const f = tableFetch({
			"https://ours.example/8gent/stable": { status: 200, body: "0.20.49\n" },
			"https://ours.example/8gent/stable.json": { status: 200, body: MANIFEST },
		});
		const r = await resolveChannel({ bases: ["https://ours.example/8gent"], platform: "linux-x64", fetchImpl: f });
		expect(r.version).toBe("0.20.49");
		expect(r.base).toBe("https://ours.example/8gent");
		expect(artifactUrl(r.base, r.version, r.artifact)).toBe(
			"https://ours.example/8gent/releases/v0.20.49/8gent-linux-x64.tar.gz",
		);
	});

	test("a dead first base falls through to the mirror, and says it did", async () => {
		const f = tableFetch({
			"https://mirror.example/stable": { status: 200, body: "0.20.49" },
			"https://mirror.example/stable.json": { status: 200, body: MANIFEST },
		});
		const r = await resolveChannel({
			bases: ["https://ours.example/8gent", "https://mirror.example"],
			platform: "linux-x64",
			fetchImpl: f,
		});
		expect(r.base).toBe("https://mirror.example");
		expect(r.skipped).toHaveLength(1);
		expect(r.skipped[0].why).toContain("404");
	});

	test("RED TEST: every base dead fails loudly, names each attempt, and installs nothing", async () => {
		const f = tableFetch({});
		const bases = [
			"https://ours.example/8gent",
			"https://mirror.example",
			"https://api.github.com/repos/8gi-foundation/8gent-code/releases",
		];
		let thrown: unknown;
		try {
			await resolveChannel({ bases, platform: "linux-x64", fetchImpl: f });
		} catch (err) {
			thrown = err;
		}
		expect(thrown).toBeInstanceOf(ChannelExhausted);
		const e = thrown as ChannelExhausted;
		// every base is named - not just the last one, and not a bare "404"
		expect(e.attempts).toHaveLength(3);
		for (const b of bases) expect(e.message).toContain(b);
		expect(e.message).toContain("Nothing was installed");
	});

	test("a manifest that writes v0.10.7 against a pointer of 0.10.7 resolves - prime's channel does exactly this", async () => {
		const primeShaped = JSON.stringify({ version: "v0.10.7", artifacts: [{ platform: "linux-x64", file: "p.tar.gz", sha256: SHA }] });
		const f = tableFetch({
			"https://ours.example/stable": { status: 200, body: "0.10.7\n" },
			"https://ours.example/stable.json": { status: 200, body: primeShaped },
		});
		const r = await resolveChannel({ bases: ["https://ours.example"], platform: "linux-x64", fetchImpl: f });
		expect(r.version).toBe("0.10.7");
	});

	test("a pointer that disagrees with the manifest is a failure, not a preference", async () => {
		const f = tableFetch({
			"https://ours.example/stable": { status: 200, body: "0.20.50" },
			"https://ours.example/stable.json": { status: 200, body: MANIFEST },
		});
		await expect(resolveChannel({ bases: ["https://ours.example"], platform: "linux-x64", fetchImpl: f })).rejects.toThrow(
			/pointer says 0.20.50 but manifest says 0.20.49/,
		);
	});

	test("no base at all is a programming error, not a silent pass", async () => {
		await expect(resolveChannel({ bases: [], platform: "linux-x64", fetchImpl: tableFetch({}) })).rejects.toThrow();
	});
});

describe("bytes are verified before anything is installed", () => {
	test("matching bytes pass", () => {
		// sha256 of "abc"
		const sha = "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad";
		expect(verifyArtifact(new TextEncoder().encode("abc"), sha).ok).toBe(true);
	});

	test("a mismatch says both halves, so the failure is diagnosable", () => {
		const r = verifyArtifact(new TextEncoder().encode("abc"), "c".repeat(64));
		expect(r.ok).toBe(false);
		if (!r.ok) {
			expect(r.why).toContain("manifest says");
			expect(r.why).toContain("artifact is");
		}
	});
});

describe("the base list puts GitHub last", () => {
	test("ours first, GitHub only as a named mirror", () => {
		const bases = defaultBases({ EIGHT_DOWNLOAD_BASE: "https://dl.example/8gent", EIGHT_GITHUB_MIRROR: "https://gh.example" });
		expect(bases[0]).toBe("https://dl.example/8gent");
		expect(bases[bases.length - 1]).toBe("https://gh.example");
	});

	test("with nothing configured the default base is still not the GitHub API", () => {
		const bases = defaultBases({});
		expect(bases).not.toContain("https://api.github.com");
		expect(bases[0]).toContain("8gi.org");
	});
});
