import { afterAll, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkCalibration, violationsFor } from "./check-compaction-label.mjs";

function fixture() {
	const dir = mkdtempSync(join(tmpdir(), "calibration-"));
	return dir;
}

describe("the compaction's published threshold", () => {
	const dir = fixture();
	afterAll(() => rmSync(dir, { recursive: true, force: true }));

	it("names the reasons an artefact is not fitted on a judgement", () => {
		const noLabel = violationsFor({ name: "compaction-a.json", artefact: { threshold: 0.8 } });
		expect(noLabel.length).toBe(1);
		expect(noLabel[0]).toContain("carries no label");

		const proxy = violationsFor({
			name: "compaction-b.json",
			artefact: { label: { kind: "proxy", column: "overThreshold" } },
		});
		expect(proxy.length).toBe(2);
		expect(proxy[0]).toContain("not a judgement");

		const good = violationsFor({
			name: "compaction-c.json",
			artefact: { label: { kind: "judgement", by: "the principal" } },
		});
		expect(good).toEqual([]);
	});

	it("catches an artefact whose label names no one", () => {
		const out = violationsFor({
			name: "compaction-d.json",
			artefact: { label: { kind: "judgement", by: "  " } },
		});
		expect(out.length).toBe(1);
		expect(out[0]).toContain("who made the judgement");
	});

	it("catches an artefact that is not JSON", () => {
		const out = violationsFor({ name: "compaction-e.json", artefact: null, error: "bad json" });
		expect(out.length).toBe(1);
		expect(out[0]).toContain("cannot be read as JSON");
	});

	it("passes when the published threshold names its judgement", () => {
		const good = mkdtempSync(join(tmpdir(), "calibration-"));
		writeFileSync(
			join(good, "compaction-model.json"),
			JSON.stringify({ threshold: 0.8, label: { kind: "judgement", by: "the principal" } }),
		);
		const result = checkCalibration(good);
		expect(result.artefacts.length).toBe(1);
		expect(result.violations).toEqual([]);
		rmSync(good, { recursive: true, force: true });
	});

	it("fails when the published threshold was fitted on the harness's own behaviour", () => {
		const bad = mkdtempSync(join(tmpdir(), "calibration-"));
		writeFileSync(
			join(bad, "compaction-model.json"),
			JSON.stringify({
				threshold: 0.8,
				label: { kind: "proxy", column: "overThreshold", source: "harness-compaction" },
			}),
		);
		const result = checkCalibration(bad);
		expect(result.violations.length).toBeGreaterThan(0);
		rmSync(bad, { recursive: true, force: true });
	});

	it("leaves the other calibrations alone", () => {
		const other = mkdtempSync(join(tmpdir(), "calibration-"));
		writeFileSync(
			join(other, "llamacpp-hf.co_model.json"),
			JSON.stringify({ blockAbove: 0.5, escalateBand: [0.4, 0.5] }),
		);
		const result = checkCalibration(other);
		expect(result.artefacts.length).toBe(0);
		expect(result.violations).toEqual([]);
		rmSync(other, { recursive: true, force: true });
	});
});
