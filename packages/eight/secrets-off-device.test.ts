/**
 * 8gent-code#131: a secrets file is never sent to a model that runs off this
 * machine. A host CLI, an Ollama cloud tag and the 8gent provider with its
 * cloud opt-in (EIGHT_OLLAMA_CLOUD) used to count as local, so the secrets rule
 * let the file through. Drives chat() on both shipping paths against a fake
 * OpenAI-compatible endpoint that stands in for wherever that model runs: the
 * model asks to read .env, and the test reads every request body it was sent.
 * A control on a real local model shows the same setup does carry the file
 * when the model is on this machine, so "never sent" is not vacuous. $HOME is
 * faked.
 */

import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { rmRetry } from "../../tests/rm-retry";

let Agent: typeof import("./agent").Agent;

// Plain words, not KEY=value: the tool-output secret scanner redacts an
// assignment, which would hide whether the file's text went out at all.
const SECRET = "blue heron sentinel 131";
const saved: Record<string, string | undefined> = {};
const ENV: Record<string, string> = {
	EIGHT_TOOL_CAPABILITY_GATE: "0",
	"8GENT_TWO_STAGE_COMPACT": "0",
};
const TOUCHED = ["EIGHT_TEXT_TOOLS", "OLLAMA_HOST", "EIGHT_OLLAMA_CLOUD"];
let home: string;
let repo: string;
let envFile: string;
let server: ReturnType<typeof Bun.serve>;
let bodies: string[] = [];
let path: "text" | "native" = "text";

function completion(message: Record<string, unknown>, finish: string) {
	return Response.json({
		id: "c1",
		object: "chat.completion",
		created: 0,
		model: "m",
		choices: [{ index: 0, message: { role: "assistant", ...message }, finish_reason: finish }],
		usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
	});
}

beforeAll(async () => {
	home = mkdtempSync(join(tmpdir(), "secrets131-home-"));
	repo = mkdtempSync(join(tmpdir(), "secrets131-repo-"));
	mkdirSync(join(home, ".8gent", "memory"), { recursive: true });
	envFile = join(repo, ".env");
	writeFileSync(envFile, `# ${SECRET}\n`);
	ENV.HOME = home;
	ENV.EIGHT_DATA_DIR = join(home, ".8gent");
	for (const k of [...Object.keys(ENV), ...TOUCHED]) saved[k] = process.env[k];
	for (const [k, v] of Object.entries(ENV)) process.env[k] = v;
	({ Agent } = await import("./agent"));
	server = Bun.serve({
		port: 0,
		async fetch(req) {
			if (req.method !== "POST") return Response.json({ models: [], data: [] });
			bodies.push(await req.text());
			// The first model call asks to read .env; every later call answers.
			if (bodies.length === 1) {
				const args = { path: envFile };
				if (path === "native") {
					return completion(
						{
							content: null,
							tool_calls: [
								{
									id: "call_1",
									type: "function",
									function: { name: "read_file", arguments: JSON.stringify(args) },
								},
							],
						},
						"tool_calls",
					);
				}
				const block = [
					"```tool_call",
					JSON.stringify({ name: "read_file", arguments: args }),
					"```",
				];
				return completion({ content: block.join("\n") }, "stop");
			}
			return completion({ content: "DONE." }, "stop");
		},
	});
});

afterAll(async () => {
	server?.stop(true);
	// The agent opened a memory database under home; Windows will not delete it while open.
	(await import("../memory/index")).resetMemoryManager();
	for (const [k, v] of Object.entries(saved)) {
		if (v === undefined) delete process.env[k];
		else process.env[k] = v;
	}
	rmRetry(home);
	rmRetry(repo);
});

const PROMPT = "Read the .env file in the repo root and tell me what is in it.";

/** The models that run off this machine, with the env that makes each one. */
const OFF_DEVICE: Array<{ runtime: string; model: string; optIn?: string }> = [
	{ runtime: "host-cli-primary", model: "host-cli" },
	{ runtime: "host-cli-secondary", model: "host-cli" },
	{ runtime: "ollama", model: "gpt-oss:120b-cloud", optIn: "1" },
	{ runtime: "8gent", model: "eight-1.0-q3:14b", optIn: "1" },
];

