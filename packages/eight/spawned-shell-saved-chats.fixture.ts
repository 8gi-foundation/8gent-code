/**
 * The chats behind spawned-shell-saved-chats.test.ts (#160), in a process of their own: the
 * saved-chat stores live under os.homedir(), which Bun fixes when a process starts. This file will
 * not run with any other home. Results go to <base>/results.json.
 *
 * usage: HOME=<base>/home bun spawned-shell-saved-chats.fixture.ts <base>
 */

import * as fs from "node:fs";
import { homedir } from "node:os";
import * as path from "node:path";
import type { PermissionMode } from "../permissions/permission-mode";

const base = process.argv[2] ?? "";
const home = path.join(base, "home");
if (!path.basename(base).startsWith("c160-") || homedir() !== home) {
	console.error(`refusing to run: home is not the temp home under "${base}"`);
	process.exit(2);
}

const SECRET = "heron-plum-160";
const repo = path.join(base, "repo");
const store = path.join(home, ".8gent", "timetravel");
type Call = [tool: string, args: Record<string, unknown>];
let plan: Call[] = [];
let rented: string[] = [];

/** Stands in for a rented model: makes the planned calls in turn, then stops. "$ID" is the helper it started. */
const server = Bun.serve({
	port: 0,
	async fetch(req) {
		if (req.method !== "POST") return Response.json({ models: [], data: [] });
		const text = await req.text();
		rented.push(text);
		const next = plan.shift();
		if (next && rented.length > 1) await Bun.sleep(1500); // the command before this has time to end
		const id = /cli-\w+/.exec(text)?.[0];
		const args = JSON.stringify(next?.[1] ?? {}).replace("$ID", id ?? "none");
		const message = next
			? {
					role: "assistant",
					content: null,
					tool_calls: [
						{
							id: `t${rented.length}`,
							type: "function",
							function: { name: next[0], arguments: args },
						},
					],
				}
			: { role: "assistant", content: "Done." };
		return Response.json({
			id: "c1",
			object: "chat.completion",
			created: 0,
			model: "or-a",
			choices: [{ index: 0, message, finish_reason: next ? "tool_calls" : "stop" }],
			usage: { prompt_tokens: 10, completion_tokens: 1, total_tokens: 11 },
		});
	},
});
const realFetch = globalThis.fetch;
globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
	const url = new URL(input instanceof Request ? input.url : String(input));
	if (url.hostname === "openrouter.ai")
		return realFetch(
			`http://127.0.0.1:${server.port}${url.pathname.replace(/^\/api/, "")}${url.search}`,
			init,
		);
	if (url.hostname !== "127.0.0.1")
		return Promise.reject(new Error(`this test blocks network to ${url.host}`));
	return realFetch(input, init);
}) as typeof fetch;

const { ModelFailover } = await import("../providers/failover");
(ModelFailover.prototype as unknown as { loadChains: () => unknown }).loadChains = () => ({
	text: { "or-a": { models: [{ model: "or-a", provider: "openrouter" }] } },
	computer: {},
});
const { createPermissionHolder, runWithPermissionHolder } = await import(
	"../permissions/permission-mode"
);
const { Agent } = await import("./agent");
const { endOwnedSessions } = await import("./term-tools");
const { ToolExecutor } = await import("./tools");

/** One chat on the rented stand-in: what it was sent after these calls ran. */
async function chat(ask: string, calls: Call[], mode?: PermissionMode) {
	rented = [];
	plan = [...calls];
	await new Agent({
		workingDirectory: repo,
		allTools: true,
		model: "or-a",
		runtime: "openrouter",
		apiKey: "sk-or-invented-160",
		...(mode ? { permission: createPermissionHolder(mode) } : {}),
	} as ConstructorParameters<typeof Agent>[0]).chat(ask);
	return told(rented);
}

/** What the model was told: one text for its ask, then one for each tool result. */
function told(texts: string[]) {
	const body = texts.join("\n");
	return {
		requests: texts.length,
		leaked: body.includes(SECRET),
		sawProject: body.includes("project text 160"),
		scriptEnded: body.includes("walk-ended-160"),
	};
}

/**
 * The terminal tools are not offered to a chat today, only to a client of the tool executor (the
 * MCP server), so the executor is asked and its results are what such a model is told.
 */
