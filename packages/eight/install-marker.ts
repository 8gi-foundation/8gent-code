/**
 * A 52-byte file that says what is installed.
 *
 * Measured from the installed copies on this machine, 08 Dec 2026:
 *
 *   prime   ~/.local/share/prime-agent/.prime-agent-install   (52 bytes)
 *             install-rust.sh channel beta
 *             version 0.10.8-beta.11
 *           and the bucket's /beta reads 0.10.8-beta.11 - the marker and the channel agree, so an update is a
 *           two-file comparison with no API call and no guessing.
 *
 *   omp     ~/.omp/agent/codex-client-version.json  { version: "0.174.0", checkedAt: ... }
 *             a record of what it last *checked*, which is a different question from what it *has*.
 *
 *   8gent   ~/.8gent/update-check.json  (27 bytes)
 *             { "checkedAt": 1793400901405 }
 *             a timestamp and nothing else - so every run re-asks GitHub, and nothing on disk can tell a person
 *             which version they are running when the channel is down.
 *
 * That last line is the gap this closes. A marker is not infrastructure: it is one small file, written at install and read
 * at update, so `8gent update` can say what it has before it tries to find out what exists.
 */

export type Channel = "stable" | "beta";

export type Marker = {
	version: string;
	channel: Channel;
	/** epoch ms, when this version was installed */
	installedAt?: number;
	/** the version this one replaced, if the installer kept it - 8gent keeps `8gent.exe.old` */
	previous?: string;
};

export type ReadResult =
	| { kind: "ok"; marker: Marker }
	| { kind: "absent" }
	| { kind: "unreadable"; why: string };

const VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;

/** Serialise in the shape prime uses: human-readable, one fact per line, no JSON escaping to misread. */
export function formatMarker(m: Marker): string {
	const lines = [`channel ${m.channel}`, `version ${m.version}`];
	if (typeof m.installedAt === "number") lines.push(`installed-at ${new Date(m.installedAt).toISOString()}`);
	if (m.previous) lines.push(`previous ${m.previous}`);
	return lines.join("\n") + "\n";
}

/**
 * Parse either shape: the line format above, or JSON (in case a marker is ever written by tooling that prefers it).
 * Absence and corruption are different answers - a corrupt marker must never read as "no marker", because "no marker"
 * makes a caller think this is a fresh install.
 */
export function parseMarker(text: string): ReadResult {
	const raw = (text ?? "").trim();
	if (raw === "") return { kind: "absent" };
	if (raw.startsWith("{")) {
		try {
			const d = JSON.parse(raw) as Record<string, unknown>;
			const version = typeof d.version === "string" ? d.version.replace(/^v/, "") : "";
			const channel = d.channel === "beta" ? "beta" : "stable";
			if (!VERSION.test(version)) return { kind: "unreadable", why: `json marker has no usable version: ${JSON.stringify(d.version)}` };
			return {
				kind: "ok",
				marker: {
					version,
					channel,
					installedAt: typeof d.installedAt === "number" ? d.installedAt : undefined,
					previous: typeof d.previous === "string" ? d.previous : undefined,
				},
			};
		} catch (err) {
			return { kind: "unreadable", why: `json marker does not parse: ${(err as Error).message}` };
		}
	}
	const fields = new Map<string, string>();
	for (const line of raw.split("\n")) {
		// the key may follow other tokens: prime writes "install-rust.sh channel beta", so a line-anchored match misses it
		const m = /(?:^|\s)(channel|version|installed-at|previous)\s+(\S+)/.exec(line.trim());
		if (m) fields.set(m[1], m[2].trim());
	}
	const version = (fields.get("version") ?? "").replace(/^v/, "");
	if (!VERSION.test(version)) {
		return { kind: "unreadable", why: `line marker has no usable version: ${JSON.stringify(fields.get("version") ?? "")}` };
	}
	const installedAtRaw = fields.get("installed-at");
	const installedAt = installedAtRaw ? Date.parse(installedAtRaw) : undefined;
	return {
		kind: "ok",
		marker: {
			version,
			channel: fields.get("channel") === "beta" ? "beta" : "stable",
			installedAt: Number.isFinite(installedAt) ? installedAt : undefined,
			previous: fields.get("previous"),
		},
	};
}

/**
 * What a person is told before anything is fetched. When the marker is unreadable this says so instead of guessing a
 * version - the same rule as everywhere else: absence is not a pass.
 */
export function describeInstalled(r: ReadResult): string {
	switch (r.kind) {
		case "ok": {
			const bits = [`8gent v${r.marker.version}`, `${r.marker.channel} channel`];
			if (r.marker.installedAt) bits.push(`installed ${new Date(r.marker.installedAt).toISOString().slice(0, 10)}`);
			if (r.marker.previous) bits.push(`rollback available: v${r.marker.previous}`);
			return bits.join(", ");
		}
		case "absent":
			return "no install marker - this copy cannot say which version it is, so an update will not guess";
		case "unreadable":
			return `install marker is unreadable (${r.why}) - an update will not guess which version is installed`;
	}
}
