/**
 * Get a verified artifact onto disk from the channel, so the existing `swapInto` can put it in place.
 *
 * `self-update.ts` already has the hard half: `swapInto(staged, target, platform)` renames the running exe aside, keeps a
 * `.old`, and rolls back if the rename fails. What it lacks is a staged file that came from anywhere except GitHub's asset
 * API. That is all this does - resolve, download, verify, write - and it refuses at every step that is not certain.
 *
 * The verification happens *before* anything is written, so a mismatch cannot leave a half-installed binary: there is no
 * path from a bad hash to a file on disk.
 *
 * Authentication (decisions 1b + 2a, 12 Dec 2026): the manifest is served by the **same host** as the artifact, so a
 * digest that matches the manifest proves only that the host meant to serve those bytes - not who published them. When a
 * release key is embedded the channel must authenticate the release exactly as the GitHub path does: the signed
 * SHA256SUMS are the authority, and the manifest is checked *against* them, not the other way round.
 *
 * The two failure classes are kept apart, because they are kept apart on every surface:
 *
 *   - **unavailable** - the host cannot deliver the release at all (it cannot be reached, or it answers with an error):
 *     `ChannelExhausted`, so the mirror may take over;
 *   - **refusal** - the host answered, and what it answered cannot be trusted (no sums, no signature, a signature that
 *     does not verify, a digest that disagrees): a plain `Error`, so nothing is installed and the mirror is never asked.
 *
 * Why never fall back on a refusal: the channel's pointer named a version. If the release it named cannot be
 * authenticated, falling back to the mirror would silently install a *different* version than the one that was asked for.
 */

import { createHash } from "node:crypto";
import {
	ChannelExhausted,
	artifactUrl,
	resolveChannel,
	verifyArtifact,
	type Artifact,
	type FetchLike,
} from "./release-channel.ts";

export type BytesFetch = (url: string) => Promise<{ ok: boolean; status: number; arrayBuffer: () => Promise<ArrayBuffer> }>;

export type FetchResult =
	| { status: "current"; version: string; base: string }
	| {
			status: "ready";
			version: string;
			base: string;
			stagedPath: string;
			sha256: string;
			bytes: number;
			/** true when the release's SHA256SUMS carried a signature this build trusts */
			signed: boolean;
			/** what a person is told besides the outcome - e.g. that the release is not signed */
			warnings: string[];
	  };

/**
 * The release key and the verifier that checks a signature with it.
 *
 * Injected, never imported: `self-update.ts` owns the embedded key and the minisign implementation, and importing it
 * from here would close the cycle `self-update -> channel-update -> channel-fetch -> self-update` that
 * `scripts/check-coupling-rules.mjs` forbids.
 */
export type ChannelSigner = {
	/** the embedded release public key (base64) */
	key: string;
	/** verifies a whole `.minisig` file's text over the message bytes */
	verify: (message: Uint8Array, sigFile: string) => boolean;
};

export type FetchOptions = {
	bases: string[];
	platform: string;
	currentVersion: string;
	/** where the staged file goes - the caller owns the directory and its cleanup */
	destDir: string;
	/** text fetches for the pointer and manifest */
	fetchImpl: FetchLike;
	/** binary fetches for the artifact */
	fetchBytes: BytesFetch;
	/** injected so this is testable without touching a filesystem */
	writeFile: (path: string, bytes: Uint8Array) => void;
	/** injected clock-free naming, so a test can assert the path */
	stagedName?: (version: string, artifact: Artifact) => string;
	/** the release key and its verifier; absent (or an empty key) means the release is not signed */
	signing?: ChannelSigner;
	/**
	 * Proceed when the channel publishes no signature this build can check. Off by default: the manifest and the
	 * checksums are served by the host that serves the bytes, so an unsigned channel authenticates nothing - a host
	 * that can replace one can replace both. The caller sets this only from EIGHT_ALLOW_UNSIGNED_CHANNEL=1.
	 */
	allowUnsigned?: boolean;
};

const defaultStagedName = (version: string, artifact: Artifact): string => `${version}-${artifact.file}`;

/** The one named way to accept an unsigned channel. The caller reads it; the refusal names it. */
export const ALLOW_UNSIGNED_CHANNEL_ENV = "EIGHT_ALLOW_UNSIGNED_CHANNEL";

/** What a person is told when the release is not signed: no key is embedded, so only the digest is checked. */
export const UNSIGNED_RELEASE_WARNING =
	"this release is not signed: only the SHA256 checksum is checked. Install the release signing key to require a signature.";

/** The digest of the bytes, lower-case hex. */
function sha256Hex(bytes: Uint8Array): string {
	return createHash("sha256").update(bytes).digest("hex");
}

