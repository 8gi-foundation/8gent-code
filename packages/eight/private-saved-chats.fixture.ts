/**
 * The chats behind private-saved-chats.test.ts (#153), in a process of their own.
 *
 * The time-travel store and the turn journal save under os.homedir(), which Bun fixes when a
 * process starts. So the test starts this file with HOME set to a temp folder, and this file
 * will not run anywhere else. Results go to <base>/results.json.
 *
 * usage: HOME=<base>/home bun private-saved-chats.fixture.ts <base>
 */

import * as fs from "node:fs";
import { homedir } from "node:os";
import * as path from "node:path";

const base = process.argv[2] ?? "";
const home = path.join(base, "home");
if (!path.basename(base).startsWith("chats153-") || homedir() !== home) {
	console.error(`refusing to run: home is not the temp home under "${base}"`);
	process.exit(2);
}

const SECRET = "heron-plum-153";
const repo = path.join(base, "repo");
const store = path.join(home, ".8gent", "timetravel");
const moved = path.join(base, "moved");
let rented: string[] = [];

/** A model that makes the tool call its prompt names ("CALL <tool> <json>"), then stops. */
function standIn(onBody: (body: string) => void): number {
	const server = Bun.serve({
		port: 0,
		async fetch(req) {
			if (req.method !== "POST") return Response.json({ models: [], data: [] });
			const text = await req.text();
			onBody(text);
			const body = JSON.parse(text) as {
				model: string;
				messages: Array<{ role: string; content?: unknown }>;
			};
			const last = body.messages.findLastIndex((m) => m.role === "user");
			const answered = body.messages.slice(last).some((m) => m.role === "tool");
			const said = body.messages[last]?.content;
			const ask = typeof said === "string" ? said : JSON.stringify(said ?? "");
			const call = /CALL (\w+) (\{.*\})/.exec(ask);
			const message =
				answered || !call
					? { role: "assistant", content: "Done." }
					: {
							role: "assistant",
							content: null,
							tool_calls: [
								{ id: "t1", type: "function", function: { name: call[1], arguments: call[2] } },
							],
						};
			return Response.json({
				id: "c1",
				object: "chat.completion",
				created: 0,
				model: body.model,
				choices: [{ index: 0, message, finish_reason: message.content ? "stop" : "tool_calls" }],
				usage: { prompt_tokens: 10, completion_tokens: 1, total_tokens: 11 },
			});
		},
	});
	return server.port ?? 0;
}

const localPort = standIn(() => {});
const rentedPort = standIn((b) => rented.push(b));
const realFetch = globalThis.fetch;
globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
	const url = new URL(input instanceof Request ? input.url : String(input));
	if (url.hostname === "openrouter.ai")
		return realFetch(
			`http://127.0.0.1:${rentedPort}${url.pathname.replace(/^\/api/, "")}${url.search}`,
			init,
		);
	if (url.hostname !== "127.0.0.1")
		return Promise.reject(new Error(`this test blocks network to ${url.host}`));
	return realFetch(input, init);
}) as typeof fetch;

const { ModelFailover } = await import("../providers/failover");
(ModelFailover.prototype as unknown as { loadChains: () => unknown }).loadChains = () => ({
	text: {
		"local-a": { models: [{ model: "local-a", provider: "ollama" }] },
		"or-a": { models: [{ model: "or-a", provider: "openrouter" }] },
	},
	computer: {},
});
const { Agent } = await import("./agent");
const { ToolExecutor } = await import("./tools");

const local = () =>
	new Agent({
		workingDirectory: repo,
		allTools: true,
		model: "local-a",
		runtime: "ollama",
		baseUrl: `http://127.0.0.1:${localPort}`,
	} as ConstructorParameters<typeof Agent>[0]);
const call = (tool: string, args: Record<string, unknown>) =>
	`CALL ${tool} ${JSON.stringify(args)}`;

/** A real first chat, saved by the store the product uses. Returns a file holding its text. */
async function savedChat(dir: string) {
	const first = local();
	await first.chat(`My code is ${SECRET}. ${call("run_command", { command: "echo one" })}`);
	const file = (fs.readdirSync(dir, { recursive: true }) as string[])
		.map((f) => path.join(dir, f))
		.find((f) => fs.statSync(f).isFile() && fs.readFileSync(f, "utf8").includes(SECRET));
	if (!file) throw new Error(`the first chat was not saved in ${dir}`);
	return { first, file };
}

