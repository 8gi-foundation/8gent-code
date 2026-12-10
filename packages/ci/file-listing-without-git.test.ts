import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { listFiles as gateList } from "../../scripts/local-first-gate";
import { listFiles as literalList } from "../../scripts/model-literals";

const ROOT = resolve(import.meta.dir, "../..");
const git = (...args: string[]) =>
	execFileSync("git", args, { cwd: ROOT, encoding: "utf8", maxBuffer: 1 << 28 });

// An archive tree (ci1) has no history to archive, so this runs in a clone only.
test.skipIf(!existsSync(join(ROOT, ".git")))(
	"disk list of a git archive equals git's",
	() => {
		const dir = mkdtempSync(join(tmpdir(), "file-listing-"));
		try {
			const [tar, tree] = [join(dir, "head.tar"), join(dir, "tree")];
			mkdirSync(tree);
			git("archive", "-o", tar, "HEAD");
			execFileSync("tar", ["-xf", tar, "-C", tree]);
			expect(git("ls-files", "dist")).toBe(""); // the disk walk skips the top-level dist/
			const tracked = git("ls-files", "-z").split("\0").filter(Boolean).sort();
			for (const list of [literalList, gateList]) expect(list(tree)).toEqual(tracked);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	},
	60_000,
);
