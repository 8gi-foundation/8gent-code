import { spawnSync } from "node:child_process";
import { rmSync } from "node:fs";
import { join } from "node:path";

const git = (repo: string, ...args: string[]): string => {
	const r = spawnSync("git", args, { cwd: repo, encoding: "utf8" });
	if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
	return r.stdout.trim();
};

/**
 * Make `repo` a partial clone that lacks the tree `rev` names, and whose remote is `program`.
 * Git starts `program` when it wants that tree and is allowed to fetch it.
 */
export function partialCloneWithout(repo: string, rev: string, program: string): void {
	const tree = git(repo, "rev-parse", rev);
	for (const [key, value] of [
		["core.repositoryformatversion", "1"],
		["extensions.partialClone", "far"],
		["remote.far.url", `ext::${program}`],
		["remote.far.promisor", "true"],
		["protocol.ext.allow", "always"],
	])
		git(repo, "config", key, value);
	rmSync(join(repo, ".git/objects", tree.slice(0, 2), tree.slice(2)));
}

/** Make `repo`'s index hold `folder` as one entry, so that listing the files reads its tree. */
export function sparseIndexWithout(repo: string, folder: string, program: string): void {
	git(repo, "sparse-checkout", "set", "--cone", "--sparse-index");
	partialCloneWithout(repo, `HEAD:${folder}`, program);
}
