#!/usr/bin/env node
/**
 * The runner's container boundary is a checked property, not a comment.
 *
 * Why this exists
 * ---------------
 * The runner decides what a job can reach. Three things about its config are
 * the boundary:
 *
 *   1. the EXECUTOR - a container executor keeps a job inside a container; a
 *      host executor runs it as the runner's user, where `runner/.runner` and
 *      `ADMIN-CREDENTIALS.txt` are readable.
 *   2. the CONTAINER OPTIONS - `--privileged`, host networking, or the host's
 *      Docker socket mounted into the job all remove the container's
 *      usefulness as a boundary.
 *   3. the IMAGE - a mutable tag means the bytes a job runs on can change
 *      without anything in this repository changing.
 *
 * All three used to be facts about a file on one machine, described in
 * comments. A comment is not a control: nothing checks it, and a rebuilt box
 * can come back with a different boundary and nothing would say so. The
 * configs now live in `ci/runner/configs`, so the boundary can be READ and
 * CHECKED from the same place that defines it.
 *
 * WHAT THIS CHECKS
 * ----------------
 * For every runner config:
 *
 *   1. every label uses the container executor - no `host`
 *   2. nothing is privileged
 *   3. no host networking
 *   4. the host's Docker socket is not mounted into a job, and neither is the
 *      host's root filesystem
 *   5. every image is named by digest, or is a tag this repository builds from
 *      a digest-pinned Dockerfile
 *   6. that Dockerfile pins its own base by digest
 *
 * Exit codes
 * ----------
 *   0  the boundary holds
 *   2  at least one thing in the configs would remove it
 *   3  a config could not be read, or the runner configs are missing entirely
 *      - an empty measurement is never a pass
 *
 * Usage
 * -----
 *   node scripts/check-runner-boundary.mjs [--json]
 */

import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const EXIT_OK = 0;
export const EXIT_FAILED = 2;
export const EXIT_MALFORMED = 3;

/** Repo root, from this file's own location. */
export const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
/** Where the runner configs live. */
export const CONFIG_DIR = join(REPO_ROOT, "ci", "runner", "configs");
/** The image the CI jobs run on, built by this repository. */
export const DOCKERFILE = join(REPO_ROOT, "ci", "runner", "Dockerfile");
/** The script that builds that image, and so says what this repository builds. */
export const RESTORE_SCRIPT = join(REPO_ROOT, "scripts", "restore-local-services.sh");

/**
 * Options that would remove the container's usefulness as a boundary.
 *
 * The runner itself needs the Docker socket - that is how it creates the job
 * container. What must never happen is the socket being handed to the JOB.
 */
