/**
 * The visibility check must catch a public repository.
 *
 * The finding it exists for: an unreleased mirror of the 8GI code was
 * `private: false`. It carried a `.gitleaks.toml`, so the anti-secret
 * protection was in place and the protection that was needed was visibility.
 * A secret scanner stops a secret being pushed; it does not stop the code
 * being read by anyone the forge publishes to.
 */
import { describe, expect, it } from "bun:test";

import { publicRepos, readToken } from "./check-repo-visibility.mjs";

describe("the repositories that are public", () => {
	it("finds a public repository", () => {
		const repos = [
			{ full_name: "artale/8gent-code", private: false, mirror: true },
			{ full_name: "artale/8gent-code-ship", private: true, mirror: false },
		];
		const open = publicRepos(repos);
		expect(open).toHaveLength(1);
		expect(open[0].full_name).toBe("artale/8gent-code");
	});

	it("finds a public repository that is not a mirror", () => {
		const repos = [
			{ full_name: "artale/thing", private: false, mirror: false },
			{ full_name: "artale/other", private: true, mirror: false },
		];
		expect(publicRepos(repos)).toHaveLength(1);
	});

	it("finds nothing when every repository is private", () => {
		const repos = [
			{ full_name: "artale/8gent-code", private: true, mirror: false },
			{ full_name: "8gi-foundation/8gent-code", private: true, mirror: true },
		];
		expect(publicRepos(repos)).toEqual([]);
	});

	it("treats a missing private flag as unknown, not as public", () => {
		// A repository the forge did not describe is not evidence that it is
		// published; only `private: false` is.
		const repos = [{ full_name: "artale/thing", mirror: false }];
		expect(publicRepos(repos)).toEqual([]);
	});
});

describe("the token", () => {
	it("is empty when there is no credential file", () => {
		expect(readToken("/nonexistent-home")).toBe("");
	});
});