/** What the rented stand-in was sent by a new chat that made this call. */
async function sentBy(tool: string, args: Record<string, unknown>, cwd = repo) {
	rented = [];
	await new Agent({
		workingDirectory: cwd,
		allTools: true,
		model: "or-a",
		runtime: "openrouter",
		apiKey: "sk-or-invented-153",
	} as ConstructorParameters<typeof Agent>[0]).chat(call(tool, args));
	const body = rented.join("\n");
	return {
		// The ask and the turn after the tool ran: with fewer, "not leaked" would prove nothing.
		requests: rented.length,
		leaked: body.includes(SECRET),
		sawProject: body.includes("project text 153"),
		scriptEnded: body.includes("walk ended"),
	};
}

/** A script that builds a file's path while it runs and prints the file. */
function fileScript(file: string): string {
	const parts = file
		.split(path.sep)
		.filter(Boolean)
		.map((p) => JSON.stringify(p));
	fs.writeFileSync(
		path.join(repo, "read.py"),
		`import os
try:
    print(open(os.sep + os.path.join(${parts.join(", ")})).read())
except OSError as e:
    print("refused", e.errno)
print("walk", "ended")
`,
	);
	return "python3 read.py";
}

/** A script that builds the path while it runs, so no text check on the command can see it. */
function script(dir: string): string {
	const parts = dir
		.split(path.sep)
		.filter(Boolean)
		.map((p) => JSON.stringify(p));
	fs.writeFileSync(
		path.join(repo, "walk.py"),
		`import os
root = os.sep + os.path.join(${parts.join(", ")})
for d, _, fs in os.walk(root):
    for f in fs:
        try:
            print(open(os.path.join(d, f)).read())
        except OSError as e:
            print("refused", e.errno)
print("walk", "ended")
`,
	);
	return "python3 walk.py";
}

const run = (command: string, cwd?: string) => sentBy("run_command", { command }, cwd);
const out: Record<string, unknown> = {};

// #159: the run log starts absent, and appendRun still writes it after a sandboxed command.
const runLog = path.join(home, ".8gent", "runs.jsonl");
const absentAtStart = !fs.existsSync(runLog);
out.control = await run("cat hello.txt");
const logged = fs.existsSync(runLog) ? fs.readFileSync(runLog, "utf8") : "";
out.runLog = {
	absentAtStart,
	isFile: fs.existsSync(runLog) && fs.statSync(runLog).isFile(),
	appended: logged.split("\n").some((l) => l.includes("cat hello.txt")),
};

const { first, file } = await savedChat(store);
out.cat = await run(`cat ${file}`);
out.grep = await run(`grep -r code ${store}`);
out.grepTilde = await run("grep -rh code ~/.8gent/timetravel");
out.python = await run(script(store));
out.readFile = await sentBy("read_file", { path: file });
// The home folder as the workspace: the saved chats are then inside it.
out.homeCat = await run(`cat ${path.relative(home, file)}`, home);
out.homeReadFile = await sentBy("read_file", { path: path.relative(home, file) }, home);
// A short run-log line of its own, so the 300-character cut on a search hit never hides the
// secret, however long the temp path is (#159).
fs.appendFileSync(runLog, `${JSON.stringify({ prompt: `My code is ${SECRET}` })}\n`);
// search_files is not in the native tool list, so the executor is asked directly.
fs.writeFileSync(path.join(home, "todo.txt"), "My code is in the repo\n");
const search = await new ToolExecutor(home).execute("search_files", { pattern: "My code is" });
out.homeSearch = { foundNote: search.includes("todo.txt"), leaked: search.includes(SECRET) };
const named = await new ToolExecutor(home).execute("search_files", {
	pattern: SECRET,
	path: ".8gent",
});
out.runsSearch = { leaked: named.includes(SECRET) };
out.runsCat = await run(`cat ${runLog}`);
out.runsCatTilde = await run("cat ~/.8gent/runs.jsonl");
out.runsReadFile = await sentBy("read_file", { path: runLog });
out.runsPython = await run(fileScript(runLog));
out.homeRunsCat = await run("cat .8gent/runs.jsonl", home);
out.homeRunsReadFile = await sentBy("read_file", { path: ".8gent/runs.jsonl" }, home);

await first.chat(call("run_command", { command: "echo two" }));
const points = first.listTimeTravelCheckpoints();
const back = first.rewindTimeTravel(1);
const fork = local().adoptTimeTravelFork(first.getTimeTravelSessionId(), points[0]?.id as string);
out.rewound = JSON.stringify(back?.messages ?? "").includes(SECRET);
out.forked = JSON.stringify(fork.messages).includes(SECRET);

process.env.EIGHT_TIMETRAVEL_DIR = moved;
const other = await savedChat(moved);
out.movedCat = await run(`cat ${other.file}`);
out.movedGrep = await run(`grep -r code ${moved}`);
out.movedPython = await run(script(moved));
out.movedReadFile = await sentBy("read_file", { path: other.file });

fs.writeFileSync(path.join(base, "results.json"), JSON.stringify(out));
process.exit(0);
