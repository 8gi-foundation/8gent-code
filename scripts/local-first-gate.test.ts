/**
 * The local-first gate decides whether code that leaves the machine may ship.
 *
 * It had no acceptance suite, and it is the step that makes every pull request
 * on the public repository red - so a regression that makes it fail loudly
 * shows up as CI, and a regression that makes it pass quietly shows up as
 * nothing at all. These tests pin the semantics that matter:
 *
 *   - a live waiver produces a `waived` entry, not a failure
 *   - an expired waiver produces a failure that names the FILE and the EXPIRY
 *     (#188: an expiry must not read as a fault in whatever pull request is open)
 *   - `--no-waivers` still sees the item the waiver was hiding
 *   - a waiver with a malformed ref or expiry is itself a failure, never a pass
 */
import { describe, expect, it } from "bun:test";

import { runGate } from "./local-first-gate.ts";
import type { InstallSite, Sink } from "./local-first-sinks.ts";

const EXPIRED = "2026-11-07";
const LATER = "2026-11-20";

const SINK: Sink = {
	id: "web-search",
	what: "The search words the model writes are sent to DuckDuckGo.",
	mode: "default",
	hosts: ["html.duckduckgo.com"],
	files: ["packages/tools/web.ts"],
	waiver: { ref: "#4912", expires: EXPIRED, why: "decision pending" },
};

const SITE: InstallSite = {
	file: "packages/eight/judge-install.ts",
	max: 1,
	mode: "default",
	why: "the judge message says to run ollama serve",
	waiver: { ref: "#4915", expires: EXPIRED, why: "core must work after one install" },
};

const WEB_FILE = "packages/tools/web.ts";
const WEB_TEXT = 'const url = "https://html.duckduckgo.com/?q=" + encodeURIComponent(q);\n';
const INSTALL_FILE = "packages/eight/judge-install.ts";
const INSTALL_TEXT = 'const hint = "brew install ollama && ollama pull";\n';

describe("an expired waiver is its own failure, and it says where", () => {
	it("names the sink and its files, so it is not read as a fault in the pull request", () => {
		const result = runGate(new Map([[WEB_FILE, WEB_TEXT]]), {
			sinks: [SINK],
			installSites: [],
			today: "2026-11-10",
		});
		expect(result.failures.length).toBeGreaterThan(0);
		const failure = result.failures.find((f) => f.rule === "waiver");
		expect(failure).toBeDefined();
		expect(failure?.detail).toContain("#4912");
		expect(failure?.detail).toContain(EXPIRED);
		// A default sink is a policy statement about a destination, not one file:
		// the message names the sink and every file it may appear in, so the
		// reader is told where to look without being told a guess.
		expect(failure?.detail).toContain('sink "web-search"');
		expect(failure?.detail).toContain(WEB_FILE);
	});

	it("names the file for an install site as well", () => {
		const result = runGate(new Map([[INSTALL_FILE, INSTALL_TEXT]]), {
			sinks: [],
			installSites: [SITE],
			today: "2026-11-10",
		});
		const failure = result.failures.find((f) => f.rule === "waiver");
		expect(failure).toBeDefined();
		expect(failure?.file).toBe(INSTALL_FILE);
		expect(failure?.detail).toContain("#4915");
		expect(failure?.detail).toContain(EXPIRED);
	});

	it("does not report a live waiver as a failure", () => {
		const live: Sink = { ...SINK, waiver: { ...SINK.waiver!, expires: LATER } };
		const result = runGate(new Map([[WEB_FILE, WEB_TEXT]]), {
			sinks: [live],
			installSites: [],
			today: "2026-11-10",
		});
		expect(result.failures.filter((f) => f.rule === "waiver")).toEqual([]);
		expect(result.waived.length).toBeGreaterThan(0);
		expect(result.waived[0].detail).toContain("#4912");
		expect(result.waived[0].detail).toContain(LATER);
	});

	it("still sees the item when waivers are switched off", () => {
		const result = runGate(new Map([[WEB_FILE, WEB_TEXT]]), {
			sinks: [SINK],
			installSites: [],
			noWaivers: true,
			today: "2026-11-10",
		});
		expect(result.failures.some((f) => f.rule === "default-sink")).toBe(true);
		expect(result.failures.some((f) => f.rule === "waiver")).toBe(false);
	});

	it("treats a waiver with no issue ref or no expiry as a failure, never a pass", () => {
		for (const waiver of [
			{ ref: "4912", expires: EXPIRED, why: "no hash" },
			{ ref: "#4912", expires: "07-11-2026", why: "not ISO" },
			{ ref: "#4912", expires: "", why: "no expiry" },
		]) {
			const bad: Sink = { ...SINK, waiver };
			const result = runGate(new Map([[WEB_FILE, WEB_TEXT]]), {
				sinks: [bad],
				installSites: [],
				today: "2026-11-10",
			});
			const failure = result.failures.find((f) => f.rule === "waiver");
			expect(failure).toBeDefined();
			expect(failure?.detail).toContain("waiver needs an issue ref");
		}
	});
});
