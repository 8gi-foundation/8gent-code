/**
 * Get a verified artifact onto disk from the channel, so the existing `swapInto` can put it in place.
 *
 * `self-update.ts` already has the hard half: `swapInto(staged, target, platform)` renames the running exe aside, keeps a
 * `.old`, and rolls back if the rename fails. What it lacks is a staged file that came from anywhere except GitHub's asset
 * API. That is all this does - resolve, download, verify, write - and it refuses at every step that is not certain.
 *
 * The verification happens *before* anything is written, so a mismatch cannot leave a half-installed binary: there is no
 * path from a bad hash to a file on disk.
 */

import { ChannelExhausted, verifyArtifact, type Artifact, type FetchLike } from "./release-channel.ts";

export type BytesFetch = (url: string) => Promise<{ ok: boolean; status: number; arrayBuffer: () => Promise<ArrayBuffer> }>;

export type FetchResult =
	| { status: "current"; version: string; base: string }
	| { status: "ready"; version: string; base: string; stagedPath: string; sha256: string; bytes: number };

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
};

const defaultStagedName = (version: string, artifact: Artifact): string => `${version}-${artifact.file}`;

/** Resolve, and stop early when the channel has nothing newer - a download that cannot help is a download not made. */
export async function fetchVerifiedArtifact(o: FetchOptions): Promise<FetchResult> {
	if (o.bases.length === 0) throw new Error("fetchVerifiedArtifact needs at least one base");
	// imported lazily so the module graph stays small for callers that never update
	const { resolveChannel, artifactUrl } = await import("./release-channel.ts");

	const resolved = await resolveChannel({ bases: o.bases, platform: o.platform, fetchImpl: o.fetchImpl });
	if (resolved.version === o.currentVersion) {
		return { status: "current", version: resolved.version, base: resolved.base };
	}

	const url = artifactUrl(resolved.base, resolved.version, resolved.artifact);
	const res = await o.fetchBytes(url);
	if (!res.ok) {
		// an artifact that the manifest promised and the host will not serve is a channel failure, not a version problem,
		// and it must name the URL rather than a status code
		throw new ChannelExhausted([{ base: resolved.base, why: `artifact ${url} answered ${res.status}` }]);
	}
	const bytes = new Uint8Array(await res.arrayBuffer());

	// verify BEFORE writing: a bad hash must not become a file
	const check = verifyArtifact(bytes, resolved.artifact.sha256);
	if (!check.ok) {
		throw new Error(`refusing an artifact from ${resolved.base}: ${check.why}`);
	}

	const name = (o.stagedName ?? defaultStagedName)(resolved.version, resolved.artifact);
	const stagedPath = `${o.destDir.replace(/\/+$/, "")}/${name}`;
	o.writeFile(stagedPath, bytes);

	return {
		status: "ready",
		version: resolved.version,
		base: resolved.base,
		stagedPath,
		sha256: resolved.artifact.sha256,
		bytes: bytes.length,
	};
}

/** What a person is told once the bytes are staged - and before the running binary is touched. */
export function describeFetch(r: FetchResult): string {
	if (r.status === "current") return `8gent v${r.version} is already installed from ${r.base}; nothing downloaded.`;
	return `staged 8gent v${r.version} from ${r.base} (${r.bytes} bytes, sha256 ${r.sha256.slice(0, 12)}…) - the running binary is replaced next.`;
}
