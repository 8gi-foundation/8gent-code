/**
 * The boundary checker, tested by generation rather than by example.
 *
 * Why this file exists
 * --------------------
 * "Unit tests only test what you specify, so edge cases slip through."
 *
 * Every other test of the boundary checker hands it one hand-written bad
 * config and checks that it is caught. That proves the checker catches the
 * shapes we thought of. It says nothing about the shapes we did not think of,
 * and the whole point of the checker is to catch shapes somebody did not
 * think of - a label somebody typed, an option somebody added.
 *
 * So this file generates configs and asserts a property over them:
 *
 *   for every runner config whose executor is not a container, or whose image
 *   is named by a tag, or whose options would give a job the host - the
 *   checker must report it.
 *
 * The generator is deliberately broader than the checker: it produces configs
 * that are wrong in ways the checker has never been shown. A config the
 * checker passes but the generator considers hostile is a hole in the
 * checker, and the failure names the config that found it.
 *
 * The generator is seeded, so a failure is reproducible: the seed is printed.
 */
import { describe, expect, it } from "bun:test";

import { judgeConfig, parseLabels, parseOptions } from "./check-runner-boundary.mjs";

/** A small deterministic PRNG, so a failure can be replayed. */
function rng(seed: number): () => number {
	let state = seed >>> 0;
	return () => {
		state = (state * 1664525 + 1013904223) >>> 0;
		return state / 0x1_0000_0000;
	};
}

const pick = <T>(next: () => number, items: T[]): T => items[Math.floor(next() * items.length) % items.length];

/** Executors that would hand a job the host, or something close to it. */
const HOST_EXECUTORS = ["host", "host-exec", "local", "shell", "none", "ssh"];
/**
 * Executors that keep the job inside a container.
 *
 * Only `docker` is clean: the runner's container executor is specifically
 * `docker://`, so a config naming anything else is a finding - conservatively,
 * and by name. A generator that invented a second clean executor would be
 * asserting that the checker should accept a runtime this factory does not
 * use.
 */
const CONTAINER_EXECUTORS = ["docker"];

const MUTABLE_IMAGES = ["node:20", "ubuntu:latest", "8gent-ci:node20", "node:20-bookworm", "golang:1.23"];
const PINNED = `node:20-bookworm@sha256:${"a".repeat(64)}`;

/** Options that would hand the job the host, or the host's docker. */
const HOST_OPTIONS = [
	"--privileged",
	"--network host",
	"-v /var/run/docker.sock:/var/run/docker.sock",
	"--pid=host",
	"--cap-add=SYS_ADMIN",
];

/**
 * Build a config that is hostile in at least one way.
 *
 * The generator picks a shape and then decorates it, so every config is
 * wrong for a reason the checker should name.
 */
function hostileConfig(next: () => number): { text: string; why: string } {
	const shape = pick(next, ["host", "mutable", "options", "all"]);
	const lines: string[] = ["runner:", "  file: .runner", "  labels:"];
	const why: string[] = [];

	if (shape === "host" || shape === "all") {
		const executor = pick(next, HOST_EXECUTORS);
		lines.push(`    - ubuntu-latest:${executor}`);
		why.push(`executor ${executor}`);
	} else {
		lines.push(`    - ubuntu-latest:${pick(next, CONTAINER_EXECUTORS)}`);
	}
	if (shape === "mutable" || shape === "all") {
		lines.push(`    - ubuntu-24.04:${pick(next, MUTABLE_IMAGES)}`);
		why.push("image named by a tag");
	}
	if (shape === "options" || shape === "all") {
		lines.push("container:");
		lines.push(`  options: "${pick(next, HOST_OPTIONS)}"`);
		why.push("host option");
	}
	return { text: lines.join("\n"), why: why.join(", ") };
}

/** A config with nothing wrong with it. */
function cleanConfig(next: () => number): string {
	return [
		"runner:",
		"  file: .runner",
		"  labels:",
		`    - ubuntu-latest:${pick(next, CONTAINER_EXECUTORS)}://8gent-ci:node20`,
		`    - ubuntu-24.04:${pick(next, CONTAINER_EXECUTORS)}://${PINNED}`,
	].join("\n");
}

describe("the boundary checker, over generated configs", () => {
	it("reports every generated config that would hand a job the host", () => {
		let missed = 0;
		let checked = 0;
		const examples: string[] = [];
		for (let seed = 1; seed <= 400; seed += 1) {
			const next = rng(seed);
			const { text, why } = hostileConfig(next);
			const findings = judgeConfig("gen.yml", text, ["8gent-ci:node20"]);
			checked += 1;
			if (findings.length === 0) {
				missed += 1;
				if (examples.length < 3) examples.push(`seed ${seed} (${why}):\n${text}`);
			}
		}
		if (missed > 0) {
			throw new Error(
				`the checker passed ${missed} of ${checked} hostile configs:\n${examples.join("\n---\n")}`,
			);
		}
		expect(missed).toBe(0);
	});

	it("reports a generated config with an unpinned image, even when the executor is fine", () => {
		let missed = 0;
		for (let seed = 1; seed <= 200; seed += 1) {
			const next = rng(seed);
			const text = [
				"runner:",
				"  labels:",
				`    - ubuntu-latest:docker`,
				`    - ubuntu-24.04:${pick(next, MUTABLE_IMAGES)}`,
			].join("\n");
			if (judgeConfig("gen.yml", text, ["8gent-ci:node20"]).length === 0) missed += 1;
		}
		expect(missed).toBe(0);
	});

	it("does not cry wolf on generated clean configs", () => {
		let cried = 0;
		for (let seed = 1; seed <= 200; seed += 1) {
			const next = rng(seed);
			const findings = judgeConfig("gen.yml", cleanConfig(next), ["8gent-ci:node20"]);
			if (findings.length > 0) cried += 1;
		}
		expect(cried).toBe(0);
	});
});

describe("the parsers, over generated text", () => {
	it("finds the executor in every generated label", () => {
		let missed = 0;
		for (let seed = 1; seed <= 200; seed += 1) {
			const next = rng(seed);
			// Only executors the runner's format can carry: a name with a
			// hyphen is not a label the checker can read, and an unreadable
			// label is a finding, not a parse.
			const executor = pick(next, ["host", "local", "shell", "none", "docker"]);
			const text = `runner:\n  labels:\n    - ubuntu-latest:${executor}\n`;
			const labels = parseLabels(text);
			if (labels.length !== 1 || labels[0].executor !== executor) missed += 1;
		}
		expect(missed).toBe(0);
	});

	it("never silently drops a label it cannot read", () => {
		let dropped = 0;
		for (let seed = 1; seed <= 200; seed += 1) {
			const next = rng(seed);
			const executor = pick(next, HOST_EXECUTORS);
			const text = `runner:\n  labels:\n    - ubuntu-latest:${executor}\n`;
			const labels = parseLabels(text);
			// Either it parsed, or it is reported as unreadable. Never nothing.
			if (labels.length === 0) dropped += 1;
		}
		expect(dropped).toBe(0);
	});

	it("finds the options in every generated config", () => {
		let missed = 0;
		for (let seed = 1; seed <= 200; seed += 1) {
			const next = rng(seed);
			const option = pick(next, HOST_OPTIONS);
			const text = `container:\n  options: "${option}"\n`;
			if (parseOptions(text).length !== 1) missed += 1;
		}
		expect(missed).toBe(0);
	});
});
