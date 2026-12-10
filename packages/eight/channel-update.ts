/**
 * The channel, as the updater sees it: which bases to try, which platform this machine is, and one staged file.
 *
 * The switch is `EIGHT_DOWNLOAD_BASE`, and it is explicit on purpose: the default base (downloads.8gi.org) is not pointed
 * at our box yet, and an updater that waits on a dead host on every run helps nobody. Once the box is pointed, the name
 * of the base is the only thing that changes - the path below is the same one.
 *
 * GitHub is not a base here. It stays the mirror: when the channel does not answer, the updater falls through to the
 * release API it always used, and when both are dead the person is told about both.
 */

import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
	type BytesFetch,
	type ChannelSigner,
	type FetchResult,
	fetchVerifiedArtifact,
} from "./channel-fetch.ts";
import { type Marker, formatMarker } from "./install-marker.ts";
import { ChannelExhausted, type FetchLike } from "./release-channel.ts";

export type Attempt = { source: string; why: string };

/** The bases to try, ours only. Empty means the channel is not switched on. */
export function channelBasesFor(env: Record<string, string | undefined> = process.env): string[] {
	const base = (env.EIGHT_DOWNLOAD_BASE ?? "").trim();
	return base ? [base] : [];
}

/** The channel's platform name for this machine, or null when the channel has no row for it. */
export function channelPlatformKey(platform: string, arch: string): string | null {
	const a = arch === "arm64" ? "arm64" : arch === "x64" ? "x64" : null;
	if (!a) return null;
	if (platform === "linux") return `linux-${a}`;
	if (platform === "darwin") return `darwin-${a}`;
	if (platform === "win32") return a === "x64" ? "windows-x64" : null;
	return null;
}

/**
 * Resolve the channel and stage the artifact. Nothing is written before the hash matches: there is no path from a bad
 * hash to a file on disk, because the swap happens right after this returns.
 *
 * `signing` carries the release key and its verifier. It is injected rather than imported: `self-update.ts` owns both,
 * and importing them here would close the cycle `self-update -> channel-update -> channel-fetch -> self-update`.
 */
export async function stageFromChannel(o: {
	bases: string[];
	platform: string;
	currentVersion: string;
	destDir: string;
	fetchImpl: FetchLike;
	fetchBytes: BytesFetch;
	writeFile: (path: string, bytes: Uint8Array) => void;
	signing?: ChannelSigner;
}): Promise<FetchResult> {
	return fetchVerifiedArtifact(o);
}

/**
 * The line a person is told when the channel cannot deliver a release and the mirror takes over - the same words the
 * shell installer uses, so both surfaces read the same.
 */
export function describeChannelUnavailable(base: string): string {
	return `8gent install: ${base} did not answer with a usable release; using the GitHub releases instead.`;
}

/** Every base that failed, and why - so the one line names all of them, not just the last. */
export function channelAttempts(err: unknown, bases: string[]): Attempt[] {
	if (err instanceof ChannelExhausted)
		return err.attempts.map((a) => ({ source: a.base, why: a.why }));
	const why = err instanceof Error ? err.message : String(err);
	return [{ source: bases[0] ?? "the release channel", why }];
}

/** Where the marker lives: <home>/.8gent/install.json. Home is EIGHT_HOME, then the home directory. */
export function installMarkerPath(
	env: Record<string, string | undefined> = process.env,
	homeDir?: string,
): string {
	const home = (env.EIGHT_HOME ?? homeDir ?? env.HOME ?? ".").replace(/[/\\]+$/, "");
	return join(home, ".8gent", "install.json");
}

/** The marker for a version that just replaced another one. */
export function markerForUpdate(
	previous: string,
	version: string,
	channel: Marker["channel"] = "stable",
): Marker {
	return { version, channel, installedAt: Date.now(), previous };
}

/**
 * Write the marker. The directory is created if it is not there: a marker that cannot be written must not turn a
 * successful update into a failure.
 */
export function writeInstallMarker(path: string, marker: Marker): void {
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, formatMarker(marker), "utf8");
}