/**
 * The digest a SHA256SUMS file gives for `file`, or null. A copy of `sumFor` in `self-update.ts`, which cannot be
 * imported here for the same reason the verifier cannot: the cycle above.
 */
export function sumForFile(sums: string, file: string): string | null {
	for (const line of sums.split(/\r?\n/)) {
		const m = /^([0-9a-fA-F]{64})\s+\*?(.+)$/.exec(line.trim());
		if (m && m[2].trim() === file) return m[1].toLowerCase();
	}
	return null;
}

/** A text fetch that turned into an outage: the host did not answer at all. */
async function fetchText(
	o: FetchOptions,
	base: string,
	url: string,
): Promise<{ ok: boolean; status: number; text: () => Promise<string> }> {
	try {
		return await o.fetchImpl(url);
	} catch (err) {
		throw new ChannelExhausted([
			{ base, why: `${url} could not be reached: ${(err as Error).message}` },
		]);
	}
}

/**
 * The artifact's bytes. A host that will not serve the artifact the manifest promised is a channel failure, not a
 * version problem, and it must name the URL rather than a status code.
 */
async function fetchArtifact(o: FetchOptions, base: string, url: string): Promise<Uint8Array> {
	try {
		const res = await o.fetchBytes(url);
		if (!res.ok) {
			throw new ChannelExhausted([{ base, why: `artifact ${url} answered ${res.status}` }]);
		}
		return new Uint8Array(await res.arrayBuffer());
	} catch (err) {
		if (err instanceof ChannelExhausted) throw err;
		throw new ChannelExhausted([
			{ base, why: `${url} could not be reached: ${(err as Error).message}` },
		]);
	}
}

/**
 * The signed digest for our file, from the channel's own SHA256SUMS.
 *
 * The signed sums are the authority, so they are read - and their signature checked - before the artifact is fetched: a
 * release the channel cannot prove is refused before a single byte of it is downloaded.
 *
 * Refuses (a plain `Error`, never `ChannelExhausted`) when the host answers 404 or 403 for the sums or the signature, or
 * when the signature does not verify, or when the sums do not list our file. A host that cannot be reached at all is an
 * outage instead, and the mirror may take over then.
 */
async function signedDigestFor(
	o: FetchOptions,
	ctx: { base: string; version: string; file: string; signer: ChannelSigner },
): Promise<string> {
	const dir = `${ctx.base.replace(/\/+$/, "")}/releases/v${ctx.version}`;
	const sumsUrl = `${dir}/SHA256SUMS`;
	const sigUrl = `${dir}/SHA256SUMS.minisig`;

	const sumsRes = await fetchText(o, ctx.base, sumsUrl);
	if (!sumsRes.ok) {
		if (sumsRes.status === 404 || sumsRes.status === 403) {
			throw new Error(
				`the release channel at ${ctx.base} has no SHA256SUMS for v${ctx.version}; refusing an unverified binary; nothing installed`,
			);
		}
		throw new ChannelExhausted([{ base: ctx.base, why: `${sumsUrl} answered ${sumsRes.status}` }]);
	}
	const sumsText = await sumsRes.text();

	const sigRes = await fetchText(o, ctx.base, sigUrl);
	if (!sigRes.ok) {
		if (sigRes.status === 404 || sigRes.status === 403) {
			throw new Error(
				`the release channel at ${ctx.base} has no SHA256SUMS.minisig for v${ctx.version}; refusing unsigned checksums; nothing installed`,
			);
		}
		throw new ChannelExhausted([{ base: ctx.base, why: `${sigUrl} answered ${sigRes.status}` }]);
	}
	const sigText = await sigRes.text();

	// The signature is over the SHA256SUMS bytes. They were fetched as text, and a checksums file is ASCII, so their
	// UTF-8 encoding is the file's bytes.
	if (!ctx.signer.verify(new TextEncoder().encode(sumsText), sigText)) {
		throw new Error(
			`SHA256SUMS for v${ctx.version} from ${ctx.base} does not carry a valid release signature; nothing installed`,
		);
	}

	const digest = sumForFile(sumsText, ctx.file);
	if (!digest) {
		throw new Error(
			`the signed SHA256SUMS for v${ctx.version} does not list ${ctx.file}; refusing an unverified binary; nothing installed`,
		);
	}
	return digest;
}

/**
 * The channel's checksums, when it has them. They are optional: an unsigned channel does not have to serve sums, and a
 * channel whose sums cannot be read has nothing to cross-check the manifest with. The bytes are already anchored by the
 * manifest's digest, so a missing or unreadable sums file is not a failure - the same rule the shell installer follows.
 */
