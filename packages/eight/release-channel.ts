/**
 * Release channel: pointer → manifest → artifact, with no API in the path.
 *
 * Why this exists, measured 08 Dec 2026: all three of these answered **404** -
 *
 *   api.github.com/repos/8gi-foundation/8gent-code/releases/latest
 *   github.com/8gi-foundation/8gent-code/releases/latest
 *   github.com/8gi-foundation/8gent-code/releases/tag/v0.20.48
 *
 * and `packages/eight/self-update.ts` resolves through the releases *API* (`releases?per_page=100`). That combination is a
 * worse failure class than "new installs are down": every already-installed copy loses the ability to update, including its
 * ability to receive a security fix. A vendor flag costs one mirror when the channel is a set of static files; it costs
 * every install when the vendor *is* the resolver.
 *
 * The shape below is the one every harness that survives this already uses: a pointer file, a manifest, and a hash. Nothing
 * to authenticate, nothing to query but a file, and a mirror list because the base is the only thing that has to be right.
 */

export type Platform =
	| "linux-x64"
	| "linux-arm64"
	| "linux-musl-x64"
	| "linux-musl-arm64"
	| "darwin-x64"
	| "darwin-arm64"
	| "windows-x64";

export type Artifact = {
	platform: Platform;
	file: string;
	sha256: string;
	size?: number;
};

export type Manifest = {
	version: string;
	artifacts: Artifact[];
};

export type FetchLike = (url: string) => Promise<{ ok: boolean; status: number; text: () => Promise<string> }>;

export type Resolved = {
	version: string;
	artifact: Artifact;
	/** which base answered, so a mirror win is visible rather than silent */
	base: string;
	/** every base tried before that one, and why each failed */
	skipped: { base: string; why: string }[];
};

export class ChannelExhausted extends Error {
	readonly attempts: { base: string; why: string }[];
	constructor(attempts: { base: string; why: string }[]) {
		super(
			`no release channel answered. Tried ${attempts.length} base(s):\n` +
				attempts.map((a) => `  ${a.base} - ${a.why}`).join("\n") +
				"\nNothing was installed.",
		);
		this.name = "ChannelExhausted";
		this.attempts = attempts;
	}
}

/** `stable` is one line: the version. Anything else is a refusal, not a guess. */
export function parseStable(text: string): string {
	const line = (text ?? "").trim().split("\n")[0].trim();
	if (!/^v?\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(line)) {
		throw new Error(`stable pointer is not a version: ${JSON.stringify(text.slice(0, 60))}`);
	}
	return line.replace(/^v/, "");
}

/** The manifest must carry the platform being asked for; a missing row is a refusal, never a fallback. */
export function parseManifest(text: string, platform: string): Manifest {
	let raw: unknown;
	try {
		raw = JSON.parse(text);
	} catch (err) {
		throw new Error(`manifest is not JSON: ${(err as Error).message}`);
	}
	const m = raw as { version?: unknown; artifacts?: unknown };
	// a channel may write "v0.10.7" while its pointer writes "0.10.7" - prime's does, and both are consistent channels
	const normalised = typeof m.version === "string" ? m.version.replace(/^v/, "") : m.version;
	if (typeof normalised !== "string" || !/^\d+\.\d+\.\d+/.test(normalised)) {
		throw new Error(`manifest has no usable version: ${JSON.stringify(m.version)}`);
	}
	if (!Array.isArray(m.artifacts) || m.artifacts.length === 0) {
		throw new Error("manifest has no artifacts array");
	}
	const artifacts: Artifact[] = [];
	for (const a of m.artifacts as Record<string, unknown>[]) {
		if (typeof a.platform !== "string" || typeof a.file !== "string" || typeof a.sha256 !== "string") {
			throw new Error(`manifest artifact is missing platform/file/sha256: ${JSON.stringify(a).slice(0, 80)}`);
		}
		if (!/^[0-9a-f]{64}$/i.test(String(a.sha256))) {
			throw new Error(`manifest sha256 for ${a.platform} is not a 64-hex digest`);
		}
		artifacts.push({
			platform: a.platform as Platform,
			file: String(a.file),
			sha256: String(a.sha256).toLowerCase(),
			size: typeof a.size === "number" ? a.size : undefined,
		});
	}
	const hit = artifacts.find((a) => a.platform === platform);
	if (!hit) {
		throw new Error(`manifest has no artifact for ${platform} (has: ${artifacts.map((a) => a.platform).join(", ")})`);
	}
	return { version: normalised, artifacts };
}

/** Constant-ish comparison is overkill for a public hash, but the parse above already pins the shape. */
export function artifactUrl(base: string, version: string, artifact: Artifact): string {
	return `${base.replace(/\/+$/, "")}/releases/v${version}/${artifact.file}`;
}

/**
 * Resolve through the bases in order. The first that answers both files wins; every failure is recorded so the error names
 * the whole attempt list rather than "404".
 */
export async function resolveChannel(
	o: { bases: string[]; platform: string; fetchImpl: FetchLike },
): Promise<Resolved> {
	if (o.bases.length === 0) throw new Error("resolveChannel needs at least one base");
	const attempts: { base: string; why: string }[] = [];
	const skipped: { base: string; why: string }[] = [];

	for (const base of o.bases) {
		const root = base.replace(/\/+$/, "");
		try {
			const stableRes = await o.fetchImpl(`${root}/stable`);
			if (!stableRes.ok) throw new Error(`stable answered ${stableRes.status}`);
			const version = parseStable(await stableRes.text());

			const manifestRes = await o.fetchImpl(`${root}/stable.json`);
			if (!manifestRes.ok) throw new Error(`stable.json answered ${manifestRes.status}`);
			const manifest = parseManifest(await manifestRes.text(), o.platform);
			if (manifest.version !== version) {
				throw new Error(`pointer says ${version} but manifest says ${manifest.version}`);
			}
			const artifact = manifest.artifacts.find((a) => a.platform === o.platform)!;
			return { version, artifact, base: root, skipped: [...skipped] };
		} catch (err) {
			const why = (err as Error).message;
			attempts.push({ base: root, why });
			skipped.push({ base: root, why });
		}
	}
	throw new ChannelExhausted(attempts);
}

/**
 * Verify bytes against the manifest hash. Returns the reason on mismatch instead of throwing, so the caller decides - but
 * there is no path from here to installing unverified bytes.
 */
export function verifyArtifact(bytes: Uint8Array, expectedSha256: string): { ok: true } | { ok: false; why: string } {
	const { createHash } = require("node:crypto") as typeof import("node:crypto");
	const actual = createHash("sha256").update(bytes).digest("hex");
	if (actual === expectedSha256.toLowerCase()) return { ok: true };
	return { ok: false, why: `sha256 mismatch: manifest says ${expectedSha256.slice(0, 12)}…, artifact is ${actual.slice(0, 12)}…` };
}

/**
 * The default base list: ours first, GitHub last. GitHub being last is the whole point - when it disappears, it costs a
 * mirror rather than every installed copy.
 */
export function defaultBases(env: Record<string, string | undefined> = process.env): string[] {
	const bases: string[] = [];
	const ours = (env.EIGHT_DOWNLOAD_BASE ?? "").trim();
	if (ours) bases.push(ours);
	bases.push("https://downloads.8gi.org/8gent");
	const gh = (env.EIGHT_GITHUB_MIRROR ?? "").trim();
	if (gh) bases.push(gh);
	return bases;
}
