/**
 * The marker's properties, built from the real ones on this machine.
 *
 * The shapes under test are the ones that exist on disk today, not invented ones: prime's 52-byte line format, and the
 * fact that 8gent's current `update-check.json` carries a timestamp and no version at all.
 */

import { describe, expect, test } from "bun:test";
import { describeInstalled, formatMarker, parseMarker, type Marker } from "./install-marker.ts";

/** Copied from ~/.local/share/prime-agent/.prime-agent-install, 08 Dec 2026. */
const PRIME_REAL = "install-rust.sh channel beta\nversion 0.10.8-beta.11\n";

describe("reading a real prime marker", () => {
	test("the version and channel come out", () => {
		const r = parseMarker(PRIME_REAL);
		expect(r.kind).toBe("ok");
		if (r.kind !== "ok") return;
		expect(r.marker.version).toBe("0.10.8-beta.11");
		expect(r.marker.channel).toBe("beta");
	});

	test("a leading v is accepted, because prime's own bucket writes one", () => {
		const r = parseMarker("channel stable\nversion v0.10.7\n");
		expect(r.kind === "ok" && r.marker.version).toBe("0.10.7");
	});
});

describe("absence and corruption are different answers", () => {
	test("empty means absent, not unreadable", () => {
		expect(parseMarker("").kind).toBe("absent");
		expect(parseMarker("   \n").kind).toBe("absent");
	});

	test("text that is not a marker is unreadable, never absent", () => {
		// "no marker" would make a caller think this is a fresh install; a corrupt one must not borrow that meaning
		for (const bad of ["garbage", "version\n", "channel stable\nversion not-a-version\n", "{}", '{"channel":"stable"}']) {
			const r = parseMarker(bad);
			expect(r.kind).toBe("unreadable");
			if (r.kind === "unreadable") expect(r.why.length).toBeGreaterThan(10);
		}
	});

	test("a truncated JSON marker says why it does not parse", () => {
		const r = parseMarker('{"version":"0.20.48"');
		expect(r.kind).toBe("unreadable");
		if (r.kind === "unreadable") expect(r.why).toContain("does not parse");
	});
});

describe("writing the marker back", () => {
	test("round-trips through format and parse", () => {
		const m: Marker = { version: "0.20.49", channel: "stable", installedAt: Date.parse("2026-12-08T15:00:00Z"), previous: "0.20.48" };
		const r = parseMarker(formatMarker(m));
		expect(r.kind).toBe("ok");
		if (r.kind !== "ok") return;
		expect(r.marker.version).toBe("0.20.49");
		expect(r.marker.channel).toBe("stable");
		expect(r.marker.previous).toBe("0.20.48");
		expect(r.marker.installedAt).toBe(Date.parse("2026-12-08T15:00:00Z"));
	});

	test("the file is small - prime's is 52 bytes and this one should be in the same neighbourhood", () => {
		const text = formatMarker({ version: "0.20.49", channel: "stable", installedAt: Date.parse("2026-12-08T15:00:00Z"), previous: "0.20.48" });
		expect(text.length).toBeLessThan(200);
	});

	test("JSON markers are accepted too, for tooling that prefers them", () => {
		const r = parseMarker('{"version":"v0.20.49","channel":"beta","previous":"0.20.48"}');
		expect(r.kind === "ok" && r.marker.version).toBe("0.20.49");
		expect(r.kind === "ok" && r.marker.channel).toBe("beta");
	});
});

describe("what a person is told", () => {
	test("a full marker names version, channel, date and the rollback", () => {
		const line = describeInstalled({
			kind: "ok",
			marker: { version: "0.20.49", channel: "stable", installedAt: Date.parse("2026-12-08T00:00:00Z"), previous: "0.20.48" },
		});
		expect(line).toContain("8gent v0.20.49");
		expect(line).toContain("stable channel");
		expect(line).toContain("rollback available: v0.20.48");
	});

	test("an absent marker says the binary's built-in version is used", () => {
		const line = describeInstalled({ kind: "absent" });
		expect(line).toContain("no install marker");
		expect(line).toContain("built into this binary");
		expect(line).not.toContain("will not guess");
	});

	test("an unreadable marker carries its reason", () => {
		const line = describeInstalled({ kind: "unreadable", why: "line marker has no usable version" });
		expect(line).toContain("unreadable");
		expect(line).toContain("no usable version");
	});
});
