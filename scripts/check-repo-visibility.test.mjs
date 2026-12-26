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
import { mkdtempSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "bun:test";

import {
	checkAll,
	estateRepos,
	listRepos,
	publicRepos,
	readSettings,
	readToken,
	wslPath,
} from "./check-repo-visibility.mjs";

const ESTATE_OWNERS = ["example-owner", "8gi-foundation"];

describe("the repositories that are public", () => {
	it("finds a public repository", () => {
		const repos = [
			{ full_name: "example-owner/8gent-code", private: false, mirror: true },
			{ full_name: "example-owner/8gent-code-ship", private: true, mirror: false },
		];
		const open = publicRepos(repos);
		expect(open).toHaveLength(1);
		expect(open[0].full_name).toBe("example-owner/8gent-code");
	});

	it("finds a public repository that is not a mirror", () => {
		const repos = [
			{ full_name: "example-owner/thing", private: false, mirror: false },
			{ full_name: "example-owner/other", private: true, mirror: false },
		];
		expect(publicRepos(repos)).toHaveLength(1);
	});

	it("finds nothing when every repository is private", () => {
		const repos = [
			{ full_name: "example-owner/8gent-code", private: true, mirror: false },
			{ full_name: "8gi-foundation/8gent-code", private: true, mirror: true },
		];
		expect(publicRepos(repos)).toEqual([]);
	});

	it("treats a missing private flag as unknown, not as public", () => {
		// A repository the forge did not describe is not evidence that it is
		// published; only `private: false` is.
		const repos = [{ full_name: "example-owner/thing", mirror: false }];
		expect(publicRepos(repos)).toEqual([]);
	});
});

describe("the estate's rule", () => {
	it("holds the estate's own repositories to being private", () => {
		const repos = [
			{ full_name: "example-owner/8gent-code", owner: { login: "example-owner" }, private: false },
			{ full_name: "8gi-foundation/8gi-ops", owner: { login: "8gi-foundation" }, private: true },
		];
		const { estate, open, others } = estateRepos(repos, ESTATE_OWNERS);
		expect(estate).toHaveLength(2);
		expect(open.map((r) => r.full_name)).toEqual(["example-owner/8gent-code"]);
		expect(others).toBe(0);
	});

	it("does not hold a third-party repository to the estate's rule", () => {
		// A scratch copy of somebody else's project is not the estate's leak.
		// It is counted, so the exclusion is visible rather than silent.
		const repos = [
			{ full_name: "example-owner/8gent-code", owner: { login: "example-owner" }, private: true },
			{ full_name: "disler/benchy", owner: { login: "disler" }, private: false },
		];
		const { estate, open, others } = estateRepos(repos, ESTATE_OWNERS);
		expect(open).toEqual([]);
		expect(estate).toHaveLength(1);
		expect(others).toBe(1);
	});

	it("holds an owner written in another case", () => {
		const repos = [{ full_name: "Example-Owner/x", owner: { login: "Example-Owner" }, private: false }];
		expect(estateRepos(repos, ESTATE_OWNERS).open).toHaveLength(1);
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
							{ full_name: "example-owner/8gent-code", owner: { login: "example-owner" }, private: true },
							{ full_name: "disler/benchy", owner: { login: "disler" }, private: false },
						],
					}),
				};
			}
			return {
				ok: true,
				json: async () => ({
					data: [{ full_name: "example-owner/thing", owner: { login: "example-owner" }, private: false }],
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
			expect(results[1].public.map((r) => r.full_name)).toEqual(["example-owner/thing"]);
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
					url: "http://192.0.2.10:3000",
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
		writeFileSync(file, "http://user:s3cr3t-token-value@192.0.2.10%3a3000\n");
		try {
			expect(readToken("/nonexistent-home", { GIT_CREDENTIALS_8GI: file })).toBe(
				"s3cr3t-token-value",
			);
		} finally {
			unlinkSync(file);
		}
	});

	it("translates a Windows path to its WSL path", () => {
		expect(wslPath("C:\\Users\\user")).toBe("/mnt/c/Users/user");
		expect(wslPath("/home/user")).toBe("/home/user");
	});

	it("picks the token whose host matches", () => {
		const file = join(tmpdir(), `vis-credential-host-${process.pid}`);
		writeFileSync(
			file,
			"http://user:token-for-the-record@192.0.2.10%3a3000\n" +
				"http://user:token-for-the-estate@git.8gi.org\n",
		);
		try {
			expect(readToken("/nonexistent-home", { GIT_CREDENTIALS_8GI: file }, "git.8gi.org")).toBe(
				"token-for-the-estate",
			);
			expect(
				readToken("/nonexistent-home", { GIT_CREDENTIALS_8GI: file }, "192.0.2.10"),
			).toBe("token-for-the-record");
		} finally {
			unlinkSync(file);
		}
	});

	it("falls back to the estate's shared token for a host the file does not name", () => {
		const file = join(tmpdir(), `vis-credential-shared-${process.pid}`);
		writeFileSync(file, "http://user:the-shared-token@192.0.2.10%3a3000\n");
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
				await listRepos("http://192.0.2.10:3000", { kind: "token", value: "x" }),
			).toBeNull();
		} finally {
			globalThis.fetch = original;
		}
	});
});

describe("the settings of the machine", () => {
	/** Runs the real check against a stand-in forge that has one open repository of `owner`. */
	async function run(settings, owner = "real-owner") {
		const dir = mkdtempSync(join(tmpdir(), "vis-settings-"));
		const forge = Bun.serve({
			port: 0,
			hostname: "127.0.0.1",
			fetch: () =>
				Response.json({
					data: [{ full_name: `${owner}/code`, owner: { login: owner }, private: false }],
				}),
		});
		if (settings) writeFileSync(join(dir, "estate.json"), settings);
		const url = `http://127.0.0.1:${forge.port}`;
		try {
			const check = Bun.spawn(
				[process.execPath, join(import.meta.dir, "check-repo-visibility.mjs"), "--forge", url],
				{
					env: { PATH: process.env.PATH, HOME: dir, EIGHT_DATA_DIR: dir },
					stdout: "pipe",
					stderr: "pipe",
				},
			);
			const [err, code] = [await new Response(check.stderr).text(), await check.exited];
			return { err, code };
		} finally {
			forge.stop(true);
			rmSync(dir, { recursive: true, force: true });
		}
	}

	it("finds the open copy under the account the machine names", async () => {
		const { err, code } = await run('{"owners": ["real-owner"]}');
		expect(err).toContain("real-owner/code is PUBLIC");
		expect(code).toBe(1);
	});

	it.each([
		["no settings file", null],
		["an empty list", '{"owners": []}'],
		["a file that is not JSON", "owners: real-owner"],
	])("stops with a clear message: %s", async (_what, settings) => {
		const { err, code } = await run(settings);
		expect(err).toContain("NOT CHECKED");
		expect(err).toContain("VISIBILITY_OWNERS");
		expect(code).toBe(3);
	});

	it("does not pass when the named owners have no repository there", async () => {
		const { err, code } = await run('{"owners": ["misspelt"]}');
		expect(err).toContain("NOT CHECKED");
		expect(code).toBe(3);
	});

	it("needs the account and the system of record too, for the whole check", () => {
		const { missing } = readSettings({ VISIBILITY_OWNERS: "a, b", EIGHT_DATA_DIR: "/nonexistent" });
		expect(missing).toHaveLength(2);
		expect(missing.join()).toContain("VISIBILITY_USER");
		expect(missing.join()).toContain("VISIBILITY_RECORD_FORGE");
	});
});
