/**
 * The sandbox boundary must be able to see the caller's source tree, must run
 * a pinned image, and must not put a secret on the command line.
 *
 * The finding it exists for (#12): three properties of the boundary itself.
 * None was a vulnerability that day, and all three matter the moment the RSI
 * loop routes through it - which is the intended end state.
 *
 * 1. The container could not see the benchmark suite. One directory was
 *    mounted, so a caller that needed a test file living elsewhere in the tree
 *    could not express it, and the failure read as a scoring failure rather
 *    than a mount failure.
 * 2. The image was `oven/bun:latest` - a mutable tag deciding what executes
 *    untrusted code.
 * 3. Secrets reached the container on the command line, where they sit in the
 *    host process list for the life of the container.
 */
import { describe, expect, it } from "bun:test";

import { SANDBOX_IMAGE, buildDockerArgs } from "./sandbox.js";

const BASE = { allowNetwork: false, env: {} as Record<string, string> };

describe("the docker boundary's arguments", () => {
	it("mounts the caller's source tree read-only, at the path it has on the host", () => {
		const args = buildDockerArgs("echo hi", { ...BASE, readPaths: ["/src/tree"] }, "/work", null);
		expect(args).toContain("/src/tree:/src/tree:ro");
	});

	it("mounts every read path, and none of them writable", () => {
		const args = buildDockerArgs(
			"echo hi",
			{ ...BASE, readPaths: ["/src/a", "/src/b"] },
			"/work",
			null,
		);
		const mounts = args.filter((_, i) => args[i] === "-v");
		expect(mounts).toHaveLength(3);
		for (const mount of mounts) {
			if (mount.startsWith("/src/")) expect(mount.endsWith(":ro")).toBe(true);
		}
	});

	it("runs a pinned image, not a tag", () => {
		const args = buildDockerArgs("echo hi", BASE, "/work", null);
		const image = args[args.indexOf("sh") - 1];
		expect(image).toBe(SANDBOX_IMAGE);
		expect(image).toContain("@sha256:");
		expect(image).not.toContain(":latest");
	});

	it("does not put an environment value on the command line", () => {
		const args = buildDockerArgs("echo hi", BASE, "/work", "/tmp/env-file");
		const line = args.join(" ");
		expect(line).not.toContain("-e ");
		expect(line).not.toContain("DEEPSEEK_API_KEY");
		expect(args).toContain("--env-file");
		expect(args[args.indexOf("--env-file") + 1]).toBe("/tmp/env-file");
	});

	it("keeps the network off by default", () => {
		const args = buildDockerArgs("echo hi", BASE, "/work", null);
		expect(args[args.indexOf("--network") + 1]).toBe("none");
	});

	it("leaves the network on only when asked", () => {
		const args = buildDockerArgs("echo hi", { ...BASE, allowNetwork: true }, "/work", null);
		expect(args).not.toContain("--network");
	});

	it("mounts the scratch directory as the working directory", () => {
		const args = buildDockerArgs("echo hi", BASE, "/tmp/scratch", null);
		expect(args[args.indexOf("-v") + 1]).toBe("/tmp/scratch:/work");
		expect(args[args.indexOf("-w") + 1]).toBe("/work");
	});
});
