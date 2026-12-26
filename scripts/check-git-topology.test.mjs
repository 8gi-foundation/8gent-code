#!/usr/bin/env node
import { afterAll, describe, expect, it } from "bun:test";
/**
 * The topology check's own tests.
 *
 * Every case here is a falsification: a clone in a shape that must be
 * refused, and the refusal named. A test that only ever asserts the happy
 * path would pass against a check that reports nothing.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
	DISABLED,
	effectivePushUrl,
	hasEmbeddedCredential,
	main,
	remotesFrom,
	violationsFor,
} from "./check-git-topology.mjs";

const CANONICAL = "https://git.8gi.org/example-owner/8gent-code-ship.git";

const DECLARATION = {
	canonicalPushUrl: CANONICAL,
	repos: [
		{ instance: "vps", path: "example-owner/8gent-code-ship", url: CANONICAL, canonical: true },
		{
			instance: "box",
			path: "example-owner/8gent-code",
			url: "http://localhost:3000/example-owner/8gent-code.git",
		},
	],
};

const tempDirs = [];

function tempRepo() {
	const dir = mkdtempSync(join(tmpdir(), "git-topology-"));
	tempDirs.push(dir);
	execFileSync("git", ["init", "-q"], { cwd: dir });
	return dir;
}

function declare(dir, declaration) {
	mkdirSync(join(dir, "config"), { recursive: true });
	writeFileSync(join(dir, "config", "git-topology.json"), JSON.stringify(declaration, null, 2));
}

function remote(name, url, pushUrl) {
	return { name, url, pushUrl: pushUrl || "" };
}

afterAll(() => {
	for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

describe("the effective push url", () => {
	it("is the push url when there is one", () => {
		expect(effectivePushUrl(remote("forge", "https://a/b.git", "https://c/d.git"))).toBe(
			"https://c/d.git",
		);
	});

	it("is the fetch url when there is no push url, which is git's own rule", () => {
		expect(effectivePushUrl(remote("forge", "https://a/b.git"))).toBe("https://a/b.git");
	});
});

describe("the remotes git names", () => {
	it("are read from the config output, names with dots included", () => {
		const remotes = remotesFrom(
			[
				"remote.forge.url https://git.8gi.org/example-owner/8gent-code-ship.git",
				"remote.forge.pushurl DISABLED",
				"remote.my.remote.url https://elsewhere/x.git",
			].join("\n"),
		);
		expect(remotes.map((r) => r.name)).toEqual(["forge", "my.remote"]);
		expect(remotes[0].pushUrl).toBe(DISABLED);
		expect(remotes[1].url).toBe("https://elsewhere/x.git");
	});
});

describe("a credential in a remote url", () => {
	it("is recognised", () => {
		expect(hasEmbeddedCredential("http://user:secret@localhost:3000/a/b.git")).toBe(true);
		expect(hasEmbeddedCredential("https://git.8gi.org/a/b.git")).toBe(false);
		expect(hasEmbeddedCredential("https://user@git.8gi.org/a/b.git")).toBe(false);
	});
});

describe("a clone that agrees with the declaration", () => {
	it("has no violations", () => {
		const violations = violationsFor({
			remotes: [
				remote("forge", CANONICAL),
				remote("gh", "https://github.com/8gi-foundation/8gent-code.git", DISABLED),
			],
			declaration: DECLARATION,
		});
		expect(violations).toEqual([]);
	});
});

describe("a clone that can push somewhere undeclared", () => {
	it("is told so, and the remote is named", () => {
		const violations = violationsFor({
			remotes: [
				remote("forge", CANONICAL),
				remote("gh", "https://github.com/8gi-foundation/8gent-code.git"),
			],
			declaration: DECLARATION,
		});
		expect(violations.length).toBe(1);
		expect(violations[0]).toContain("gh");
		expect(violations[0]).toContain("github.com");
	});

	it("is told so even when the target is a declared repository", () => {
		const violations = violationsFor({
			remotes: [
				remote("forge", CANONICAL),
				remote("local", "http://localhost:3000/example-owner/8gent-code.git"),
			],
			declaration: DECLARATION,
		});
		expect(violations.length).toBe(1);
		expect(violations[0]).toContain("local");
		expect(violations[0]).toContain("declared repository");
	});
});

describe("a clone that carries a credential in a remote url", () => {
	it("is told so", () => {
		const violations = violationsFor({
			remotes: [
				remote("forge", CANONICAL),
				remote("lf2", "http://user:secret@localhost:3000/example-owner/8gent-code.git", DISABLED),
			],
			declaration: DECLARATION,
		});
		expect(violations.length).toBe(1);
		expect(violations[0]).toContain("lf2");
		expect(violations[0]).toContain("credential");
	});
});

describe("a clone that cannot ship", () => {
	it("is told so when no remote pushes to the canonical target", () => {
		const violations = violationsFor({
			remotes: [remote("gh", "https://github.com/8gi-foundation/8gent-code.git", DISABLED)],
			declaration: DECLARATION,
		});
		expect(violations.some((v) => v.includes("cannot ship"))).toBe(true);
	});

	it("is told so when the canonical remote has its push disabled", () => {
		const violations = violationsFor({
			remotes: [remote("forge", CANONICAL, DISABLED)],
			declaration: DECLARATION,
		});
		expect(violations.some((v) => v.includes("cannot ship"))).toBe(true);
	});
});

describe("a declaration that is wrong", () => {
	it("is refused when it marks two repositories canonical", () => {
		const violations = violationsFor({
			remotes: [remote("forge", CANONICAL)],
			declaration: {
				canonicalPushUrl: CANONICAL,
				repos: [
					{ url: CANONICAL, canonical: true },
					{ url: "http://localhost:3000/a/b.git", canonical: true },
				],
			},
		});
		expect(violations.some((v) => v.includes("exactly one"))).toBe(true);
	});

	it("is refused when it names no canonical push target", () => {
		const violations = violationsFor({
			remotes: [remote("forge", CANONICAL)],
			declaration: { repos: [] },
		});
		expect(violations.length).toBeGreaterThan(0);
		expect(violations[0]).toContain("canonical push target");
	});
});

describe("the check, run the way it is run", () => {
	it("passes a clone that agrees with the declaration", () => {
		const dir = tempRepo();
		declare(dir, DECLARATION);
		execFileSync("git", ["remote", "add", "forge", CANONICAL], { cwd: dir });
		expect(main(["--json"], dir, { EIGHT_DATA_DIR: dir })).toBe(0);
	});

	it("fails a clone that can push to a host nobody declared", () => {
		const dir = tempRepo();
		declare(dir, DECLARATION);
		execFileSync("git", ["remote", "add", "forge", CANONICAL], { cwd: dir });
		execFileSync(
			"git",
			["remote", "add", "gh", "https://github.com/8gi-foundation/8gent-code.git"],
			{
				cwd: dir,
			},
		);
		expect(main([], dir, { EIGHT_DATA_DIR: dir })).toBe(2);
	});

	it("refuses a clone whose declaration is missing", () => {
		const dir = tempRepo();
		expect(main([], dir, { EIGHT_DATA_DIR: dir })).toBe(3);
	});

	it("never passes on the repository's example, even where the remote agrees with it", () => {
		const dir = tempRepo();
		const example = JSON.parse(
			readFileSync(new URL("../config/git-topology.json", import.meta.url), "utf8"),
		);
		declare(dir, example);
		execFileSync("git", ["remote", "add", "forge", example.canonicalPushUrl], { cwd: dir });
		expect(main([], dir, { EIGHT_DATA_DIR: dir })).toBe(3);
	});

	it("reads the machine's own declaration before the repository's", () => {
		const dir = tempRepo();
		declare(dir, { ...DECLARATION, example: true });
		execFileSync("git", ["remote", "add", "forge", CANONICAL], { cwd: dir });
		writeFileSync(join(dir, "git-topology.json"), JSON.stringify(DECLARATION));
		expect(main([], dir, { EIGHT_DATA_DIR: dir })).toBe(0);
		expect(main([], dir, { GIT_TOPOLOGY_FILE: join(dir, "not-there.json") })).toBe(3);
	});

	it("refuses a declaration that lists no repositories", () => {
		const dir = tempRepo();
		declare(dir, { canonicalPushUrl: CANONICAL, repos: [] });
		expect(main([], dir, { EIGHT_DATA_DIR: dir })).toBe(4);
	});
});
