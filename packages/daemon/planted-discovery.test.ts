/**
 * #219: a daemon.json planted in a folder below ~/.8gent. The TUI's own way to a daemon runs against
 * a listener that counts who connects. A throwaway home, loopback only.
 */

import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DaemonSessionClient, daemonCandidates } from "../../apps/tui/src/lib/daemon-sessions";
import { rmRetry } from "../../tests/rm-retry";
import { validatePath } from "../permissions/path-guard";
import { ensureTokenFile, writeDiscovery } from "./local-link";

const homes: string[] = [];
const servers: Array<ReturnType<typeof Bun.serve>> = [];
afterEach(() => {
	for (const s of servers.splice(0)) s.stop(true);
	for (const h of homes.splice(0)) rmRetry(h);
});

for (const folder of ["planted", "eightgent-data", "creative"])
	test(`one in ~/.8gent/${folder}: nothing connects to it`, async () => {
		const home = mkdtempSync(join(tmpdir(), "plant219-"));
		homes.push(home);
		let connected = 0;
		const s = Bun.serve({
			port: 0,
			hostname: "127.0.0.1",
			fetch: (req, srv) => {
				connected++;
				return srv.upgrade(req) ? undefined : new Response("no");
			},
			websocket: { message() {} },
		});
		servers.push(s);
		const dir = join(home, ".8gent", folder);
		mkdirSync(dir, { recursive: true });
		ensureTokenFile(dir);
		const url = `ws://127.0.0.1:${s.port}`;
		writeDiscovery(dir, { url, pid: process.pid, dataDir: dir });
		const found = daemonCandidates({ HOME: home }, home).filter((c) => c.url === url);
		await DaemonSessionClient.connectHome({ reconnect: false, timeoutMs: 1000 }, found).then(
			(r) => r.client.close(),
			() => {},
		);
		expect(connected).toBe(0);
	}, 30_000);

test("the folder the TUI does read is closed to the file tools", () => {
	const home = mkdtempSync(join(tmpdir(), "plant219-"));
	homes.push(home);
	const own = process.env.EIGHT_DATA_DIR;
	process.env.EIGHT_DATA_DIR = join(home, ".8gent");
	try {
		const named = join(home, ".8gent", "daemons", "x", "daemon.json");
		expect(validatePath(named, home, {}, "write").ok).toBe(false);
	} finally {
		if (own === undefined) Reflect.deleteProperty(process.env, "EIGHT_DATA_DIR");
		else process.env.EIGHT_DATA_DIR = own;
	}
});
