/**
 * The updater's channel branch: our own files first, GitHub as the mirror, and one plain line when neither answers.
 *
 * These are the red test for the failure this session measured: a vendor flag answered 404, and every installed copy
 * lost the ability to update - including its ability to take a security fix.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { channelBasesFor, channelPlatformKey } from "./channel-update";
import { type FetchLike, describeResult, runSelfUpdate } from "./self-update";

const BASE = "https://downloads.8gi.org/8gent";
const ARTIFACT = "8gent-linux-x64";
const BYTES = new TextEncoder().encode("8gent Code v0.20.49");
const SHA = createHash("sha256").update(BYTES).digest("hex");

type Route = { body: unknown; status?: number };
type Init = Parameters<FetchLike>[1];

function fakeFetch(routes: Record<string, Route>): FetchLike & { calls: string[] } {
	const calls: string[] = [];
	const f = (async (url: string, _init?: Init) => {
		calls.push(url);
		const r = routes[url];
		const status = r ? (r.status ?? 200) : 404;
		const body = r?.body;
		return {
			ok: status >= 200 && status < 300,
			status,
			headers: { get: (_name: string) => null },
			json: async () => body,
			text: async () => (typeof body === "string" ? body : JSON.stringify(body)),
			arrayBuffer: async () => {
				const bytes =
					body instanceof Uint8Array ? body : new TextEncoder().encode(String(body ?? ""));
				return bytes.buffer.slice(
					bytes.byteOffset,
					bytes.byteOffset + bytes.byteLength,
				) as ArrayBuffer;
			},
		};
	}) as unknown as FetchLike & { calls: string[] };
	f.calls = calls;
	return f;
}

function channelRoutes(version = "0.20.49"): Record<string, Route> {
	return {
		[`${BASE}/stable`]: { body: version },
		[`${BASE}/stable.json`]: {
			body: { version, artifacts: [{ platform: "linux-x64", file: ARTIFACT, sha256: SHA }] },
		},
		[`${BASE}/releases/v${version}/${ARTIFACT}`]: { body: BYTES },
	};
}

const tempDirs: string[] = [];

afterAll(() => {
	for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

function tempInstall(): { dir: string; execPath: string } {
	const dir = mkdtempSync(join(tmpdir(), "8gent-channel-"));
	tempDirs.push(dir);
	const execPath = join(dir, "8gent");
	writeFileSync(execPath, "the old binary");
	return { dir, execPath };
}

describe("the channel switch", () => {
	test("EIGHT_DOWNLOAD_BASE alone turns the channel on", () => {
		expect(channelBasesFor({})).toEqual([]);
		expect(channelBasesFor({ EIGHT_DOWNLOAD_BASE: "   " })).toEqual([]);
		expect(channelBasesFor({ EIGHT_DOWNLOAD_BASE: BASE })).toEqual([BASE]);
	});

	test("the platform name follows the channel's", () => {
		expect(channelPlatformKey("linux", "x64")).toBe("linux-x64");
		expect(channelPlatformKey("linux", "arm64")).toBe("linux-arm64");
		expect(channelPlatformKey("darwin", "arm64")).toBe("darwin-arm64");
		expect(channelPlatformKey("win32", "x64")).toBe("windows-x64");
		expect(channelPlatformKey("linux", "ia32")).toBe(null);
	});
});

describe("the updater's channel branch", () => {
	test("the channel is used and GitHub is never asked", async () => {
		const { dir, execPath } = tempInstall();
		const fetchImpl = fakeFetch(channelRoutes());
		const res = await runSelfUpdate({
			currentVersion: "0.20.48",
			channel: "binary",
			env: { EIGHT_DOWNLOAD_BASE: BASE, EIGHT_HOME: dir },
			execPath,
			platform: "linux",
			arch: "x64",
			fetchImpl,
			probeVersion: async () => "8gent Code v0.20.49",
			log: () => {},
		});
		expect(res.status).toBe("updated");
		expect(fetchImpl.calls.some((u) => u.includes("github.com"))).toBe(false);
		expect(readFileSync(execPath, "utf8")).toBe("8gent Code v0.20.49");
		const marker = readFileSync(join(dir, ".8gent", "install.json"), "utf8");
		expect(marker).toContain("version 0.20.49");
		expect(marker).toContain("previous 0.20.48");
	});

	test("a channel with the version already installed downloads no artifact", async () => {
		const { dir, execPath } = tempInstall();
		const fetchImpl = fakeFetch(channelRoutes("0.20.48"));
		const res = await runSelfUpdate({
			currentVersion: "0.20.48",
			channel: "binary",
			env: { EIGHT_DOWNLOAD_BASE: BASE, EIGHT_HOME: dir },
			execPath,
			platform: "linux",
			arch: "x64",
			fetchImpl,
			probeVersion: async () => "8gent Code v0.20.48",
			log: () => {},
		});
		expect(res.status).toBe("current");
		expect(fetchImpl.calls.some((u) => u.includes("/releases/"))).toBe(false);
		expect(readFileSync(execPath, "utf8")).toBe("the old binary");
	});

	test("when the channel and GitHub are both dead, one line names every source", async () => {
		const { dir, execPath } = tempInstall();
		const fetchImpl = fakeFetch({});
		const res = await runSelfUpdate({
			currentVersion: "0.20.48",
			channel: "binary",
			env: { EIGHT_DOWNLOAD_BASE: "https://dead.invalid", EIGHT_HOME: dir },
			execPath,
			platform: "linux",
			arch: "x64",
			fetchImpl,
			probeVersion: async () => "",
			log: () => {},
		});
		expect(res.status).toBe("failed");
		const line = describeResult(res);
		expect(line).not.toContain("\n");
		expect(line).toContain("dead.invalid");
		expect(line).toContain("GitHub releases");
		expect(line).toContain("Nothing was installed");
		expect(readFileSync(execPath, "utf8")).toBe("the old binary");
	});

	test("a channel with an older version never downgrades the running copy", async () => {
		const { dir, execPath } = tempInstall();
		const fetchImpl = fakeFetch(channelRoutes("0.20.47"));
		const res = await runSelfUpdate({
			currentVersion: "0.20.48",
			channel: "binary",
			env: { EIGHT_DOWNLOAD_BASE: BASE, EIGHT_HOME: dir },
			execPath,
			platform: "linux",
			arch: "x64",
			fetchImpl,
			probeVersion: async () => "8gent Code v0.20.47",
			log: () => {},
		});
		expect(res.status).toBe("refused-downgrade");
		expect(readFileSync(execPath, "utf8")).toBe("the old binary");
		expect(existsSync(join(dir, `0.20.47-${ARTIFACT}`))).toBe(false);
	});

	test("without EIGHT_DOWNLOAD_BASE the channel is not consulted at all", async () => {
		const { dir, execPath } = tempInstall();
		const download = "https://github.com/8gi-foundation/8gent-code/releases/download/v0.20.49";
		const fetchImpl = fakeFetch({
			"https://api.github.com/repos/8gi-foundation/8gent-code/releases?per_page=100": {
				body: [
					{
						tag_name: "v0.20.49",
						assets: [
							{ name: ARTIFACT, browser_download_url: `${download}/${ARTIFACT}` },
							{ name: "SHA256SUMS", browser_download_url: `${download}/SHA256SUMS` },
						],
					},
				],
			},
			[`${download}/${ARTIFACT}`]: { body: BYTES },
			[`${download}/SHA256SUMS`]: { body: `${SHA}  ${ARTIFACT}\n` },
		});
		const res = await runSelfUpdate({
			currentVersion: "0.20.48",
			channel: "binary",
			env: { EIGHT_HOME: dir },
			execPath,
			platform: "linux",
			arch: "x64",
			fetchImpl,
			signingKey: "",
			probeVersion: async () => "8gent Code v0.20.49",
			log: () => {},
		});
		expect(res.status).toBe("updated");
		expect(fetchImpl.calls.some((u) => u.includes("downloads.8gi.org"))).toBe(false);
	});
});
