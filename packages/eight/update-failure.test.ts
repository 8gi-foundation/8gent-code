/**
 * The properties of the one line a person sees when update cannot reach anything.
 *
 * The last test is the one that matters today: the current message is `Update failed: GitHub releases answered 404`, and it
 * must fail this suite - one vendor, no action, no statement about whether anything was written.
 */

import { describe, expect, test } from "bun:test";
import { isOneLine, updateFailureLine } from "./update-failure.ts";

const TODAYS_SHAPE = [
	{ source: "downloads.8gi.org", why: "stable answered 404" },
	{ source: "GitHub releases", why: "answered 404" },
];

describe("one line", () => {
	test("it is one line even when the reasons are long", () => {
		const line = updateFailureLine([
			{ source: "downloads.8gi.org", why: "x".repeat(400) },
			{ source: "GitHub", why: "y\n".repeat(50) },
		]);
		expect(isOneLine(line)).toBe(true);
		expect(line.length).toBeLessThan(400);
	});

	test("long reasons are truncated per source, not dumped", () => {
		const line = updateFailureLine([{ source: "s", why: "z".repeat(300) }]);
		expect(line).toContain("...");
		// the reason is capped (120 + ellipsis), so a pathological body cannot dominate the line
		expect(line).not.toContain("z".repeat(130));
		expect(isOneLine(line)).toBe(true);
	});

	test("a security-shaped reason keeps its words - 60 chars cut this one mid-phrase and lost the point", () => {
		const line = updateFailureLine([
			{ source: "binary", why: "v0.20.0 has no SHA256SUMS.minisig; refusing unsigned checksums" },
		]);
		expect(line).toContain("refusing unsigned checksums");
	});

	test("a reason with newlines is flattened", () => {
		const line = updateFailureLine([{ source: "s", why: "line one\nline two" }]);
		expect(isOneLine(line)).toBe(true);
		expect(line).toContain("line one line two");
	});
});

describe("it says what a person needs", () => {
	test("every source that was tried is named", () => {
		const line = updateFailureLine(TODAYS_SHAPE);
		expect(line).toContain("downloads.8gi.org");
		expect(line).toContain("GitHub releases");
		expect(line).toContain("2 sources");
	});

	test("it states that nothing was installed", () => {
		expect(updateFailureLine(TODAYS_SHAPE)).toContain("Nothing was installed");
	});

	test("it ends with one action, and the URL is configurable", () => {
		const line = updateFailureLine(TODAYS_SHAPE, { reinstallUrl: "https://example.test/8gent" });
		expect(line).toContain("reinstall from https://example.test/8gent");
		expect(line.trim().endsWith("https://example.test/8gent")).toBe(true);
	});

	test("one source reads as one source", () => {
		const line = updateFailureLine([{ source: "GitHub", why: "answered 404" }]);
		expect(line).toContain("1 source:");
		expect(line).not.toContain("1 sources");
	});

	test("no attempt at all reads like a caller bug, not a network fault", () => {
		const line = updateFailureLine([]);
		expect(line).toContain("no source was tried");
		expect(isOneLine(line)).toBe(true);
	});
});

describe("the message this replaces", () => {
	test("the old dead end would fail these properties", () => {
		const old = "Update failed: GitHub releases answered 404";
		// one vendor, no other source, no statement about the install, no action
		expect(old).not.toContain("Nothing was installed");
		expect(old).not.toContain("reinstall");
		expect(old.split(":").length).toBe(2);

		const now = updateFailureLine(TODAYS_SHAPE);
		expect(now).toContain("GitHub releases");
		expect(now).toContain("downloads.8gi.org");
		expect(now).toContain("Nothing was installed");
		expect(now).toContain("reinstall from");
		// and it is not longer than a line a person will read
		expect(now.length).toBeLessThan(300);
	});
});
