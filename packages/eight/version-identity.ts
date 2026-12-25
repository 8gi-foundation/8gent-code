/**
 * One version identity, because today two very different trees answer `--version` with the same string.
 *
 * Measured 06 Dec 2026: `package.json` says `0.20.48`, and `git describe` says `v0.20.48-369-g294480a45` - three hundred
 * and sixty-nine commits past the release, reporting the release's version. Every bug report, every "does it have
 * feature X", and the installer's own post-install check ("the binary must report v${VERSION}") are all undecidable
 * because the string does not move when the code does.
 *
 * The fix is not a new version number to maintain. It is to stop claiming a bare release version for a tree that is not
 * that release: `0.20.48` at the tag, `0.20.48+369.g294480a4` when ahead, `+dirty` when the worktree is not clean.
 * That is semver build metadata, it sorts the same, and it is derived rather than remembered.
 */

export type Describe = {
	/** the tag the tree is nearest, without a leading v */
	tag: string;
	/** commits since that tag */
	commits: number;
	/** abbreviated sha */
	sha: string;
	/** true when the worktree had uncommitted changes at the time */
	dirty: boolean;
};

export type Identity = {
	/** what `--version` should print */
	display: string;
	/** the release version this tree claims, from package.json */
	version: string;
	describe: Describe | null;
	/** exactly at a tag: the display is the bare version and the installer's check is meaningful */
	atRelease: boolean;
	/** human sentence for doctor, never a bare boolean */
	detail: string;
};

const DESCRIBE = /^v?(\d+\.\d+\.\d+)(?:-(\d+)-g([0-9a-f]{7,40})(-dirty)?)?$/;

/** Parse `git describe --tags --always --dirty`. Returns null rather than guessing when the shape is unknown. */
export function parseDescribe(text: string): Describe | null {
	const t = (text ?? "").trim();
	if (t === "") return null;
	const m = DESCRIBE.exec(t);
	if (!m) return null;
	return {
		tag: m[1],
		commits: m[2] === undefined ? 0 : Number(m[2]),
		sha: m[3] ?? "",
		dirty: Boolean(m[4]),
	};
}

/**
 * Build the identity. Absence is *unknown*, never "at release": a tree with no describe available must not borrow the
 * release's credibility, which is the failure this whole module exists to stop.
 */
export function versionIdentity(input: { version: string; describe?: string | null }): Identity {
	const version = (input.version ?? "").trim();
	if (!/^\d+\.\d+\.\d+$/.test(version)) {
		throw new Error(`version must be bare semver, got ${JSON.stringify(input.version)}`);
	}
	const describe = input.describe === undefined || input.describe === null ? null : parseDescribe(input.describe);

	if (!describe) {
		return {
			display: version,
			version,
			describe: null,
			atRelease: false,
			detail: "no git describe available, so this tree cannot prove which commit it is - the version is a claim, not an identity",
		};
	}

	if (describe.tag !== version) {
		return {
			display: describe.tag,
			version,
			describe,
			atRelease: false,
			detail: `package.json says ${version} but the nearest tag is ${describe.tag}; the tag is what the code is, so the tag is reported`,
		};
	}

	const atRelease = describe.commits === 0 && !describe.dirty;
	const suffix = atRelease ? "" : `+${describe.commits}${describe.sha ? `.g${describe.sha.slice(0, 8)}` : ""}${describe.dirty ? ".dirty" : ""}`;
	const display = `${version}${suffix}`;
	const detail = atRelease
		? `exactly at v${version}`
		: `${describe.commits} commit(s) past v${version}${describe.dirty ? ", worktree dirty" : ""}${describe.sha ? `, at ${describe.sha.slice(0, 8)}` : ""}`;

	return { display, version, describe, atRelease, detail };
}

export type Comparison = "same" | "ahead" | "behind" | "different" | "unknown";

/**
 * Compare two identities. "same" is only returned when both are at a release with the same tag, or when both carry the
 * same commit sha - anything else is "different" or "unknown", because a comparison that defaults to agreement is how
 * two divergent trees get treated as one.
 */
export function compareIdentities(a: Identity, b: Identity): { verdict: Comparison; detail: string } {
	if (!a.describe || !b.describe) {
		return { verdict: "unknown", detail: "at least one side has no describe, so the two cannot be placed relative to each other" };
	}
	if (a.describe.sha && b.describe.sha && a.describe.sha === b.describe.sha) {
		return { verdict: "same", detail: `same commit ${a.describe.sha.slice(0, 8)}` };
	}
	if (a.version !== b.version) {
		return { verdict: "different", detail: `${a.version} vs ${b.version}` };
	}
	if (a.describe.commits > b.describe.commits) {
		return { verdict: "ahead", detail: `${a.describe.commits} commit(s) ahead of ${b.describe.commits}` };
	}
	if (a.describe.commits < b.describe.commits) {
		return { verdict: "behind", detail: `${b.describe.commits - a.describe.commits} commit(s) behind` };
	}
	return { verdict: "different", detail: `same commit count, different commits (${a.describe.sha.slice(0, 8)} vs ${b.describe.sha.slice(0, 8)})` };
}