export const FORBIDDEN_OPTIONS = [
	{ pattern: /--privileged/, why: "makes the job container privileged" },
	{ pattern: /--net(?:work)?[= ]+host/, why: "gives the job the host's network" },
	{ pattern: /\/var\/run\/docker\.sock/, why: "mounts the host's Docker socket into the job" },
	{ pattern: /(?:-v|--volume)[= ]+[^"']*:\/(?:\s|"|'|$)/, why: "mounts the host's root filesystem into the job" },
];

/**
 * The labels a config advertises, with the executor each one names.
 *
 * The label line is `<name>:<executor>://<image>` for the container executor
 * and `<name>:<executor>` for anything else - `host` being the one that
 * matters. The two shapes are read separately, because reading the first with
 * a single pattern either swallows the image's `//` or misses the host
 * executor entirely, and both failures are silent.
 */
export function parseLabels(text) {
	const labels = [];
	const lines = text.split("\n");

	// When the config has a `labels:` block, only that block is read: a step
	// named `- name: Checkout` is not a label. With no block, every list item
	// is taken, which is the lenient reading a bare config file needs.
	const blockStart = lines.findIndex((line) => /^\s*labels:\s*$/.test(line));
	const hasBlock = blockStart >= 0;
	const block = [];
	if (hasBlock) {
		for (let i = blockStart + 1; i < lines.length; i += 1) {
			const line = lines[i];
			if (/^\s*-\s/.test(line)) {
				block.push(line);
				continue;
			}
			if (line.trim() === "") continue;
			break;
		}
	}
	const source = hasBlock ? block : lines;

	for (const line of source) {
		const container = /^\s*-\s*([A-Za-z0-9_.-]+):\s*([A-Za-z0-9]+):\/\/\s*(.+?)\s*$/.exec(line);
		if (container) {
			labels.push({ name: container[1], executor: container[2], image: container[3] });
			continue;
		}
		const other = /^\s*-\s*([A-Za-z0-9_.-]+):\s*([A-Za-z0-9]+)\s*$/.exec(line);
		if (other) {
			labels.push({ name: other[1], executor: other[2], image: "" });
			continue;
		}
		// A list item in a labels block that matches neither shape is a label
		// the checker cannot read. It is reported, not skipped: an axis the
		// record cannot answer is unmeasured, never healthy.
		if (hasBlock && /^\s*-\s/.test(line)) {
			labels.push({ name: line.trim(), executor: "", image: "", unreadable: true });
		}
	}
	return labels;
}

/**
 * The container options a config sets, if any.
 *
 * `options` is a single string in the runner's config. It is the one place a
 * host socket or a privileged flag could be smuggled in.
 */
export function parseOptions(text) {
	const options = [];
	for (const line of text.split("\n")) {
		const match = /^\s*options:\s*"?(.+?)"?\s*$/.exec(line);
		if (match) options.push(match[1]);
	}
	return options;
}

/** Is the image named by digest, or by a tag this repository builds? */
export function isPinnedImage(image, localImages) {
	const withoutQuery = image.split("?")[0];
	if (/@sha256:[0-9a-f]{64}$/.test(withoutQuery)) return true;
	// The reference to compare is the image name and its tag, without the
	// registry path. Splitting on the FIRST colon would turn `8gent-ci:node20`
	// into `8gent-ci`, which is a different image and matches nothing.
	const slash = withoutQuery.lastIndexOf("/");
	const reference = slash >= 0 ? withoutQuery.slice(slash + 1) : withoutQuery;
	return localImages.includes(reference);
}

/**
 * The image tags this repository builds.
 *
 * Read from the place that actually builds them - the restore script - so the
 * list cannot drift from what is built. A tag that is NOT in this list has to
 * be named by digest, because nothing in this repository says what it
 * contains.
 */
export function localImages(restoreText) {
	const tags = new Set();
	for (const match of restoreText.matchAll(/^\s*CI_IMAGE="?([A-Za-z0-9._:-]+)"?\s*$/gm)) {
		tags.add(match[1]);
	}
	for (const match of restoreText.matchAll(/docker\s+build[^\n]*?-t\s+"?([A-Za-z0-9._:-]+)"?/g)) {
		tags.add(match[1]);
	}
	return [...tags];
}

/**
 * Judge one runner config.
 *
 * The findings are the ways the boundary would be removed, each naming the
 * config it came from.
 */
export function judgeConfig(name, text, local) {
	const findings = [];
	for (const label of parseLabels(text)) {
		if (label.unreadable) {
			findings.push({
				config: name,
				kind: "unreadable-label",
				detail: `cannot read the label "${label.name}"; a label this checker cannot read is not one it may ignore`,
			});
			continue;
		}
		if (label.executor !== "docker") {
			findings.push({
				config: name,
				kind: "host-executor",
				detail: `"${label.name}" uses the ${label.executor} executor, not the container one`,
			});
		}
		if (!isPinnedImage(label.image, local) && label.image !== "") {
			findings.push({
				config: name,
				kind: "mutable-image",
				detail: `"${label.name}" names its image "${label.image}" by a tag that can move`,
			});
		}
	}
	if (/^\s*privileged:\s*true\s*$/m.test(text)) {
		findings.push({ config: name, kind: "privileged", detail: "the runner is privileged" });
	}
	if (/^\s*network:\s*host\s*$/m.test(text)) {
		findings.push({ config: name, kind: "host-network", detail: "jobs run on the host's network" });
	}
	for (const option of parseOptions(text)) {
		for (const { pattern, why } of FORBIDDEN_OPTIONS) {
			if (pattern.test(option)) {
				findings.push({ config: name, kind: "forbidden-option", detail: `${why}: ${option}` });
			}
		}
	}
	return findings;
}

/**
 * Does the CI image pin its own base?
 *
 * A pinned base is what makes a local image reproducible. A tag base means
 * two builds a week apart can be different images.
 */
export function judgeDockerfile(text) {
	const findings = [];
	const from = /^FROM\s+(.+)$/m.exec(text);
	if (!from) {
		findings.push({ config: "Dockerfile", kind: "no-base", detail: "no FROM line" });
		return findings;
	}
	const reference = from[1].trim();
	if (!/@sha256:[0-9a-f]{64}$/.test(reference.split(/\s+/)[0].split("?")[0])) {
		findings.push({
			config: "Dockerfile",
			kind: "mutable-base",
			detail: `the base image "${reference}" is named by a tag that can move`,
		});
	}
	return findings;
}

/** Run the check. Returns the exit code; never calls `process.exit`. */
export function main(argv = process.argv.slice(2)) {
	const json = argv.includes("--json");
	if (!existsSync(CONFIG_DIR)) {
		console.error("[runner-boundary] no runner configs found - nothing was measured");
		return EXIT_MALFORMED;
	}
	const files = readdirSync(CONFIG_DIR).filter((name) => name.endsWith(".yml")).sort();
	if (files.length === 0) {
		console.error("[runner-boundary] no runner configs found - nothing was measured");
		return EXIT_MALFORMED;
	}
	let local = [];
	try {
		local = localImages(readFileSync(RESTORE_SCRIPT, "utf8"));
	} catch {
		console.error("[runner-boundary] cannot read the restore script");
		return EXIT_MALFORMED;
	}

	const findings = [];
	for (const file of files) {
		findings.push(...judgeConfig(file, readFileSync(join(CONFIG_DIR, file), "utf8"), local));
	}
	findings.push(...judgeDockerfile(readFileSync(DOCKERFILE, "utf8")));

	if (json) {
		process.stdout.write(`${JSON.stringify({ configs: files, findings }, null, 2)}\n`);
	} else if (findings.length === 0) {
		console.log(`[runner-boundary] ${files.length} runner configs, the boundary holds`);
	} else {
		for (const finding of findings) {
			console.log(`[runner-boundary] ${finding.config}: ${finding.detail}`);
		}
	}
	return findings.length > 0 ? EXIT_FAILED : EXIT_OK;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
	process.exit(main());
}
