/**
 * The runner's container boundary must be a checked property.
 *
 * The ways the boundary can be removed, one test each:
 *
 *   1. a host executor
 *   2. a privileged container
 *   3. the host's network
 *   4. the host's Docker socket, or its root filesystem, in the job
 *   5. an image named by a mutable tag
 *   6. a CI image whose own base is a mutable tag
 *
 * And the other half: a config that keeps all of those must pass.
 */
import { describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import {
	EXIT_FAILED,
	EXIT_OK,
	isPinnedImage,
	judgeConfig,
	judgeDockerfile,
	localImages,
	main,
	parseLabels,
	parseOptions,
} from "./check-runner-boundary.mjs";

const SCRIPT = fileURLToPath(new URL("./check-runner-boundary.mjs", import.meta.url));

/** A config that keeps the boundary. */
const GOOD = [
	"runner:",
	"  file: .runner",
	"  labels:",
	"    - ubuntu-latest:docker://8gent-ci:node20?platform=linux/amd64",
	"container:",
	'  options: "--security-opt seccomp=unconfined"',
].join("\n");

/** A config that names its image by digest. */
const PINNED = [
	"runner:",
	"  labels:",
	"    - ubuntu-latest:docker://node:20-bookworm@sha256:" + "a".repeat(64) + "?platform=linux/amd64",
].join("\n");

const LOCAL = ["8gent-ci:node20"];

describe("check-runner-boundary: reading a config", () => {
	it("reads the label name, the executor and the image", () => {
		const labels = parseLabels(GOOD);
		expect(labels).toHaveLength(1);
		expect(labels[0].name).toBe("ubuntu-latest");
		expect(labels[0].executor).toBe("docker");
		expect(labels[0].image).toBe("8gent-ci:node20?platform=linux/amd64");
	});

	it("reads the container options", () => {
		expect(parseOptions(GOOD)).toEqual(["--security-opt seccomp=unconfined"]);
	});

	it("knows which images this repository builds", () => {
		expect(localImages('CI_IMAGE="8gent-ci:node20"\n')).toEqual(["8gent-ci:node20"]);
		expect(localImages('docker build -t 8gent-ci:node20 -f ci/runner/Dockerfile .\n')).toEqual([
			"8gent-ci:node20",
		]);
	});
});

describe("check-runner-boundary: pinning", () => {
	it("accepts a digest", () => {
		expect(isPinnedImage(`node:20-bookworm@sha256:${"a".repeat(64)}`, LOCAL)).toBe(true);
	});

	it("accepts a tag this repository builds", () => {
		expect(isPinnedImage("8gent-ci:node20?platform=linux/amd64", LOCAL)).toBe(true);
	});

	it("refuses a tag that can move", () => {
		expect(isPinnedImage("node:20-bookworm", LOCAL)).toBe(false);
	});
});

describe("check-runner-boundary: judging a config", () => {
	it("passes a config that keeps the boundary", () => {
		expect(judgeConfig("good.yml", GOOD, LOCAL)).toEqual([]);
	});

	it("passes a config whose image is named by digest", () => {
		expect(judgeConfig("pinned.yml", PINNED, LOCAL)).toEqual([]);
	});

	it("reports a host executor", () => {
		const findings = judgeConfig("host.yml", "runner:\n  labels:\n    - ubuntu-latest:host\n", LOCAL);
		expect(findings.some((f) => f.kind === "host-executor")).toBe(true);
	});

	it("reports a privileged runner", () => {
		const findings = judgeConfig("priv.yml", `${GOOD}\nprivileged: true\n`, LOCAL);
		expect(findings.some((f) => f.kind === "privileged")).toBe(true);
	});

	it("reports host networking", () => {
		const findings = judgeConfig("net.yml", `${GOOD}\ncontainer:\n  network: host\n`, LOCAL);
		expect(findings.some((f) => f.kind === "host-network")).toBe(true);
	});

	it("reports the host's Docker socket in the job", () => {
		const findings = judgeConfig(
			"sock.yml",
			['container:', '  options: "-v /var/run/docker.sock:/var/run/docker.sock"'].join("\n"),
			LOCAL,
		);
		expect(findings.some((f) => f.kind === "forbidden-option")).toBe(true);
		expect(findings[0].detail).toContain("Docker socket");
	});

	it("reports a privileged container option", () => {
		const findings = judgeConfig(
			"p.yml",
			['container:', '  options: "--privileged"'].join("\n"),
			LOCAL,
		);
		expect(findings.some((f) => f.kind === "forbidden-option")).toBe(true);
	});

	it("reports an image named by a mutable tag", () => {
		const findings = judgeConfig(
			"tag.yml",
			"runner:\n  labels:\n    - ubuntu-latest:docker://node:20-bookworm\n",
			LOCAL,
		);
		expect(findings.some((f) => f.kind === "mutable-image")).toBe(true);
	});
});

describe("check-runner-boundary: the CI image", () => {
	it("accepts a digest-pinned base", () => {
		expect(judgeDockerfile(`FROM node:20-bookworm@sha256:${"a".repeat(64)}\n`)).toEqual([]);
	});

	it("reports a base named by a tag", () => {
		const findings = judgeDockerfile("FROM node:20-bookworm\n");
		expect(findings).toHaveLength(1);
		expect(findings[0].kind).toBe("mutable-base");
	});
});

describe("check-runner-boundary: the real tree", () => {
	it("finds the boundary holds", () => {
		const result = spawnSync(process.execPath, [SCRIPT], { encoding: "utf8" });
		expect(result.status).toBe(EXIT_OK);
		expect(result.stdout).toContain("the boundary holds");
	});

	it("returns the exit code without exiting", () => {
		expect([0, 2]).toContain(main(["--json"]));
	});
});

describe("check-runner-boundary: the exit code", () => {
	it("is 2 when something would remove the boundary", () => {
		const findings = judgeConfig("bad.yml", "runner:\n  labels:\n    - ubuntu-latest:host\n", LOCAL);
		expect(findings.length > 0).toBe(true);
		expect(EXIT_FAILED).toBe(2);
	});
});
