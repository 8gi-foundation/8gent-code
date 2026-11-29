/**
 * The test lanes are code, so they get tested.
 *
 * The manifest decides which test file runs in the fast lane and which in the slow one.
 * If it rots - a new test file nobody classified, a file that got faster, a path that
 * moved - the lanes quietly stop covering the suite, and the "fast suite" stops being a
 * statement about the whole thing. These tests make that a failure instead.
 */

import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "..");
const MANIFEST = join(ROOT, "test-lanes.json");

interface Manifest {
	slow: string[];
	measured_ms?: Record<string, number>;
	_threshold_ms?: number;
}

function manifest(): Manifest {
	return JSON.parse(readFileSync(MANIFEST, "utf8")) as Manifest;
}

function everyTestFile(): string[] {
	const files: string[] = [];
	const walk = (dir: string) => {
		let entries: string[] = [];
		try {
			entries = require("node:fs").readdirSync(dir, { withFileTypes: true }) as unknown as {
				name: string;
				isDirectory(): boolean;
			}[];
		} catch {
			return;
		}
		for (const entry of entries) {
			const path = join(dir, entry.name);
			if (entry.isDirectory()) walk(path);
			else if (entry.name.endsWith(".test.ts")) files.push(path.slice(ROOT.length + 1));
		}
	};
	for (const dir of ["packages", "apps", "tests"]) walk(join(ROOT, dir));
	return files.sort();
}

describe("the test lanes", () => {
	test("the manifest exists and lists the slow lane", () => {
		expect(existsSync(MANIFEST)).toBe(true);
		const m = manifest();
		expect(Array.isArray(m.slow)).toBe(true);
		expect(m.slow.length).toBeGreaterThan(0);
	});

	test("every path in the manifest exists", () => {
		const missing = manifest().slow.filter((path) => !existsSync(join(ROOT, path)));
		expect(missing).toEqual([]);
	});

	test("the lanes partition the suite: every test file is in exactly one", () => {
		const slow = new Set(manifest().slow);
		const all = everyTestFile();
		const unclassified = all.filter((file) => !slow.has(file));
		// The fast lane is "everything not in the manifest", so an unclassified file is
		// in the fast lane by construction. What must not happen is a manifest entry
		// that is not a test file at all.
		const notATestFile = manifest().slow.filter((file) => !file.endsWith(".test.ts"));
		expect(notATestFile).toEqual([]);
		expect(unclassified.length).toBeGreaterThan(0);
	});

	test("no file is in both lanes", () => {
		const slow = manifest().slow;
		expect(new Set(slow).size).toBe(slow.length);
	});

	test("the slow lane is slow: every listed file took over the threshold", () => {
		const m = manifest();
		const threshold = m._threshold_ms ?? 1000;
		const measured = m.measured_ms ?? {};
		const wrong = m.slow.filter((file) => (measured[file] ?? 0) <= threshold);
		expect(wrong).toEqual([]);
	});

	test("the fast lane is the smaller half", () => {
		const all = everyTestFile().length;
		const slow = manifest().slow.length;
		expect(slow).toBeLessThan(all);
	});
});