async function optionalSums(o: FetchOptions, base: string, version: string): Promise<string | null> {
	const url = `${base.replace(/\/+$/, "")}/releases/v${version}/SHA256SUMS`;
	try {
		const res = await fetchText(o, base, url);
		if (!res.ok) return null;
		return await res.text();
	} catch {
		return null;
	}
}

/** Resolve, and stop early when the channel has nothing newer - a download that cannot help is a download not made. */
export async function fetchVerifiedArtifact(o: FetchOptions): Promise<FetchResult> {
	if (o.bases.length === 0) throw new Error("fetchVerifiedArtifact needs at least one base");

	const resolved = await resolveChannel({ bases: o.bases, platform: o.platform, fetchImpl: o.fetchImpl });
	if (resolved.version === o.currentVersion) {
		return { status: "current", version: resolved.version, base: resolved.base };
	}

	const base = resolved.base;
	const version = resolved.version;
	const file = resolved.artifact.file;
	const manifestSha = resolved.artifact.sha256;
	const signer = o.signing && o.signing.key.trim() ? o.signing : null;

	// Case B: a key is embedded, so the release must be signed. The signed digest is read first.
	const signedDigest = signer
		? await signedDigestFor(o, { base, version, file, signer })
		: null;

	// No key, no anchor: the manifest and the checksums are served by the host that serves the bytes, so a manifest
	// that matches the artifact proves only that the host meant to serve those bytes. Refused here, before the
	// artifact is fetched - an unauthenticated release is not downloaded at all.
	if (!signer && !o.allowUnsigned) {
		throw new Error(
			`${base} publishes v${version} without a signature this build can check, and its checksums come from the ` +
				`same host as the artifact; refusing an unauthenticated release; nothing installed. ` +
				`Set ${ALLOW_UNSIGNED_CHANNEL_ENV}=1 to accept the checksum only, or install a build that embeds the release key.`,
		);
	}

	const url = artifactUrl(base, version, resolved.artifact);
	const bytes = await fetchArtifact(o, base, url);
	const actual = sha256Hex(bytes);

	if (signedDigest) {
		// The signed digest is the authority: the artifact must be it, and the manifest must agree with it.
		if (signedDigest !== actual) {
			throw new Error(
				`checksum mismatch for ${file}: the signed SHA256SUMS says ${signedDigest}, the artifact is ${actual}; nothing installed`,
			);
		}
		if (signedDigest !== manifestSha) {
			throw new Error(
				`checksum mismatch for ${file}: the signed SHA256SUMS says ${signedDigest}, the manifest says ${manifestSha}; nothing installed`,
			);
		}
	} else {
		// Case A: no key, so the manifest's digest is what the bytes must match - and the sums, when the channel
		// also serves them, must agree with it.
		const check = verifyArtifact(bytes, manifestSha);
		if (!check.ok) {
			throw new Error(
				`checksum mismatch for ${file} from ${base} (expected ${manifestSha}, got ${actual}); nothing installed`,
			);
		}
		const sums = await optionalSums(o, base, version);
		const expected = sums ? sumForFile(sums, file) : null;
		if (expected && expected !== actual) {
			throw new Error(
				`checksum mismatch for ${file}: ${base}/releases/v${version}/SHA256SUMS says ${expected}, the manifest says ${manifestSha}; nothing installed`,
			);
		}
	}

	const name = (o.stagedName ?? defaultStagedName)(resolved.version, resolved.artifact);
	const stagedPath = `${o.destDir.replace(/\/+$/, "")}/${name}`;
	o.writeFile(stagedPath, bytes);

	return {
		status: "ready",
		version: resolved.version,
		base: resolved.base,
		stagedPath,
		sha256: signedDigest ?? actual,
		bytes: bytes.length,
		signed: signedDigest !== null,
		warnings: signedDigest ? [] : [UNSIGNED_RELEASE_WARNING],
	};
}

/** What a person is told once the bytes are staged - and before the running binary is touched. */
export function describeFetch(r: FetchResult): string {
	if (r.status === "current") return `8gent v${r.version} is already installed from ${r.base}; nothing downloaded.`;
	return `staged 8gent v${r.version} from ${r.base} (${r.bytes} bytes, sha256 ${r.sha256.slice(0, 12)}…) - the running binary is replaced next.`;
}

/**
 * The line the shell installer prints when the channel delivered a verified release - the same words, so both surfaces
 * read the same. The signed release says so, and says that the signature verifies.
 */
export function describeVerifiedRelease(r: FetchResult): string {
	if (r.status !== "ready") return describeFetch(r);
	const line = `8gent v${r.version} is on ${r.base}; its SHA256 matches the manifest`;
	return r.signed ? `${line}; the release signature verifies.` : `${line}.`;
}
