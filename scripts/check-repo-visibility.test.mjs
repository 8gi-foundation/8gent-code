/**
 * The visibility check must catch a public repository.
 *
 * The finding it exists for: an unreleased mirror of the 8GI code was
 * `private: false`. It carried a `.gitleaks.toml`, so the anti-secret
 * protection was in place and the protection that was needed was visibility.
 * A secret scanner stops a secret being pushed; it does not stop the code
 * being read by anyone the forge publishes to.
 *
 * And it must hold the estate's rule on every forge the estate has code on:
 * the forge that carried the public copy was a local scratch mirror, so a
 * check that only read the estate's own forge would have missed it.
 */
import { unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "bun:test";

import {
	ESTATE_OWNERS,
	checkAll,
	estateRepos,
	listRepos,
	publicRepos,
	readToken,
	wslPath,
} from "./check-repo-visibility.mjs";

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

describe("the estate's rule", () => {
	it("holds the estate's own repositories to being private", () => {
		const repos = [
			{ full_name: "artale/8gent-code", owner: { login: "artale" }, private: false },
			{ full_name: "8gi-foundation/8gi-ops", owner: { login: "8gi-foundation" }, private: true },
		];
		const { estate, open, others } = estateRepos(repos);
		expect(estate).toHaveLength(2);
		expect(open.map((r) => r.full_name)).toEqual(["artale/8gent-code"]);
		expect(others).toBe(0);
	});

	it("does not hold a third-party repository to the estate's rule", () => {
		// A scratch copy of somebody else's project is not the estate's leak.
		// It is counted, so the exclusion is visible rather than silent.
		const repos = [
			{ full_name: "artale/8gent-code", owner: { login: "artale" }, private: true },
			{ full_name: "disler/benchy", owner: { login: "disler" }, private: false },
		];
		const { estate, open, others } = estateRepos(repos);
		expect(open).toEqual([]);
		expect(estate).toHaveLength(1);
		expect(others).toBe(1);
	});

	it("knows the estate's organisations", () => {
		expect(ESTATE_OWNERS).toContain("artale");
		expect(ESTATE_OWNERS).toContain("8gi-foundation");
	});
});

describe("every forge the estate has code on", () => {
	it("checks each forge in turn", async () => {
		const original = globalThis.fetch;
		globalThis.fetch = async (url) => {
			if (String(url).includes("localhost:3000")) {
				return {
					ok: true,
					json: async () => ({
						data: [
							{ full_name: "artale/8gent-code", owner: { login: "artale" }, private: true },
							{ full_name: "disler/benchy", owner: { login: "disler" }, private: false },
						],
					}),
				};
			}
			return {
				ok: true,
				json: async () => ({
					data: [{ full_name: "artale/thing", owner: { login: "artale" }, private: false }],
				}),
			};
		};
		try {
			const results = await checkAll([
				{
					name: "the local instance",
					url: "http://localhost:3000",
					credential: { kind: "basic", value: "x" },
					owners: ESTATE_OWNERS,
				},
				{
					name: "git.8gi.org",
					url: "https://git.8gi.org",
					credential: { kind: "token", value: "y" },
					owners: ESTATE_OWNERS,
				},
			]);
			expect(results).toHaveLength(2);
			expect(results[0].error).toBeNull();
			expect(results[0].public).toEqual([]);
			expect(results[0].others).toBe(1);
			expect(results[1].public.map((r) => r.full_name)).toEqual(["artale/thing"]);
		} finally {
			globalThis.fetch = original;
		}
	});

	it("records a forge it could not read, and does not call it clean", async () => {
		const original = globalThis.fetch;
		globalThis.fetch = async () => ({ ok: false, status: 403, json: async () => ({}) });
		try {
			const results = await checkAll([
				{
					name: "the unreachable one",
					url: "http://100.113.137.105:3000",
					credential: { kind: "token", value: "" },
					owners: ESTATE_OWNERS,
				},
			]);
			expect(results[0].error).toContain("could not be read");
			expect(results[0].public).toEqual([]);
		} finally {
			globalThis.fetch = original;
		}
	});
});

describe("the credential", () => {
	it("is empty when there is no credential file", () => {
		expect(readToken("/nonexistent-home")).toBe("");
	});

	it("reads the token out of a file that carries a scheme and a user", () => {
		// The file holds `http://user:token@host`. Reading the scheme as the
		// user takes the wrong token and the forge answers 403.
		const file = join(tmpdir(), `vis-credential-${process.pid}`);
		writeFileSync(file, "http://artale:s3cr3t-token-value@100.113.137.105%3a3000\n");
		try {
			expect(readToken("/nonexistent-home", { GIT_CREDENTIALS_8GI: file })).toBe(
				"s3cr3t-token-value",
			);
		} finally {
			unlinkSync(file);
		}
	});

	it("translates a Windows path to its WSL path", () => {
		expect(wslPath("C:\\Users\\Artale")).toBe("/mnt/c/Users/Artale");
		expect(wslPath("/home/artale")).toBe("/home/artale");
	});

	it("picks the token whose host matches", () => {
		const file = join(tmpdir(), `vis-credential-host-${process.pid}`);
		writeFileSync(
			file,
			"http://artale:token-for-the-record@100.113.137.105%3a3000\n" +
				"http://artale:token-for-the-estate@git.8gi.org\n",
		);
		try {
			expect(readToken("/nonexistent-home", { GIT_CREDENTIALS_8GI: file }, "git.8gi.org")).toBe(
				"token-for-the-estate",
			);
			expect(
				readToken("/nonexistent-home", { GIT_CREDENTIALS_8GI: file }, "100.113.137.105"),
			).toBe("token-for-the-record");
		} finally {
			unlinkSync(file);
		}
	});

	it("falls back to the estate's shared token for a host the file does not name", () => {
		const file = join(tmpdir(), `vis-credential-shared-${process.pid}`);
		writeFileSync(file, "http://artale:the-shared-token@100.113.137.105%3a3000\n");
		try {
			expect(readToken("/nonexistent-home", { GIT_CREDENTIALS_8GI: file }, "git.8gi.org")).toBe(
				"the-shared-token",
			);
		} finally {
			unlinkSync(file);
		}
	});

	it("treats a forge that does not answer as unreadable, not as clean", async () => {
		const original = globalThis.fetch;
		globalThis.fetch = async () => {
			throw new Error("ETIMEDOUT");
		};
		try {
			expect(
				await listRepos("http://100.113.137.105:3000", { kind: "token", value: "x" }),
			).toBeNull();
		} finally {
			globalThis.fetch = original;
		}
	});
});
