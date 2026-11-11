/**
 * The factory's CI must be runnable by the runners the factory actually has.
 *
 * The properties pinned here:
 *
 *   1. a job asking for a label nobody advertises is a gap
 *   2. a job that needs a docker daemon inside the job is a gap
 *   3. a job gated to GitHub is not a gap - that is the fix
 *   4. a matrix this file cannot resolve is unmeasured, never a pass
 *   5. a host executor is reported, so it cannot be introduced quietly
 */
import { describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import {
	EXIT_FAILED,
	EXIT_OK,
	checkCapabilities,
	main,
	parseMatrixOs,
	parseRunnerLabels,
	parseWorkflowJobs,
	requestedLabels,
} from "./check-ci-capabilities.mjs";

const SCRIPT = fileURLToPath(new URL("./check-ci-capabilities.mjs", import.meta.url));

const CONTAINERS = [
	{ name: "ubuntu-latest", executor: "docker", target: "docker://8gent-ci:node20" },
];

describe("check-ci-capabilities: runner labels", () => {
	it("reads the label name, not the image", () => {
		const labels = parseRunnerLabels(
			["runner:", "  labels:", "    - ubuntu-latest:docker://8gent-ci:node20?platform=linux/amd64"].join("\n"),
		);
		expect(labels).toHaveLength(1);
		expect(labels[0].name).toBe("ubuntu-latest");
		expect(labels[0].executor).toBe("docker");
	});

	it("sees a host executor for what it is", () => {
		const labels = parseRunnerLabels("    - ubuntu-latest:host\n");
		expect(labels[0].executor).toBe("host");
	});
});

describe("check-ci-capabilities: workflow jobs", () => {
	const WORKFLOW = [
		"name: Linux",
		"on: [push]",
		"jobs:",
		"  linux:",
		"    runs-on: ubuntu-latest",
		"    steps:",
		"      - name: Docker is up",
		"        run: docker info --format 'docker {{.ServerVersion}}'",
		"",
	].join("\n");

	it("finds the job and what it needs", () => {
		const jobs = parseWorkflowJobs(WORKFLOW);
		expect(jobs).toHaveLength(1);
		expect(jobs[0].name).toBe("linux");
		expect(jobs[0].runsOn).toBe("ubuntu-latest");
		expect(jobs[0].needsDocker).toBe(true);
		expect(jobs[0].gated).toBe(false);
	});

	it("does not call a job that only mentions docker a docker job", () => {
		const jobs = parseWorkflowJobs(
			["jobs:", "  build:", "    runs-on: ubuntu-latest", "    steps:", "      - run: echo docker is nice"].join("\n"),
		);
		expect(jobs[0].needsDocker).toBe(false);
	});

	it("sees a job that is gated to GitHub", () => {
		const jobs = parseWorkflowJobs(
			[
				"jobs:",
				"  linux:",
				"    runs-on: ubuntu-latest",
				"    if: github.server_url == 'https://github.com'",
				"    steps:",
				"      - run: docker build .",
			].join("\n"),
		);
		expect(jobs[0].gated).toBe(true);
	});

	it("sees a gate that sits in a folded condition", () => {
		// `if: >-` keeps its expression on the following, more-indented
		// lines, so the gate is not on the `if:` line itself.
		const jobs = parseWorkflowJobs(
			[
				"jobs:",
				"  linux:",
				"    runs-on: ubuntu-latest",
				"    if: >-",
				"      (github.event_name != 'workflow_run')",
				"      && github.server_url == 'https://github.com'",
				"    steps:",
				"      - run: docker build .",
			].join("\n"),
		);
		expect(jobs[0].gated).toBe(true);
	});

	it("does not mistake an unfolded condition for a gate", () => {
		const jobs = parseWorkflowJobs(
			[
				"jobs:",
				"  linux:",
				"    runs-on: ubuntu-latest",
				"    if: github.event_name == 'push'",
				"    steps:",
				"      - run: docker build .",
			].join("\n"),
		);
		expect(jobs[0].gated).toBe(false);
	});

	it("refuses a file with no jobs section", () => {
		expect(() => parseWorkflowJobs("name: nothing\n")).toThrow();
	});

	it("sees a docker command inside a run block", () => {
		const jobs = parseWorkflowJobs(
			[
				"jobs:",
				"  linux:",
				"    runs-on: ubuntu-latest",
				"    steps:",
				"      - name: Docker is up",
				"        run: |",
				"          docker info --format 'docker {{.ServerVersion}}' \\",
				"            || { echo 'no daemon'; exit 1; }",
			].join("\n"),
		);
		expect(jobs[0].needsDocker).toBe(true);
	});

	it("does not read a docker command out of a comment", () => {
		const jobs = parseWorkflowJobs(
			[
				"jobs:",
				"  build:",
				"    runs-on: ubuntu-latest",
				"    steps:",
				"      # the old step ran docker build -t x .",
				"      - run: echo hi",
			].join("\n"),
		);
		expect(jobs[0].needsDocker).toBe(false);
	});

	it("sees a reusable workflow call, which has no runner of its own", () => {
		const jobs = parseWorkflowJobs(
			["jobs:", "  call:", "    uses: ./.github/workflows/other.yml"].join("\n"),
		);
		expect(jobs[0].uses).toBe("./.github/workflows/other.yml");
		expect(jobs[0].runsOn).toBeNull();
	});
});

describe("check-ci-capabilities: matrices", () => {
	it("reads a matrix written inline", () => {
		expect(parseMatrixOs("      os: [ubuntu-latest, windows-latest]")).toEqual([
			"ubuntu-latest",
			"windows-latest",
		]);
	});

	it("reads a matrix written as a list", () => {
		expect(parseMatrixOs("      os:\n        - ubuntu-latest\n        - macos-latest\n")).toEqual([
			"ubuntu-latest",
			"macos-latest",
		]);
	});

	it("says it cannot resolve a matrix it does not know", () => {
		const asked = requestedLabels(
			{ runsOn: "${{ matrix.os }}", gated: false, needsDocker: false },
			"jobs:\n  x:\n    runs-on: ${{ matrix.os }}\n",
		);
		expect(asked.measured).toBe(false);
		expect(asked.labels).toEqual([]);
	});

	it("reads a matrix written as include entries", () => {
		expect(
			parseMatrixOs("      matrix:\n        include:\n          - os: ubuntu-latest\n          - os: windows-latest\n"),
		).toEqual(["ubuntu-latest", "windows-latest"]);
	});
});

describe("check-ci-capabilities: judging a job", () => {
	it("reports a job asking for a label nobody advertises", () => {
		const findings = checkCapabilities(
			[{ name: "mac", runsOn: "macos-latest", gated: false, needsDocker: false }],
			CONTAINERS,
		);
		expect(findings).toHaveLength(1);
		expect(findings[0].kind).toBe("no-runner");
		expect(findings[0].detail).toContain("macos-latest");
	});

	it("reports a job that needs a daemon inside the job", () => {
		const findings = checkCapabilities(
			[{ name: "linux", runsOn: "ubuntu-latest", gated: false, needsDocker: true }],
			CONTAINERS,
		);
		expect(findings).toHaveLength(1);
		expect(findings[0].kind).toBe("no-daemon");
	});

	it("does not report a job that is gated to GitHub", () => {
		const findings = checkCapabilities(
			[{ name: "linux", runsOn: "ubuntu-latest", gated: true, needsDocker: true }],
			CONTAINERS,
		);
		expect(findings).toEqual([]);
	});

	it("reports a host executor rather than ignoring it", () => {
		const findings = checkCapabilities([], [
			{ name: "ubuntu-latest", executor: "host", target: "host", source: "runner-x.yml" },
		]);
		expect(findings).toHaveLength(1);
		expect(findings[0].kind).toBe("host-executor");
	});

	it("reports an unresolvable matrix as unmeasured, not as a pass", () => {
		const findings = checkCapabilities(
			[{ name: "m", runsOn: "${{ matrix.os }}", gated: false, needsDocker: false }],
			CONTAINERS,
			"jobs:\n  m:\n    runs-on: ${{ matrix.os }}\n",
		);
		expect(findings).toHaveLength(1);
		expect(findings[0].kind).toBe("unmeasured");
	});

	it("says nothing about a reusable workflow call", () => {
		const findings = checkCapabilities(
			[{ name: "call", runsOn: null, gated: false, needsDocker: false, uses: "./.github/workflows/x.yml" }],
			CONTAINERS,
		);
		expect(findings).toEqual([]);
	});
});

describe("check-ci-capabilities: the real tree", () => {
	it("runs and reports what it finds", () => {
		const result = spawnSync(process.execPath, [SCRIPT], { encoding: "utf8" });
		// It may pass or fail on the tree as it stands; what it must never do
		// is report a success it did not measure.
		expect([0, 2]).toContain(result.status);
		expect(result.stdout).toContain("runners advertise:");
	});

	it("returns the exit code without exiting", () => {
		const code = main(["--json"]);
		expect([0, 2]).toContain(code);
	});
});
