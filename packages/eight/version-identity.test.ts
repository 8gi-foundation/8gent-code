/**
 * The version-identity properties. The one that matters is the third: two different trees must never produce the same
 * display, because that is exactly the bug - 369 commits reporting the release's version.
 */

import { describe, expect, test } from "bun:test";
import { compareIdentities, parseDescribe, versionIdentity } from "./version-identity.ts";

describe("parseDescribe", () => {
	test("a bare tag has zero commits and is not dirty", () => {
		expect(parseDescribe("v0.20.48")).toEqual({ tag: "0.20.48", commits: 0, sha: "", dirty: false });
	});

	test("369 commits past the tag, with a sha", () => {
		expect(parseDescribe("v0.20.48-369-g294480a45")).toEqual({
			tag: "0.20.48",
			commits: 369,
			sha: "294480a45",
			dirty: false,
		});
	});

	test("dirty is read from the suffix, not assumed away", () => {
		expect(parseDescribe("v0.20.48-3-gabc1234-dirty")?.dirty).toBe(true);
	});

	test("nonsense returns null instead of a guess", () => {
		expect(parseDescribe("")).toBeNull();
		expect(parseDescribe("not a describe")).toBeNull();
		expect(parseDescribe("0.20")).toBeNull();
	});
});

describe("versionIdentity", () => {
	test("at the tag, the display is the bare release version", () => {
		const id = versionIdentity({ version: "0.20.48", describe: "v0.20.48" });
		expect(id.display).toBe("0.20.48");
		expect(id.atRelease).toBe(true);
		expect(id.detail).toContain("exactly at v0.20.48");
	});

	test("369 commits past the tag, the display MOVES - the core property", () => {
		const id = versionIdentity({ version: "0.20.48", describe: "v0.20.48-369-g294480a45" });
		expect(id.display).toBe("0.20.48+369.g294480a4");
		expect(id.atRelease).toBe(false);
		expect(id.detail).toContain("369 commit(s) past v0.20.48");
	});

	test("no two different trees share a display", () => {
		// the exact defect measured on 06 Dec: release and HEAD both said 0.20.48
		const displays = new Set<string>();
		for (const commits of [0, 1, 2, 369]) {
			displays.add(versionIdentity({ version: "0.20.48", describe: `v0.20.48-${commits}-gabc${commits}234` }).display);
		}
		expect(displays.size).toBe(4);
		// dirty at the same commit is also a different tree
		displays.add(versionIdentity({ version: "0.20.48", describe: "v0.20.48-0-gabc0234-dirty" }).display);
		expect(displays.size).toBe(5);
	});

	test("a dirty worktree is visible in the display", () => {
		const id = versionIdentity({ version: "0.20.48", describe: "v0.20.48-7-gdeadbee-dirty" });
		expect(id.display).toContain(".dirty");
	});

	test("no describe is UNKNOWN, never 'at release'", () => {
		const id = versionIdentity({ version: "0.20.48", describe: null });
		expect(id.atRelease).toBe(false);
		expect(id.describe).toBeNull();
		expect(id.detail).toContain("cannot prove");
	});

	test("package.json disagreeing with the tag reports the tag, and says so", () => {
		const id = versionIdentity({ version: "0.21.0", describe: "v0.20.48-2-gabc1234" });
		expect(id.display).toBe("0.20.48");
		expect(id.detail).toContain("package.json says 0.21.0");
	});

	test("refuses a version that is not bare semver", () => {
		expect(() => versionIdentity({ version: "0.20.48+369" })).toThrow();
		expect(() => versionIdentity({ version: "" })).toThrow();
	});
});

describe("compareIdentities", () => {
	const a = versionIdentity({ version: "0.20.48", describe: "v0.20.48-100-gaaaaaaa" });
	const b = versionIdentity({ version: "0.20.48", describe: "v0.20.48-40-gbbbbbbb" });
	const release = versionIdentity({ version: "0.20.48", describe: "v0.20.48" });

	test("more commits is ahead, fewer is behind", () => {
		expect(compareIdentities(a, b).verdict).toBe("ahead");
		expect(compareIdentities(b, a).verdict).toBe("behind");
		expect(compareIdentities(release, b).verdict).toBe("behind");
	});

	test("the same sha is same, on both sides", () => {
		expect(compareIdentities(a, a).verdict).toBe("same");
	});

	test("equal commit counts with different shas are DIFFERENT, not same", () => {
		const x = versionIdentity({ version: "0.20.48", describe: "v0.20.48-5-g1111111" });
		const y = versionIdentity({ version: "0.20.48", describe: "v0.20.48-5-g2222222" });
		expect(compareIdentities(x, y).verdict).toBe("different");
	});

	test("a missing describe makes the comparison unknown, not equal", () => {
		const unknown = versionIdentity({ version: "0.20.48", describe: null });
		expect(compareIdentities(unknown, a).verdict).toBe("unknown");
		expect(compareIdentities(a, unknown).verdict).toBe("unknown");
	});
});
