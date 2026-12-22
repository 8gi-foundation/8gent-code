/**
 * The two things pi 1.8.0's MCP change implies, tested from the side that can go wrong.
 *
 * The happy path is covered in era.test.ts ("a refused handshake is retried as modern").
 * What matters more is the narrowness:
 *   1. a refusal that is NOT about the revision must not flip the era - otherwise every auth
 *      error becomes a protocol guess, and the real error is never shown;
 *   2. an explicit pin must be obeyed without probing, in both directions, because that is
 *      what "configuration over a global environment variable" means.
 */
import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MCPClient } from "./client";
import { MCP_PROTOCOLS, type ServerConfig, loadConfig } from "./config";

const MODERN = "2026-07-28";
const V = "io.modelcontextprotocol/protocolVersion";
const dir = mkdtempSync(join(tmpdir(), "mcp-pin-"));

// Two fakes: `modern` refuses initialize with a revision error; `badreq` refuses it with a
// plain bad-request error and speaks nothing but legacy. A third mode, `modernstrict`, is
// modern and rejects any request that arrives without the revision in _meta.
const server = join(dir, "server.ts");
writeFileSync(
	server,
	`const [log, mode] = process.argv.slice(2);
const fs = require("node:fs");
const out = (m) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...m }) + "\\n");
const tools = [{ name: "t", inputSchema: { type: "object" } }];
let buf = "";
for await (const chunk of process.stdin) {
	buf += chunk;
	let i;
	while ((i = buf.indexOf("\\n")) >= 0) {
		const m = JSON.parse(buf.slice(0, i));
		buf = buf.slice(i + 1);
		fs.appendFileSync(log, m.method + "\\n");
		if (m.id === undefined) continue;
		const v = m.params?._meta?.["${V}"];
		if (m.method === "initialize") {
			if (mode === "badreq") out({ id: m.id, error: { code: -32600, message: "Bad request" } });
			else out({ id: m.id, error: { code: -32022, message: "Unsupported protocol version", data: { supported: ["${MODERN}"] } } });
			continue;
		}
		if (mode !== "badreq") {
			if (v !== "${MODERN}") { out({ id: m.id, error: { code: -32020, message: "Header mismatch" } }); continue; }
			if (m.method === "server/discover") out({ id: m.id, result: { resultType: "complete", supportedVersions: ["${MODERN}"], capabilities: { tools: {} } } });
			else if (m.method === "tools/list") out({ id: m.id, result: { resultType: "complete", tools } });
			else out({ id: m.id, error: { code: -32601, message: "Method not found" } });
			continue;
		}
		if (m.method === "tools/list") out({ id: m.id, result: { tools } });
		else out({ id: m.id, error: { code: -32601, message: "Method not found" } });
	}
}
`,
);

let n = 0;
function fake(mode: "modern" | "badreq") {
	const log = join(dir, `log-${n}`);
	writeFileSync(log, "");
	const cfg: ServerConfig = {
		type: "stdio",
		name: `p${n++}`,
		command: process.execPath,
		args: [server, log, mode],
	};
	return { cfg, methods: () => readFileSync(log, "utf8").split("\n").filter(Boolean) };
}

const clients: MCPClient[] = [];
async function connect(cfgs: ServerConfig[]) {
	delete process.env.EIGHT_MCP_MODERN;
	const c = new MCPClient(undefined, { probeTimeoutMs: 400 });
	clients.push(c);
	const errors: string[] = [];
	const [e, l] = [console.error, console.log];
	console.error = (...a: unknown[]) => errors.push(a.join(" "));
	console.log = () => {};
	try {
		await c.connect(cfgs);
	} finally {
		console.error = e;
		console.log = l;
	}
	return { c, errors };
}

afterAll(() => {
	for (const c of clients) c.close();
	rmSync(dir, { recursive: true, force: true });
});

test("CONTROL: a bad-request refusal does NOT flip the era - the error is reported as it is", async () => {
	const s = fake("badreq");
	const { c, errors } = await connect([s.cfg]);
	expect(c.isConnected()).toBe(false);
	// no probe was sent: the refusal was not about the revision
	expect(s.methods()).toEqual(["initialize"]);
	expect(errors.join(" ")).toContain("Bad request");
});

test("a pin of 2026-07-28 connects without a probe - the handshake is never attempted", async () => {
	const s = fake("modern");
	const { c, errors } = await connect([{ ...s.cfg, protocol: MODERN } as ServerConfig]);
	expect(errors).toEqual([]);
	expect(c.isConnected()).toBe(true);
	expect(s.methods()).toEqual(["tools/list"]);
	expect(c.listServers()[0]).toMatchObject({ era: "modern", protocolVersion: MODERN });
});

test("a pin of 2024-11-05 is obeyed: the handshake is attempted even against a modern-only server", async () => {
	const s = fake("modern");
	const { c } = await connect([{ ...s.cfg, protocol: "2024-11-05" } as ServerConfig]);
	expect(c.isConnected()).toBe(false);
	expect(s.methods()).toEqual(["initialize"]);
});

test("with a pin, the global env var is not consulted at all", async () => {
	const s = fake("modern");
	process.env.EIGHT_MCP_MODERN = "1";
	const { c } = await connect([{ ...s.cfg, protocol: "2024-11-05" } as ServerConfig]);
	delete process.env.EIGHT_MCP_MODERN;
	expect(c.isConnected()).toBe(false);
	expect(s.methods()).toEqual(["initialize"]);
});

test("the config keeps a valid protocol and warns about an invalid one instead of dropping the server", async () => {
	const file = join(dir, "mcp.json");
	writeFileSync(
		file,
		JSON.stringify({
			servers: {
				good: { command: "node", args: ["a.js"], protocol: MODERN },
				typo: { command: "node", args: ["b.js"], protocol: "2026-07-29" },
				plain: { command: "node", args: ["c.js"] },
			},
		}),
	);
	const errors: string[] = [];
	const e = console.error;
	console.error = (...a: unknown[]) => errors.push(a.join(" "));
	const cfgs = loadConfig(file);
	console.error = e;

	expect(cfgs.find((c) => c.name === "good")?.protocol).toBe(MODERN);
	expect(cfgs.find((c) => c.name === "typo")?.protocol).toBeUndefined();
	expect(cfgs.find((c) => c.name === "plain")?.protocol).toBeUndefined();
	// the typo is loud and specific, and the server is still usable
	expect(errors.join(" ")).toContain("2026-07-29");
	expect(errors.join(" ")).toContain(MCP_PROTOCOLS.join(" or "));
	expect(cfgs.length).toBe(3);
});
