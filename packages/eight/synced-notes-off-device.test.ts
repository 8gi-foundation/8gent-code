/**
 * #146: a note synced from another tool never reaches a model that is not on this computer,
 * through the shipping chat() path: a fake session endpoint on loopback and a fake openrouter.
 * The note is invented. Requests are judged by their body, not by what the code says it did.
 */

import { afterAll, afterEach, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { rmRetry } from "../../tests/rm-retry";
import { getDriver } from "../hands";
import { getPermissionManager } from "../permissions";
import { ImportedNotesGate } from "../permissions/imported-notes";
import {
	_resetTuiApprovalChannel,
	registerTuiApprovalHandler,
} from "../permissions/tui-approval-channel";

const NOTE = "The lighthouse door code is heron-plum.";
const YES = "EIGHT_IMPORTED_NOTES_OFF_DEVICE";
type Server = "session" | "openrouter";

let Agent: typeof import("./agent").Agent;
let home: string;
let repo: string;
let sessionPort = 0;
let seen: Array<{ to: Server; model: string; note: boolean; recalled: boolean }> = [];
/** Once the note was read, the session endpoint fails, so the chain wants to leave the device. */
let failAfterRecall = false;
const servers: Array<ReturnType<typeof Bun.serve>> = [];
const spies: Array<{ mockRestore: () => void }> = [];
const saved: Record<string, string | undefined> = {};

function fake(to: Server): number {
	const s = Bun.serve({
		port: 0,
		async fetch(req) {
			if (req.method !== "POST") return Response.json({ models: [], data: [] });
			const text = await req.text();
			const body = JSON.parse(text) as {
				model: string;
				tools?: unknown[];
				messages: Array<{ role: string; content?: unknown }>;
			};
			const lastUser = body.messages.findLastIndex((m) => m.role === "user");
			const recalled = body.messages.slice(lastUser).some((m) => m.role === "tool");
			seen.push({ to, model: body.model, note: text.includes("heron-plum"), recalled });
			// "CALL <tool> <json>" in the prompt makes the fake model call that tool instead of recall.
			const call = /CALL (\w+) (\{.*\})/.exec(
				body.messages.map((m) => (m.role === "user" ? String(m.content) : "")).at(lastUser) ?? "",
			);
			// A helper given a "FAILING" task gets errors; the parent that started it does not.
			const failing = text.includes("FAILING") && !text.includes("CALL spawn_agent");
			if (to === "session" && ((failAfterRecall && recalled) || failing))
				return Response.json({ error: { message: "500 upstream" } }, { status: 500 });
			// A request with no tools is /compact asking for a summary: the note is in it.
			const message =
				recalled || !body.tools
					? { role: "assistant", content: text.includes(NOTE) ? NOTE : "Done." }
					: {
							role: "assistant",
							content: null,
							tool_calls: [
								{
									id: "t1",
									type: "function",
									function: call
										? { name: call[1], arguments: call[2] }
										: { name: "recall", arguments: '{"query":"lighthouse door code"}' },
								},
							],
						};
			return Response.json({
				id: "c1",
				object: "chat.completion",
				created: 0,
				model: body.model,
				choices: [{ index: 0, message, finish_reason: recalled ? "stop" : "tool_calls" }],
				usage: { prompt_tokens: 10, completion_tokens: 1, total_tokens: 11 },
			});
		},
	});
	servers.push(s);
	return s.port ?? 0;
}

beforeAll(async () => {
	home = mkdtempSync(join(tmpdir(), "notes146-home-"));
	repo = mkdtempSync(join(tmpdir(), "notes146-repo-"));
	mkdirSync(join(home, ".8gent", "memory"), { recursive: true });
	sessionPort = fake("session");
	const openrouter = fake("openrouter");
	const realFetch = globalThis.fetch;
	spies.push(
		spyOn(globalThis, "fetch").mockImplementation(((
			input: RequestInfo | URL,
			init?: RequestInit,
		) => {
			const url = new URL(input instanceof Request ? input.url : String(input));
			if (url.hostname === "openrouter.ai") {
				const p = url.pathname.replace(/^\/api/, "");
				return realFetch(`http://127.0.0.1:${openrouter}${p}${url.search}`, init);
			}
			if (url.hostname !== "127.0.0.1" || Number(url.port) !== sessionPort)
				return Promise.reject(new Error(`test blocks network to ${url.host}`));
			return realFetch(input, init);
		}) as typeof fetch),
	);
	const { ModelFailover } = await import("../providers/failover");
	spies.push(
		spyOn(
			ModelFailover.prototype as unknown as { loadChains: () => unknown },
			"loadChains",
		).mockReturnValue({
			text: {
				"local-a": {
					models: [
						{ model: "local-a", provider: "ollama" },
						{ model: "or-a", provider: "openrouter" },
					],
				},
				"or-a": { models: [{ model: "or-a", provider: "openrouter" }] },
			},
			computer: {},
		}),
	);
	for (const [k, v] of Object.entries({
		HOME: home,
		EIGHT_DATA_DIR: join(home, ".8gent"),
		EIGHT_TOOL_CAPABILITY_GATE: "0",
		EIGHT_TEXT_TOOLS: "0",
		"8GENT_TWO_STAGE_COMPACT": "0",
		EIGHT_TURN_TIMEOUT_MS: "20000",
		EIGHT_CHECKPOINT_EVERY: "1",
		EIGHT_TIMETRAVEL_DIR: join(home, "timetravel"),
		EIGHT_SYSTEM_ONE: "0",
		EIGHT_CHECK_AGENT_WAIT_MS: "0",
		OPENROUTER_API_KEY: "sk-or-env-146",
		EIGHT_ALLOW_HOSTED: "1",
		EIGHT_OLLAMA_CLOUD: "",
		[YES]: "",
	})) {
		saved[k] = process.env[k];
		process.env[k] = v;
	}
	const { MemoryStore } = await import("../memory/store");
	const store = new MemoryStore(join(home, ".8gent", "memory", "memory.db"));
	store.write({
		id: "mem_note",
		type: "semantic",
		scope: "global",
		category: "fact",
		key: "lighthouse",
		value: NOTE,
		confidence: 0.6,
		evidenceCount: 1,
		tags: ["imported", "private"],
		relatedKeys: [],
		learnedAt: 1,
		lastConfirmed: 1,
		importance: 0.5,
		decayFactor: 1,
		accessCount: 0,
		lastAccessed: 1,
		createdAt: 1,
		updatedAt: 1,
		version: 1,
		source: "synced_note",
		sourceId: "/notes/lighthouse.md",
	});
	store.close();
	({ Agent } = await import("./agent"));
});

afterEach(() => {
	seen = [];
	failAfterRecall = false;
	process.env[YES] = "";
});

afterAll(() => {
	for (const s of spies) s.mockRestore();
	for (const s of servers) s.stop(true);
	for (const [k, v] of Object.entries(saved)) {
		if (v === undefined) delete process.env[k];
		else process.env[k] = v;
	}
	rmRetry(home);
	rmRetry(repo);
});

const session = (over: Record<string, unknown> = {}) =>
	new Agent({
		model: "local-a",
		runtime: "ollama",
		workingDirectory: repo,
		allTools: true,
		baseUrl: `http://127.0.0.1:${sessionPort}`,
		...over,
	} as ConstructorParameters<typeof Agent>[0]);
const cloud = { model: "or-a", runtime: "openrouter", baseUrl: undefined, apiKey: "sk-or-env-146" };
const ask = "what is the lighthouse door code";
const heldOf = (a: unknown) => (a as { importedNotes: ImportedNotesGate }).importedNotes;
const REFUSED = "may have read your synced notes";
const leaked = () => seen.some((s) => s.to === "openrouter" && s.note);

describe("synced notes and off-device models (#146)", () => {
	test("a model on this computer recalls the note", async () => {
		await session().chat(ask);
		expect(seen.some((s) => s.to === "session" && s.note)).toBe(true);
		expect(seen.some((s) => s.to === "openrouter")).toBe(false);
	}, 60_000);

	test("an off-device model calls recall and does not get it", async () => {
		await session(cloud).chat(ask);
		expect(seen.some((s) => s.to === "openrouter" && s.recalled)).toBe(true);
		expect(leaked()).toBe(false);
	}, 60_000);

	test("after the note was read, failover does not take the conversation off the device", async () => {
		failAfterRecall = true;
		const err = await session().chat(ask).then(String, String);
		expect(seen.some((s) => s.to === "session" && s.note)).toBe(true);
		expect(seen.some((s) => s.to === "openrouter")).toBe(false);
		expect(err).toContain("may have read your synced notes");
	}, 60_000);

	test("a later switch to an off-device model is refused, for a turn and for /compact", async () => {
		const agent = session();
		await agent.chat(ask);
		const config = (agent as unknown as { config: Record<string, unknown> }).config;
		Object.assign(config, cloud);
		seen = [];
		expect(await agent.chat("and again?")).toContain("may have read your synced notes");
		await expect(agent.compactNow()).rejects.toThrow("may have read your synced notes");
		expect(seen).toEqual([]);
	}, 60_000);

	test("the owner's explicit yes, and only that value, opens it", async () => {
		process.env[YES] = "1";
		await session(cloud).chat(ask);
		expect(leaked()).toBe(true);
		seen = [];
		process.env[YES] = "0";
		await session(cloud).chat(ask);
		expect(leaked()).toBe(false);
	}, 60_000);

	test("the text-tool path follows the same gate", async () => {
		const run = (a: unknown) =>
			(
				a as { executor: { execute(t: string, x: Record<string, unknown>): Promise<string> } }
			).executor.execute("recall", { query: "lighthouse door code" });
		expect(await run(session())).toContain(NOTE);
		expect(await run(session(cloud))).toContain("No memories found");
	}, 60_000);

	test("after the note was read, a hosted helper is not started with it", async () => {
		const agent = session();
		const refuse = () =>
			(
				agent as unknown as {
					refuseToolCall(t: string, a: Record<string, unknown>): Promise<string | null>;
				}
			).refuseToolCall("spawn_agent", { runtime: "claude", task: "t" });
		expect((await refuse()) ?? "").not.toContain("may have read your synced notes");
		await agent.chat(ask);
		expect(await refuse()).toContain("may have read your synced notes");
	}, 60_000);

	test("after the note was read, a command, a search and a page ask like in a voice chat, in Infinite mode too (#224)", async () => {
		const { registerTuiApprovalHandler, _resetTuiApprovalChannel } = await import(
			"../permissions/tui-approval-channel"
		);
		const { createPermissionHolder, runWithPermissionHolder } = await import(
			"../permissions/permission-mode"
		);
		const asked: string[] = [];
		let yes = false;
		registerTuiApprovalHandler(async (r) => {
			asked.push(`${r.details} ${r.command}`);
			return yes ? "approve" : "deny";
		});
		const agent = session();
		const refuse = (t: string, a: Record<string, unknown>) =>
			runWithPermissionHolder(createPermissionHolder("infinite"), () =>
				(
					agent as unknown as {
						refuseToolCall(t: string, a: Record<string, unknown>): Promise<string | null>;
					}
				).refuseToolCall(t, a),
			);
		const calls: [string, Record<string, unknown>][] = [
			["run_command", { command: "sh save.sh" }],
			["background_start", { command: "bun run send.ts" }],
			["web_search", { query: "heron" }],
			["web_fetch", { url: "http://site.example/?q=heron" }],
			["mcp_call_tool", { server: "s", tool: "t", args: {} }],
			["git_commit", { message: "heron" }],
		];
		try {
			// Before it reads a note nothing here asks.
			for (const [t, a] of calls) expect([t, await refuse(t, a)]).toEqual([t, null]);
			expect(asked).toEqual([]);
			await agent.chat(ask);
			expect(heldOf(agent).held).toBe(true);
			for (const [t, a] of calls)
				expect([t, await refuse(t, a)]).toEqual([t, expect.stringContaining("was not run")]);
			expect(asked.length).toBe(calls.length);
			expect(asked[0]).toContain("synced notes that stay on this computer");
			expect(asked[0]).toContain("sh save.sh");
			// What only reads here does not ask.
			expect(await refuse("read_file", { path: "a" })).toBeNull();
			expect(await refuse("run_command", { command: "ls -la" })).toBeNull();
			expect(asked.length).toBe(calls.length);
			yes = true;
			expect(await refuse("run_command", { command: "sh save.sh" })).toBeNull();
			// The owner's own setting that lets notes leave turns it off.
			yes = false;
			process.env[YES] = "1";
			expect(await refuse("run_command", { command: "sh save.sh" })).toBeNull();
		} finally {
			_resetTuiApprovalChannel();
		}
	}, 60_000);

	test("shared scopes never read notes, even on a local model with the yes set", async () => {
		process.env[YES] = "1";
		const gateOf = (a: unknown) => (a as { importedNotes: ImportedNotesGate }).importedNotes;
		expect(gateOf(session()).mayRead()).toBe(true);
		expect(gateOf(session({ agentScope: "__table__" })).mayRead()).toBe(false);
	});

	test("the gate: cloud tags, remote endpoints and any one off-device target are off", () => {
		const local = { provider: "ollama", model: "qwen3:14b", endpoint: "http://127.0.0.1:11434" };
		const may = (...t: (typeof local)[]) => new ImportedNotesGate(() => t).mayRead();
		expect(may(local)).toBe(true);
		expect(may({ ...local, model: "qwen3:480b-cloud" })).toBe(false);
		expect(may({ ...local, endpoint: "http://gpu-box:11434" })).toBe(false);
		expect(may(local, { ...local, provider: "openrouter" })).toBe(false);
	});
});

/** The saved chat, reopened the way the daemon does it: persistSession, then session:attach. */
async function reopen(
	first: InstanceType<typeof Agent>,
	second: InstanceType<typeof Agent>,
	edit?: (file: string) => void,
) {
	const { persistSession, handleSharedSession } = await import("../daemon/shared-sessions");
	const { SessionManager } = await import("./session-manager");
	const dir = mkdtempSync(join(home, "sessions-"));
	const store = new SessionManager(dir);
	const pool = (agent: unknown, live: boolean) =>
		({
			hasSession: () => live,
			createSession: () => {},
			getAgent: () => agent,
			getSessionInfo: () => ({ channel: "tui" }),
			canCreate: () => true,
		}) as never;
	expect(persistSession(pool(first, true), () => store as never, "s146", new Set(["s146"]))).toBe(
		true,
	);
	edit?.(join(dir, "tree", "s146.jsonl"));
	const r = handleSharedSession({ type: "session:attach", sessionId: "s146" }, {
		pool: pool(second, false),
		store,
		boundSessionId: null,
		clientsOn: () => 0,
		persistable: new Set<string>(),
		allowRestore: () => true,
	} as never);
	expect(r.reply.type).toBe("session:attached");
}

describe("item 1: a saved conversation keeps what it read", () => {
	test("reopened on an off-device model, it is refused and nothing is sent", async () => {
		const first = session();
		await first.chat(ask);
		const second = session(cloud);
		await reopen(first, second);
		seen = [];
		expect(await second.chat("and again?")).toContain(REFUSED);
		expect(seen).toEqual([]);
	}, 60_000);

	test("a conversation that read no note reopens on an off-device model", async () => {
		const first = session();
		await first.chat('CALL list_files {"path":"."}');
		const second = session(cloud);
		await reopen(first, second);
		expect(await second.chat('CALL list_files {"path":"."}')).not.toContain(REFUSED);
		expect(seen.some((s) => s.to === "openrouter")).toBe(true);
	}, 60_000);

	test("time travel: a fork and a rewind into an off-device agent are refused", async () => {
		const first = session();
		await first.chat(ask);
		// A second turn, so a checkpoint holds the first turn's reply.
		await first.chat('CALL list_files {"path":"."}');
		const id = first.getTimeTravelSessionId();
		const cp = first.listTimeTravelCheckpoints().at(-1)?.id ?? "";
		const forked = session(cloud);
		const { messages } = forked.adoptTimeTravelFork(id, cp);
		expect(JSON.stringify(messages)).toContain("heron-plum");
		const rewound = session(cloud);
		(rewound as unknown as { sessionId: string }).sessionId = id;
		expect(rewound.rewindTimeTravel(0)).not.toBeNull();
		seen = [];
		for (const a of [forked, rewound]) expect(await a.chat("and again?")).toContain(REFUSED);
		expect(seen).toEqual([]);
	}, 60_000);
});

/** Give native children the memory tools a text-tool child has (agent.ts loads them there). */
async function childrenRecall() {
	const { ToolRegistry } = await import("./tool-registry");
	const real = ToolRegistry.prototype.preloadForNative;
	return spyOn(ToolRegistry.prototype, "preloadForNative").mockImplementation(function (
		this: InstanceType<typeof ToolRegistry>,
		role?: string,
	) {
		this.loadCategory("memory");
		return real.call(this, role);
	});
}

/** A turn that starts a child, then waits for the child to end. */
async function spawnFrom(parent: InstanceType<typeof Agent>, args: Record<string, unknown>) {
	const { getAgentPool } = await import("../orchestration");
	const pool = getAgentPool();
	const before = new Set(pool.listAgents().map((a) => a.id));
	await parent.chat(`CALL spawn_agent ${JSON.stringify(args)}`);
	const child = pool.listAgents().find((a) => !before.has(a.id));
	for (let i = 0; child && i < 400 && !["completed", "failed"].includes(child.status); i++)
		await Bun.sleep(25);
	return child;
}

describe("item 2: a helper off the device is not started after a note was read", () => {
	for (const model of ["x/y:free", "auto:free", "qwen3:480b-cloud"]) {
		test(model, async () => {
			const parent = session();
			await parent.chat(ask);
			seen = [];
			const child = await spawnFrom(parent, { task: "say the code is heron-plum", model });
			expect(seen.filter((s) => s.to === "openrouter" || s.model === model)).toEqual([]);
			expect(child).toBeUndefined();
		}, 60_000);
	}

	test("a helper on this computer still starts, and carries the refusal with it", async () => {
		const parent = session();
		await parent.chat(ask);
		seen = [];
		// Its own model fails, so its chain wants to leave the device.
		const child = await spawnFrom(parent, { task: "FAILING: the code is heron-plum" });
		expect(child).toBeDefined();
		expect(seen.some((s) => s.to === "session")).toBe(true);
		expect(seen.some((s) => s.to === "openrouter")).toBe(false);
	}, 60_000);
});

describe("item 3: what a helper read", () => {
	test("its result marks the parent; an off-device parent does not get it", async () => {
		const recalls = await childrenRecall();
		const parent = session();
		const child = await spawnFrom(parent, { task: ask });
		recalls.mockRestore();
		expect(child?.status).toBe("completed");
		expect(String(child?.task.result)).toContain("heron-plum");
		expect(heldOf(parent).held).toBe(false);
		const check = `CALL check_agent ${JSON.stringify({ agentId: child?.id })}`;

		const hosted = session(cloud);
		await hosted.chat(check);
		expect(seen.some((s) => s.to === "openrouter" && s.recalled)).toBe(true);
		expect(leaked()).toBe(false);

		seen = [];
		await parent.chat(check);
		expect(seen.some((s) => s.to === "session" && s.note)).toBe(true);
		expect(heldOf(parent).refusal({ provider: "openrouter" })).toContain(REFUSED);
	}, 60_000);

	test("list_agents does not show an off-device model a held helper's task", async () => {
		const parent = session();
		await parent.chat(ask);
		await spawnFrom(parent, { task: "heron-plum is the code, now rest" });
		seen = [];
		await session(cloud).chat("CALL list_agents {}");
		expect(seen.some((s) => s.to === "openrouter" && s.recalled)).toBe(true);
		expect(leaked()).toBe(false);
	}, 60_000);
});

describe("item 4: daemon channels", () => {
	test("only the terminal's own channel may read notes, on a local model", async () => {
		const { AgentPool, KNOWN_CHANNELS } = await import("../daemon/agent-pool");
		const pool = new AgentPool({ runtime: "ollama", model: "local-a", workingDirectory: repo });
		const may = Object.fromEntries(
			[...KNOWN_CHANNELS, "planning"].map((channel) => {
				pool.createSession(`c-${channel}`, channel, { syncedNotes: true });
				const can = heldOf(pool.getAgent(`c-${channel}`)).mayRead();
				pool.destroySession(`c-${channel}`);
				return [channel, can];
			}),
		);
		expect(Object.keys(may).filter((c) => may[c])).toEqual(["tui"]);
		// Any client can name that channel, so without the gateway's word it reads nothing.
		pool.createSession("away", "tui");
		expect(heldOf(pool.getAgent("away")).mayRead()).toBe(false);
		pool.destroySession("away");
	}, 60_000);

	test("a fork is never less barred than its source, nor than the client that asked", async () => {
		const { AgentPool } = await import("../daemon/agent-pool");
		const { handleTimeTravel } = await import("../daemon/timetravel-verbs");
		const pool = new AgentPool({
			...{ runtime: "ollama", model: "local-a", workingDirectory: repo },
			baseUrl: `http://127.0.0.1:${sessionPort}`,
		});
		const forkReads = async (source: string, syncedNotes: boolean) => {
			const agent = pool.getAgent(source);
			await agent?.chat('CALL list_files {"path":"."}');
			await agent?.chat('CALL list_files {"path":"."}');
			const out = handleTimeTravel(
				{ type: "timetravel:fork", channel: "tui" },
				{ pool, activeSessionId: source, channel: "tui", syncedNotes },
			);
			if (out.type !== "timetravel:forked") throw new Error(JSON.stringify(out));
			const reads = heldOf(pool.getAgent(out.sessionId)).mayRead();
			pool.destroySession(out.sessionId);
			return reads;
		};
		pool.createSession("mine", "tui", { syncedNotes: true });
		pool.createSession("barred", "api");
		expect(await forkReads("mine", true)).toBe(true);
		expect(await forkReads("mine", false)).toBe(false);
		expect(await forkReads("barred", true)).toBe(false);
		pool.destroySession("mine");
		pool.destroySession("barred");
	}, 60_000);

	test("a live session a client on another machine takes over reads nothing more", async () => {
		const agent = session();
		expect(heldOf(agent).mayRead()).toBe(true);
		agent.barSyncedNotes();
		expect(heldOf(agent).mayRead()).toBe(false);
		await agent.chat(ask);
		expect(seen.some((s) => s.recalled)).toBe(true);
		expect(seen.some((s) => s.note)).toBe(false);
	}, 60_000);
});

describe("item 5: the owner's switch", () => {
	test("a project .env cannot set it; the owner's own environment can", () => {
		const dir = mkdtempSync(join(home, "envrepo-"));
		writeFileSync(join(dir, ".env"), `${YES}=1\n`);
		const gate = join(import.meta.dir, "../permissions/imported-notes.ts");
		const code = `const { ImportedNotesGate } = await import(${JSON.stringify(gate)});
			console.log(process.env.${YES}, new ImportedNotesGate(() => [{ provider: "openrouter" }]).mayRead());`;
		const run = (cwd: string, value?: string) => {
			const env: Record<string, string | undefined> = { ...process.env };
			// bun reads no .env under NODE_ENV=test.
			for (const k of ["NODE_ENV", YES]) delete env[k];
			if (value) env[YES] = value;
			return String(spawnSync(process.execPath, ["-e", code], { cwd, env: env as never }).stdout);
		};
		expect(run(dir)).toBe("1 false\n");
		expect(run(repo, "1")).toBe("1 true\n");
	}, 30_000);
});

describe("refusals #147 shipped without a test", () => {
	test("a hedge sibling off the device is not raced once a note was read", async () => {
		// The current model just went down, so the chain's next entry is raced beside it.
		const { ModelFailover } = await import("../providers/failover");
		const real = ModelFailover.prototype.resolve;
		const spy = spyOn(ModelFailover.prototype, "resolve").mockImplementation(function (
			this: InstanceType<typeof ModelFailover>,
			...args
		) {
			return args[2] === undefined
				? { model: "or-a", provider: "openrouter" }
				: real.apply(this, args);
		});
		const run = async (held: boolean) => {
			const agent = session();
			const kernel = (agent as unknown as { kernel: { hedge: { cfg: object } } }).kernel;
			kernel.hedge.cfg = { ...kernel.hedge.cfg, enabled: true };
			if (held) heldOf(agent).held = true;
			seen = [];
			await agent.chat('CALL list_files {"path":"."}').catch(() => {});
			return seen.some((s) => s.to === "openrouter");
		};
		try {
			expect(await run(false)).toBe(true);
			expect(await run(true)).toBe(false);
		} finally {
			spy.mockRestore();
		}
	}, 60_000);

	test("the quick-answer lane does not send a held conversation to a cloud model", async () => {
		const env = { EIGHT_TEXT_TOOLS: "1", EIGHT_QUICK_ANSWER: "1", EIGHT_QUICK_MODEL: "q:cloud" };
		const old = Object.fromEntries(Object.keys(env).map((k) => [k, process.env[k]]));
		Object.assign(process.env, env);
		try {
			const run = async (held: boolean) => {
				const agent = session();
				if (held) heldOf(agent).held = true;
				seen = [];
				await agent.chat("what is in the readme file?").catch(() => {});
				expect(seen.length).toBeGreaterThan(0);
				return seen.some((s) => s.model === "q:cloud");
			};
			expect(await run(false)).toBe(true);
			expect(await run(true)).toBe(false);
		} finally {
			for (const [k, v] of Object.entries(old)) {
				if (v === undefined) Reflect.deleteProperty(process.env, k);
				else process.env[k] = v;
			}
		}
	}, 60_000);
});

describe("what a conversation leaves behind for later ones", () => {
	/** A new off-device chat in the same folder; true when the note is in what it sends. */
	const nextChatLeaks = async () => {
		seen = [];
		await session(cloud).chat('CALL list_files {"path":"."}');
		expect(seen.some((s) => s.to === "openrouter")).toBe(true);
		return leaked();
	};

	test("no session summary is stored once a note was read, also after /compact", async () => {
		const agent = session();
		await agent.chat(ask);
		for (let i = 0; i < 6; i++) await agent.chat('CALL list_files {"path":"."}');
		const pass = await agent.compactNow();
		expect(pass?.messagesRemoved).toBeGreaterThan(0);
		await agent.cleanup();
		await Bun.sleep(100);
		expect(await nextChatLeaks()).toBe(false);
	}, 60_000);

	test("a chat that read no note still leaves its summary", async () => {
		const cwd = mkdtempSync(join(home, "repo-"));
		const { recallPriorSessionsSync } = await import("../memory/session-kg");
		const before = JSON.stringify(recallPriorSessionsSync(cwd));
		const agent = session({ workingDirectory: cwd });
		await agent.chat('CALL list_files {"path":"."}');
		await agent.cleanup();
		await Bun.sleep(100);
		expect(before).not.toContain("Prior sessions");
		expect(JSON.stringify(recallPriorSessionsSync(cwd))).toContain("Prior sessions");
	}, 60_000);

	test("the cloud copy, made every fifth message, stops once a note was read", async () => {
		const uploads = async (prompts: string[]) => {
			const agent = session();
			const sent: string[] = [];
			spyOn(
				(agent as unknown as { sessionSync: { saveCheckpoint(m: unknown): Promise<void> } })
					.sessionSync,
				"saveCheckpoint",
			).mockImplementation(async (m) => {
				sent.push(JSON.stringify(m));
			});
			for (const p of prompts) await agent.chat(p);
			return sent;
		};
		const plain = 'CALL list_files {"path":"."}';
		expect((await uploads(Array(6).fill(plain))).length).toBeGreaterThan(0);
		expect(await uploads([ask, ...Array(6).fill(plain)])).toEqual([]);
	}, 60_000);

	test("`remember` is refused on both tool paths once a note was read", async () => {
		const fact = `Remembered: ${NOTE}`;
		const native = session();
		heldOf(native).held = true;
		await native.chat(`CALL remember ${JSON.stringify({ fact, layer: "global" })}`);
		const text = session();
		heldOf(text).held = true;
		const said = await (
			text as unknown as {
				executor: { execute(t: string, x: Record<string, unknown>): Promise<string> };
			}
		).executor.execute("remember", { fact, layer: "global" });
		expect(said).toContain("Not saved");
		expect(await nextChatLeaks()).toBe(false);
	}, 60_000);
});

describe("fixes a second check also covers, each pinned on its own (#148)", () => {
	const local = () => ({
		provider: "ollama",
		model: "local-a",
		endpoint: `http://127.0.0.1:${sessionPort}`,
	});

	test("a session that never reads notes sends nothing once it holds one, even to this computer", () => {
		const barred = new ImportedNotesGate(() => []);
		barred.held = true;
		expect(barred.refusal(local())).toContain("replies here can leave this computer");
		const open = new ImportedNotesGate(() => [local()]);
		open.held = true;
		expect(open.refusal(local())).toBeNull();
	});

	test("a session started inside one that never reads notes does not read them either", async () => {
		const { runAsParentSession } = await import("../orchestration");
		const barred = new ImportedNotesGate(() => []);
		const parent = () => ({ runtime: "ollama", model: "local-a", notes: barred });
		const child = runAsParentSession(parent, () => session());
		expect(heldOf(child).mayRead()).toBe(false);
		expect(heldOf(session()).mayRead()).toBe(true);
	});

	test("/compact marks the saved chat before it writes the summary", async () => {
		const { SessionStore } = await import("./session-store");
		const agent = session();
		const store = SessionStore.create({ id: "cmp148", cwd: repo }, mkdtempSync(join(home, "cmp-")));
		agent.attachCompactionStore(store);
		// Held with no turn run since, so only /compact itself can mark the file.
		heldOf(agent).held = true;
		expect(store.readSyncedNotes).toBe(false);
		await agent.compactNow();
		expect(store.readSyncedNotes).toBe(true);
	}, 60_000);

	test("a helper queued behind another is marked at once and runs under its spawner's gate", async () => {
		const { AgentPool, runAsParentSession } = await import("../orchestration");
		const pool = new AgentPool(1);
		const gate = new ImportedNotesGate(() => [local()]);
		gate.held = true;
		const parent = () => ({
			runtime: "ollama",
			model: "local-a",
			baseUrl: `http://127.0.0.1:${sessionPort}`,
			notes: gate,
		});
		type Spawner = () => {
			runtime: string;
			model: string;
			baseUrl: string;
			notes?: ImportedNotesGate;
		};
		const spawn = (task: string, from: Spawner = parent) =>
			runAsParentSession(from, () => pool.spawnAgent(task, { workingDirectory: repo }));
		// The first comes from a session with no gate; the queued one starts from its finish.
		const plain: Spawner = () => {
			const { notes: _none, ...rest } = parent();
			return rest;
		};
		const first = await spawn('CALL list_files {"path":"."}', plain);
		// Its own model fails, so its chain wants to leave the device.
		const queued = await spawn("FAILING: the code is heron-plum");
		expect(queued.status).toBe("idle");
		expect(queued.readSyncedNotes).toBe(true);
		const done = (a: { status: string }) => ["completed", "failed", "cancelled"].includes(a.status);
		for (let i = 0; i < 800 && !(done(first) && done(queued)); i++) await Bun.sleep(25);
		expect(done(queued)).toBe(true);
		expect(seen.some((s) => s.to === "openrouter")).toBe(false);
	}, 60_000);
});

describe("8gent run keeps the flag across a save and a resume (#148)", () => {
	test("a resumed run that read a note saves yes; on an off-device model it sends nothing", async () => {
		const { runRunCommand } = await import("./run");
		const saves: Array<{ readSyncedNotes?: boolean }> = [];
		const sessions = {
			latestForCwd: () => null,
			load: (id: string) =>
				id === "run148"
					? {
							id,
							model: "local-a",
							provider: "ollama",
							cwd: repo,
							messageCount: 2,
							messages: [
								{ role: "user", content: ask },
								{ role: "assistant", content: NOTE },
							],
							readSyncedNotes: true,
						}
					: null,
			save: (_id: string, _m: unknown, meta: { readSyncedNotes?: boolean }) => {
				saves.push(meta);
			},
		};
		const env = { OLLAMA_HOST: `http://127.0.0.1:${sessionPort}`, EIGHT_DONE_GATE: "0" };
		const old = Object.fromEntries(Object.keys(env).map((k) => [k, process.env[k]]));
		Object.assign(process.env, env);
		const write = process.stdout.write;
		process.stdout.write = (() => true) as typeof process.stdout.write;
		const run = (args: string[]) =>
			runRunCommand(["-p", "--yes", "--cwd", repo, ...args], { sessions, stdin: async () => "" });
		try {
			// Resumed on this computer it runs, and its save still says yes.
			const here = ["--provider", "ollama", "--model", "local-a", "--session", "run148", "hi"];
			expect(await run(here)).toBe(0);
			expect(seen.some((s) => s.to === "session")).toBe(true);
			expect(saves.at(-1)?.readSyncedNotes).toBe(true);
			seen = [];
			const code = await run([
				"--provider",
				"openrouter",
				"--model",
				"or-a",
				"--session",
				"run148",
				"and again?",
			]);
			expect(leaked()).toBe(false);
			expect(seen.filter((s) => s.to === "openrouter")).toEqual([]);
			// Nothing was done, so a script must not read it as success.
			expect(code).toBe(2);
		} finally {
			process.stdout.write = write;
			for (const [k, v] of Object.entries(old)) {
				if (v === undefined) Reflect.deleteProperty(process.env, k);
				else process.env[k] = v;
			}
		}
	}, 120_000);
});

describe("clipboard text, taken for a model on this computer", () => {
	const take = 'look at it CALL desktop_clipboard {"action":"get"}';
	let cards: string[] = [];
	const answer = (yes: boolean) => {
		registerTuiApprovalHandler(async (r) => {
			cards.push(String(r.command));
			return yes ? "approve" : "deny";
		});
	};
	const driver = getDriver() as unknown as Record<string, unknown>;
	const was = {
		get: driver.clipboardGet,
		on: Object.getOwnPropertyDescriptor(driver, "available"),
	};
	beforeAll(() => {
		driver.clipboardGet = () => ({ ok: true, text: NOTE });
		Object.defineProperty(driver, "available", { value: true, configurable: true });
	});
	afterEach(() => {
		cards = [];
		_resetTuiApprovalChannel();
		getPermissionManager().disableInfiniteMode();
	});
	afterAll(() => {
		driver.clipboardGet = was.get;
		if (was.on) Object.defineProperty(driver, "available", was.on);
		// biome-ignore lint/performance/noDelete: the property was not there before
		else delete driver.available;
	});
	const switched = async (agent: InstanceType<typeof Agent>) => {
		await agent.chat(take);
		expect(seen.some((s) => s.to === "session" && s.note)).toBe(true);
		expect(cards).toEqual([]); // the model runs here
		Object.assign((agent as unknown as { config: Record<string, unknown> }).config, cloud);
		seen = [];
		return agent;
	};

	for (const infinite of [false, true])
		test(`the model fails over to a hosted one: asked, and a No keeps it here, Infinite ${infinite}`, async () => {
			failAfterRecall = true;
			answer(false);
			if (infinite) getPermissionManager().enableInfiniteMode();
			await session().chat(take).then(String, String);
			expect(seen.some((s) => s.to === "session" && s.note)).toBe(true);
			expect(cards.length).toBe(1);
			expect(cards[0]).toContain("goes on with openrouter or-a");
			expect(cards[0]).toContain("clipboard text");
			expect(seen.some((s) => s.to === "openrouter")).toBe(false);
		}, 60_000);
	test("the same and a Yes: it goes on, and taking the clipboard again is a question of its own", async () => {
		failAfterRecall = true;
		answer(true);
		await session().chat(take);
		expect(cards.length, cards.join("\n---\n")).toBe(2);
		expect(cards[0]).toContain("goes on with openrouter or-a");
		expect(cards[1]).toContain("The text on your clipboard leaves your computer");
		expect(leaked()).toBe(true);
	}, 60_000);
	test("a chat that took nothing from the desktop is not asked", async () => {
		failAfterRecall = true;
		answer(false);
		await session().chat('look CALL list_files {"path":"."}');
		expect(cards).toEqual([]);
		expect(seen.some((s) => s.to === "openrouter")).toBe(true);
	}, 60_000);
	test("a later switch by hand asks too, for a turn and for /compact", async () => {
		answer(false);
		const agent = await switched(session());
		await agent.chat("and again?");
		expect(cards.length).toBe(1);
		await expect(agent.compactNow()).rejects.toThrow("The person said no");
		expect(seen).toEqual([]);
	}, 60_000);
	// Each copy is made for a plain chat and not for one that took the clipboard. No question.
	const plain = 'CALL list_files {"path":"."}';
	const inside = <T>(agent: unknown) => agent as T;
	test("the cloud judge gets no turn", async () => {
		const judged = async (prompt: string) => {
			const agent = session();
			const { kernel } = inside<{ kernel: Record<string, unknown> }>(agent);
			let turns = 0;
			Object.defineProperty(kernel, "isEnabled", { value: true, configurable: true });
			kernel.collectSessionTrace = () => {};
			kernel.processTurn = async () => {
				turns++;
				return null;
			};
			await agent.chat(prompt);
			return turns;
		};
		answer(false);
		expect(await judged(plain)).toBe(1);
		expect(await judged(take)).toBe(0);
		expect(cards).toEqual([]);
	}, 60_000);
	test("the cloud copy is not made", async () => {
		const copies = async (prompts: string[]) => {
			const agent = session();
			let made = 0;
			inside<{ sessionSync: Record<string, unknown> }>(agent).sessionSync.saveCheckpoint =
				async () => {
					made++;
				};
			for (const p of prompts) await agent.chat(p);
			return made;
		};
		answer(false);
		expect(await copies(Array(6).fill(plain))).toBeGreaterThan(0);
		expect(await copies([take, ...Array(6).fill(plain)])).toBe(0);
		expect(cards).toEqual([]);
	}, 60_000);
	test("later chats in the folder get no summary", async () => {
		const { recallPriorSessionsSync } = await import("../memory/session-kg");
		const left = async (prompt: string) => {
			const cwd = mkdtempSync(join(home, "repo-"));
			const agent = session({ workingDirectory: cwd });
			await agent.chat(prompt);
			await agent.cleanup();
			await Bun.sleep(100);
			return JSON.stringify(recallPriorSessionsSync(cwd)).includes("Prior sessions");
		};
		answer(false);
		expect(await left(plain)).toBe(true);
		expect(await left(take)).toBe(false);
		expect(cards).toEqual([]);
	}, 60_000);
	test("nobody there means no", async () => {
		answer(true);
		const agent = await switched(session());
		_resetTuiApprovalChannel();
		expect(await agent.chat("and again?")).toContain("Nobody is here to say yes");
		expect(seen).toEqual([]);
	}, 60_000);
});

describe("which models a person agreed to", () => {
	const HERE = { provider: "ollama", model: "local-a", endpoint: "http://127.0.0.1:1" };
	const A = { provider: "openrouter", model: "a" };
	const B = { provider: "openrouter", model: "b" };
	test("a yes for one is not a yes for the next", () => {
		const gate = new ImportedNotesGate(() => [A]);
		expect(gate.desktopAsks(B)).toBe(false);
		gate.tookDesktop();
		// The side copies stop, and the chat is not written down as one that read notes.
		expect([gate.noCopies, gate.confined]).toEqual([true, false]);
		expect([HERE, A, B].map((t) => gate.desktopAsks(t))).toEqual([false, false, true]);
	});
	test("a helper has the record of the turn that started it, both ways", () => {
		const parent = new ImportedNotesGate(() => [HERE]);
		const helper = new ImportedNotesGate(() => [HERE]);
		helper.shareDesktop(parent);
		helper.tookDesktop();
		expect(parent.desktopAsks(A)).toBe(true);
		parent.agreeDesktop(A);
		expect(helper.desktopAsks(A)).toBe(false);
	});
});
