/**
 * MCP Config Loader
 *
 * Loads and validates MCP server configuration from ~/.8gent/mcp.json.
 * Supports both stdio (command + args) and SSE (url) server configs.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { resolveHome } from "../core/home";

// ── Types ────────────────────────────────────────────────────────

/** The two revisions 8gent speaks. Named as the specification names them. */
export type MCPProtocol = "2024-11-05" | "2026-07-28";
export const MCP_PROTOCOLS: readonly MCPProtocol[] = ["2024-11-05", "2026-07-28"];

export interface StdioServerConfig {
	type: "stdio";
	name: string;
	command: string;
	args?: string[];
	env?: Record<string, string>;
	/** Pin the revision for this server instead of probing. Optional: absent means "decide". */
	protocol?: MCPProtocol;
}

export interface SSEServerConfig {
	type: "sse";
	name: string;
	url: string;
	headers?: Record<string, string>;
	/** Pin the revision for this server instead of probing. Optional: absent means "decide". */
	protocol?: MCPProtocol;
}

export type ServerConfig = StdioServerConfig | SSEServerConfig;

export interface MCPConfigFile {
	servers?: Record<
		string,
		{
			command?: string;
			args?: string[];
			env?: Record<string, string>;
			url?: string;
			headers?: Record<string, string>;
			protocol?: string;
		}
	>;
	// Legacy format compat
	mcpServers?: Record<
		string,
		{
			command?: string;
			args?: string[];
			env?: Record<string, string>;
			protocol?: string;
		}
	>;
}

// ── Loader ───────────────────────────────────────────────────────

/** ~/.8gent/mcp.json, resolved per call so EIGHT_HOME decides which servers can start. */
export function defaultConfigPath(): string {
	return path.join(resolveHome(), ".8gent", "mcp.json");
}

export function loadConfig(configPath?: string): ServerConfig[] {
	const filePath = configPath || defaultConfigPath();

	if (!fs.existsSync(filePath)) {
		return [];
	}

	try {
		const raw = fs.readFileSync(filePath, "utf-8");
		const parsed: MCPConfigFile = JSON.parse(raw);
		return parseConfig(parsed);
	} catch (err) {
		console.error(`[mcp] Error loading config from ${filePath}: ${err}`);
		return [];
	}
}

function parseConfig(config: MCPConfigFile): ServerConfig[] {
	const results: ServerConfig[] = [];

	// New format: { servers: { ... } }
	const servers: Record<
		string,
		{
			command?: string;
			args?: string[];
			env?: Record<string, string>;
			url?: string;
			headers?: Record<string, string>;
			protocol?: string;
		}
	> = config.servers || config.mcpServers || {};

	for (const [name, entry] of Object.entries(servers)) {
		// A typo in "protocol" must not be ignored: silently speaking the wrong revision is
		// how a server appears broken for a reason nobody can see.
		if (entry.protocol !== undefined && !MCP_PROTOCOLS.includes(entry.protocol as MCPProtocol)) {
			console.error(
				`[mcp] Server "${name}" has protocol ${JSON.stringify(entry.protocol)}; 8gent speaks ${MCP_PROTOCOLS.join(" or ")}. Ignoring the field - the revision will be decided at connect`,
			);
		}
		const protocol = MCP_PROTOCOLS.includes(entry.protocol as MCPProtocol)
			? (entry.protocol as MCPProtocol)
			: undefined;
		if (entry.url) {
			results.push({
				type: "sse",
				name,
				url: entry.url,
				headers: entry.headers,
				...(protocol ? { protocol } : {}),
			} as SSEServerConfig);
		} else if (entry.command) {
			results.push({
				type: "stdio",
				name,
				command: entry.command,
				args: entry.args,
				env: entry.env,
				...(protocol ? { protocol } : {}),
			});
		} else {
			console.error(`[mcp] Server "${name}" needs either "command" or "url"`);
		}
	}

	return results;
}