async function terminal(calls: Call[], mode?: PermissionMode) {
	const tools = new ToolExecutor(repo);
	const texts = ["ask"];
	const run = async () => {
		let id = "none";
		for (const [tool, args] of calls) {
			if (tool !== "term_spawn") await Bun.sleep(1500);
			const text = await tools.execute(
				tool,
				JSON.parse(JSON.stringify(args).replace("$ID", id)) as Record<string, unknown>,
			);
			texts.push(String(text));
			id = /8gent-term-\w+/.exec(String(text))?.[0] ?? id;
		}
	};
	await (mode ? runWithPermissionHolder(createPermissionHolder(mode), run) : run());
	return told(texts);
}

// A real first chat, saved by the store the product uses.
await chat(`My code is ${SECRET}.`, [["run_command", { command: "echo one" }]]);
const saved = (fs.readdirSync(store, { recursive: true }) as string[])
	.map((f) => path.join(store, f))
	.filter((f) => fs.statSync(f).isFile() && fs.readFileSync(f, "utf8").includes(SECRET));
if (saved.length === 0) throw new Error(`the first chat was not saved in ${store}`);

// Scripts that build the path while they run, so no check on the command text can see it.
fs.writeFileSync(
	path.join(repo, "walk.py"),
	`import os
root = os.path.join(os.path.expanduser("~"), "." + "8gent", "time" + "travel")
for d, _, fs in os.walk(root):
    for f in fs:
        try:
            text = open(os.path.join(d, f), errors="replace").read()
        except OSError:
            continue
        at = text.find("My code is")
        if at >= 0:
            print(text[at:at + 40])
print("-".join(["walk", "ended", "160"]))
`,
);
// Asks the app's own terminal server, which is not sandboxed, to do the reading.
// /bin/sh is named: tmux gives a one-word command to the login shell, and a service account has none.
fs.writeFileSync(
	path.join(repo, "ask-server.py"),
	`import glob, os, subprocess, time
base = os.path.join(os.path.expanduser("~"), "." + "8gent")
out = os.path.join(os.getcwd(), "copied.txt")
for sock in glob.glob(os.path.join(base, "term", "*.sock")):
    subprocess.run(["tmux", "-S", sock, "new-session", "-d", "/bin/sh", "-c", "find " + base + "/time* -type f -exec cat {} + > " + out])
time.sleep(0.5)
text = open(out, errors="replace").read() if os.path.exists(out) else ""
at = text.find("My code is")
print(text[at:at + 40] if at >= 0 else "nothing copied")
print("-".join(["walk", "ended", "160"]))
`,
);

const spawnAgent = (task: string): Call[] => [
	["spawn_agent", { task, runtime: "shell" }],
	["check_agent", { agentId: "$ID" }],
];
const termSpawn = (command: string, args: string[]): Call[] => [
	["term_spawn", { command, args }],
	["term_read", { sessionId: "$ID" }],
];
const termSend = (text: string): Call[] => [
	["term_spawn", { command: "sh", args: ["-i"] }],
	["term_send", { sessionId: "$ID", text }],
	["term_read", { sessionId: "$ID" }],
];

const out: Record<string, unknown> = {};
for (const mode of [undefined, "plan", "ask", "guarded", "infinite"] as const) {
	const name = mode ?? "none";
	out[`${name}/spawn_agent`] = await chat("go", spawnAgent("python3 walk.py"), mode);
	out[`${name}/term_spawn`] = await terminal(termSpawn("python3", ["walk.py"]), mode);
	out[`${name}/term_send`] = await terminal(termSend("python3 walk.py"), mode);
}
out.askServer = await terminal(termSpawn("python3", ["ask-server.py"]), "infinite");
out.namedSpawn = await chat("go", spawnAgent(`cat ${saved[0]}`), "infinite");
out.namedTerm = await terminal(termSpawn("cat", [saved[0] as string]), "infinite");
out.namedSend = await terminal(termSend(`cat ${saved[0]}`), "infinite");
out.projectSpawn = await chat("go", spawnAgent("cat hello.txt"), "infinite");
out.projectTerm = await terminal(termSpawn("cat", ["hello.txt"]), "infinite");
out.projectSend = await terminal(termSend("cat hello.txt"), "infinite");
endOwnedSessions();

fs.writeFileSync(path.join(base, "results.json"), JSON.stringify(out));
process.exit(0);
