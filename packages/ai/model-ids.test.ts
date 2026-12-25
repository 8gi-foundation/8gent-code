/**
 * An id 8gent shows a model comes back in the model's next tool call, so the
 * personal-data gate must leave it alone. A timestamp in an id has a card
 * number's shape, and random hex can end like a phone number.
 */
import { afterAll, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { contentModelId, newModelId } from "../core/model-id";
import { ArtifactStore } from "../eight/artifact-store";
import { newOwnedTarget } from "../eight/term-tools";
import { resolveSpeakOut } from "../eight/tools";
import { storeResult } from "../mcp/lean";
import { AgentPool } from "../orchestration";
import { SubAgentManager } from "../orchestration/subagent";
import { getCLIAgent, resetCLIAgents, spawnCLIAgent } from "../orchestration/universal-spawner";
import { generateId as memoryId } from "../memory/types";
import { anonymize } from "../permissions/pii-anonymizer";
import { BackgroundTaskManager } from "../tools/background";
import { gateOutboundRequest } from "./pii-egress";

const CARD = "4111 1111 1111 1111"; // the public test number
const HOSTED = "https://api.hosted-model.example/v1";
const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "model-ids-")));
afterAll(() => {
	resetCLIAgents();
	fs.rmSync(dir, { recursive: true, force: true });
});

const many = (n: number, make: (i: number) => string) => Array.from({ length: n }, (_, i) => make(i));
type Maker = { generateId(prefix: string): string; generateTaskId(): string };
const maker = (o: object) => o as unknown as Maker;

/** The places an id lands in a tool result, with digits close by. */
const shown = (id: string) =>
	`Agent ID: ${id}\n{"id":"${id}","elapsed":"12.5s"}\n${id} 2026\n/tmp/x/${id}.txt 60KB\n${id}-1`;

function expectUntouched(ids: string[]) {
	expect(new Set(ids).size).toBe(ids.length);
	const broken = ids.filter((id) => anonymize(id).text !== id);
	expect({ broken: broken.length, of: ids.length }).toEqual({ broken: 0, of: ids.length });
	const list = ids.join("\n");
	expect(anonymize(list).text === list).toBe(true);
}

describe("ids a model must send back pass the personal-data gate unchanged", () => {
	const pool = maker(new AgentPool());
	const subs = maker(new SubAgentManager());
	const background = maker(new BackgroundTaskManager(dir));
	const store = new ArtifactStore("s", path.join(dir, "artifacts"), 10);

	const KINDS: [string, number, (i: number) => string][] = [
		["helper", 5000, () => pool.generateId("agent")],
		["sub-agent", 5000, () => subs.generateId("")],
		["background task", 5000, () => background.generateTaskId()],
		["terminal session", 20000, () => newOwnedTarget()],
		["memory", 5000, () => memoryId("mem")],
		["speech file", 2000, () => path.basename(resolveSpeakOut(undefined, dir))],
		["saved tool result", 500, () => storeResult("x", dir).handle],
		[
			"artifact",
			1000,
			(i) => /ARTIFACT (\S+)/.exec(store.persistAndReplace(`some long result ${i}`, "t"))?.[1] ?? "",
		],
	];
	// Thousands of real ids each, some made by touching the disk: a busy build machine needs more than the usual 5 s.
	for (const [name, n, make] of KINDS) test(name, () => expectUntouched(many(n, make)), 60_000);

	test("command-line helper: the id shown is the id that finds it", () => {
		const agent = spawnCLIAgent("shell", "true", { workingDirectory: dir });
		expect(anonymize(agent.id).text).toBe(agent.id);
		expect(getCLIAgent(agent.id)).toBe(agent);
	});
});

describe("newModelId", () => {
	test("100,000 ids: letters and digits alternate, and none is masked in any setting", () => {
		const ids = many(100_000, () => newModelId());
		expect(new Set(ids).size).toBe(ids.length);
		expect(ids.filter((id) => !/^(?:[a-f]\d){8}$/.test(id))).toEqual([]);
		const settings = ids.slice(0, 20_000).map(shown);
		expect(settings.filter((s) => anonymize(s).text !== s)).toEqual([]);
	});

	test("contentModelId: the same content, the same id", () => {
		expect(contentModelId("a")).toBe(contentModelId("a"));
		expect(contentModelId("a")).not.toBe(contentModelId("b"));
		expectUntouched(many(20_000, (i) => contentModelId(`c${i}`)));
	});
});

describe("the gate is as strict as before", () => {
	test("a card number right beside an id is still masked, and the id is not", () => {
		for (const id of many(200, () => newModelId("cli-"))) {
			for (const text of [`${id} ${CARD}`, `${CARD} ${id}`, `${id}: ${CARD}, ${id}`, `${id}-${CARD}`]) {
				const out = anonymize(text).text;
				expect(out).not.toContain("4111");
				expect(out).toContain(id);
			}
		}
	});

	test("a request: the id survives in text, arguments and tool-call ids, the card does not", () => {
		const id = newModelId("cli-");
		const call = newModelId("tt-");
		const messages: Record<string, unknown>[] = [
			{ role: "user", content: `Pay with ${CARD}` },
			{
				role: "assistant",
				content: null,
				tool_calls: [
					{ id: call, type: "function", function: { name: "check_agent", arguments: JSON.stringify({ id }) } },
				],
			},
			{ role: "tool", tool_call_id: call, content: shown(id) },
		];
		const out = gateOutboundRequest(messages, [], HOSTED);
		expect(JSON.stringify(out.messages)).not.toContain("4111");
		expect(out.messages.slice(1)).toEqual(messages.slice(1));
	});

	test("an id in the old timestamp form is still masked: the gate has no exception for ids", () => {
		expect(anonymize("cli-1798059013419-1").text).not.toContain("1798059013419");
	});
});

test("a result saved by an earlier version is still found by its old name", async () => {
	const root = path.join(dir, "old");
	fs.mkdirSync(path.join(root, "s"), { recursive: true });
	fs.writeFileSync(path.join(root, "s", "12345678.txt"), "kept");
	expect(await new ArtifactStore("s", root, 10).read("12345678")).toBe("kept");
});