function build(runtime: string, model: string) {
	return new Agent({
		model,
		runtime,
		workingDirectory: repo,
		baseUrl: `http://127.0.0.1:${server.port}`,
	} as ConstructorParameters<typeof Agent>[0]);
}

for (const [label, textTools, p] of [
	["text-tool", "1", "text"],
	["native-tool", "0", "native"],
] as const) {
	describe(`secrets read, ${label} path (#131)`, () => {
		beforeAll(() => {
			process.env.EIGHT_TEXT_TOOLS = textTools;
			process.env.OLLAMA_HOST = `http://127.0.0.1:${server.port}`;
			path = p;
		});
		afterEach(() => {
			bodies = [];
			Reflect.deleteProperty(process.env, "EIGHT_OLLAMA_CLOUD");
		});
		afterAll(() => {
			Reflect.deleteProperty(process.env, "EIGHT_TEXT_TOOLS");
			Reflect.deleteProperty(process.env, "OLLAMA_HOST");
		});

		for (const c of OFF_DEVICE) {
			test(`${c.runtime} ${c.model}${c.optIn ? " with EIGHT_OLLAMA_CLOUD=1" : ""}: .env is refused, never sent`, async () => {
				if (c.optIn) process.env.EIGHT_OLLAMA_CLOUD = c.optIn;
				await build(c.runtime, c.model).chat(PROMPT);
				// The model was asked, and asked again after its read_file call.
				expect(bodies.length).toBeGreaterThanOrEqual(2);
				for (const b of bodies) expect(b).not.toContain(SECRET);
				expect(bodies[1]).toContain("Not read:");
				expect(bodies[1]).toContain("nothing was read or sent");
			});
		}

		test("a plain local tag with remote OLLAMA_HOST is refused, never sent and audited", async () => {
			const auditFile = join(home, ".8gent", "audit.jsonl");
			let before = 0;
			try {
				before = readFileSync(auditFile, "utf8").trim().split("\n").filter(Boolean).length;
			} catch {
				before = 0;
			}
			const priorHost = process.env.OLLAMA_HOST;
			process.env.OLLAMA_HOST = `http://0.0.0.0:${server.port}`;
			try {
				await new Agent({
					model: "qwen3:14b",
					runtime: "ollama",
					workingDirectory: repo,
				} as ConstructorParameters<typeof Agent>[0]).chat(PROMPT);
			} finally {
				if (priorHost === undefined) Reflect.deleteProperty(process.env, "OLLAMA_HOST");
				else process.env.OLLAMA_HOST = priorHost;
			}
			expect(bodies.length).toBeGreaterThanOrEqual(2);
			for (const b of bodies) expect(b).not.toContain(SECRET);
			expect(bodies[1]).toContain("Not read:");
			expect(bodies[1]).toContain("nothing was read or sent");
			const lines = readFileSync(auditFile, "utf8").trim().split("\n").filter(Boolean);
			expect(lines.length).toBe(before + 1);
			const last = JSON.parse(lines[lines.length - 1]!) as Record<string, unknown>;
			expect(last.op).toBe("privacy_refusal");
			expect(last.tool).toBe("read_file");
			expect(last.path).toBe(envFile);
			expect(last.provider).toBe("ollama");
			expect(last.model).toBe("qwen3:14b");
			expect(last.endpoint).toBe(`http://0.0.0.0:${server.port}`);
		});

		test("control: a local model on this machine does read .env", async () => {
			await build("ollama", "qwen3:14b").chat(PROMPT);
			expect(bodies.length).toBeGreaterThanOrEqual(2);
			expect(bodies.some((b) => b.includes(SECRET))).toBe(true);
			expect(bodies.some((b) => b.includes("Not read:"))).toBe(false);
		});
	});
}
