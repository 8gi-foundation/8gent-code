/**
 * Only a person turns Infinite on, and only for the chat they are in (#220). A loop here never
 * reaches a model: its 8gent says it is not ready, so it starts and ends at once.
 */

import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { rmRetry } from "../../tests/rm-retry";
import { AgentPool } from "../daemon/agent-pool";
import { runAtAgentDepth } from "../orchestration/index";
import { getPermissionManager, isInfiniteMode, runWithChannelApprover } from "../permissions";
import { askPerson } from "../permissions/mcp-gate";
import {
	type PermissionModeHolder,
	createPermissionHolder,
	effectivePermissionMode,
	runWithPermissionHolder,
} from "../permissions/permission-mode";
import {
	_resetTuiApprovalChannel,
	registerTuiApprovalHandler,
} from "../permissions/tui-approval-channel";
import { Agent } from "./agent";
import { ToolExecutor } from "./tools";

const CALL = { task: "tidy the invented notes" };
let work = "";
let cards: string[] = [];
let loops: Agent[] = [];
/** Holds each loop at its start until the test lets it go. */
let letGo: () => void = () => {};
const spies: { mockRestore(): void }[] = [];
const unattended = process.env.EIGHT_UNATTENDED;

const card = (answer: "approve" | "deny") =>
	registerTuiApprovalHandler(async (r) => {
		cards.push(String(r.command));
		return answer;
	});
const chat = (options: ConstructorParameters<typeof ToolExecutor>[3] = {}, name = "primary") =>
	new ToolExecutor(work, name, undefined, options);
const start = (x: ToolExecutor) => x.execute("enable_infinite_mode", CALL);
const modeOf = (a: Agent) => {
	const { permission } = (a as unknown as { config: { permission?: PermissionModeHolder } }).config;
	return permission && effectivePermissionMode(permission);
};
const until = async (ok: () => boolean) => {
	for (let i = 0; i < 400 && !ok(); i++) await Bun.sleep(10);
	expect(ok()).toBe(true);
};
/** Would another chat, with no mode of its own, get a yes without being asked? */
const otherChatRuns = async () =>
	(await askPerson({ action: "x", details: "x" }, "nobody", "declined", "unfit")) === null;

beforeEach(() => {
	work = mkdtempSync(join(tmpdir(), "inf220-"));
	cards = [];
	loops = [];
	const held = new Promise<void>((r) => {
		letGo = r;
	});
	spies.push(
		spyOn(Agent.prototype, "isReady").mockImplementation(async function (this: Agent) {
			loops.push(this);
			await held;
			return false;
		}),
	);
	Reflect.deleteProperty(process.env, "EIGHT_UNATTENDED");
});
afterEach(async () => {
	letGo();
	await Bun.sleep(5);
	for (const s of spies.splice(0)) s.mockRestore();
	_resetTuiApprovalChannel();
	getPermissionManager().disableInfiniteMode();
	if (unattended !== undefined) process.env.EIGHT_UNATTENDED = unattended;
	rmRetry(work);
});

/** Refused: no loop, no change of mode for anyone, and the reply says so. */
async function refused(answer: string) {
	expect(answer).toContain("did not start");
	await Bun.sleep(30);
	expect(loops).toEqual([]);
	expect(isInfiniteMode()).toBe(false);
	expect(await otherChatRuns()).toBe(false);
}

describe("8gent asks for Infinite", () => {
	test("from a daemon chat, nobody to ask: no", async () => {
		const pool = new AgentPool({ runtime: "ollama", model: "none", workingDirectory: work });
		await pool.createSession("s1", "api");
		const { executor } = pool.getAgent("s1") as unknown as { executor: ToolExecutor };
		await refused(await start(executor));
		pool.shutdown();
	});

	test("from an unattended job, a yes on a card or not", async () => {
		card("approve");
		process.env.EIGHT_UNATTENDED = "1";
		await refused(await start(chat()));
		Reflect.deleteProperty(process.env, "EIGHT_UNATTENDED");
		_resetTuiApprovalChannel();
		expect(await start(chat({ unattended: true }))).toContain("BLOCKED");
		expect(loops).toEqual([]);
	});

	test("from a held chat: no, and no question", async () => {
		const mayRead = () => true;
		for (const importedNotes of [
			{ held: true, mayRead },
			{ held: false, staysHere: true, mayRead },
		]) {
			card("approve");
			const answer = await start(chat({ importedNotes }));
			_resetTuiApprovalChannel();
			await refused(answer);
		}
		expect(cards).toEqual([]);
	});

	test("from a helper: no, even when the person's own chat is in Infinite", async () => {
		card("approve");
		const inInfinite = chat({ attended: true, permission: createPermissionHolder("infinite") });
		const answers = [
			await runAtAgentDepth(1, () => start(inInfinite)),
			await start(chat({}, "helper")),
		];
		_resetTuiApprovalChannel();
		for (const a of answers) await refused(a);
		expect(cards).toEqual([]);
	});

	test("the person says no: no", async () => {
		card("deny");
		const answer = await start(chat());
		expect(cards).toEqual([`enable_infinite_mode ${CALL.task}`]);
		_resetTuiApprovalChannel();
		await refused(answer);
	});
});

describe("a person turns it on", () => {
	test("one yes covers that chat's loop; a second chat still asks; it ends with the chat", async () => {
		card("approve");
		const first = chat();
		expect(await start(first)).toContain("ENABLED");
		expect(cards).toEqual([`enable_infinite_mode ${CALL.task}`]);
		await until(() => loops.length === 1);
		expect(modeOf(loops[0])).toBe("infinite");

		_resetTuiApprovalChannel();
		expect(isInfiniteMode()).toBe(false);
		expect(await otherChatRuns()).toBe(false);
		// Another chat's loop is another question.
		card("deny");
		expect(await start(chat())).toContain("did not start");

		first.stopInfiniteLoops();
		expect(modeOf(loops[0])).toBe("ask");
	});

	test("a yes from the operator's chat card counts, for this one call only", async () => {
		const asked: unknown[] = [];
		const answer = await runWithChannelApprover(
			async (r) => {
				asked.push(r.exact);
				return "approved";
			},
			() => start(chat()),
		);
		expect(answer).toContain("ENABLED");
		expect(asked).toEqual([true]);
		expect(await otherChatRuns()).toBe(false);
	});

	test("their own chat is already in Infinite: no second question", async () => {
		card("deny");
		const permission = createPermissionHolder("infinite");
		expect(await start(chat({ attended: true, permission }))).toContain("ENABLED");
		expect(cards).toEqual([]);
		// Their mode is theirs: starting a loop does not change it, nor does its end.
		letGo();
		await Bun.sleep(30);
		expect(effectivePermissionMode(permission)).toBe("infinite");
		expect(runWithPermissionHolder(permission, isInfiniteMode)).toBe(true);
	});

	test("when the loop ends, so does its Infinite", async () => {
		card("approve");
		await start(chat());
		await until(() => loops.length === 1);
		letGo();
		await until(() => modeOf(loops[0]) === "ask");
	});
});

test("a daemon session that ends takes its loop with it", async () => {
	const pool = new AgentPool({ runtime: "ollama", model: "none", workingDirectory: work });
	await pool.createSession("s1", "api");
	const { executor } = pool.getAgent("s1") as unknown as { executor: ToolExecutor };
	card("approve");
	await start(executor);
	await until(() => loops.length === 1);
	pool.destroySession("s1");
	expect(modeOf(loops[0])).toBe("ask");
	pool.shutdown();
});

test("a project's own .env cannot turn unattended yes on", () => {
	const code = `
		const p = await import(${JSON.stringify(join(import.meta.dir, "../permissions/index.ts"))});
		console.log("yes to all:", p.headlessApproveOptIn(), p.autoApproveOptIn());`;
	const run = (env: Record<string, string>) =>
		spawnSync(process.execPath, ["-e", code], {
			cwd: work,
			encoding: "utf8",
			env: { NODE_ENV: "test", PATH: process.env.PATH ?? "", HOME: work, ...env },
		}).stdout;
	const names = ["EIGHT_HEADLESS_APPROVE", "EIGHT_AUTO_APPROVE"];
	expect(run(Object.fromEntries(names.map((n) => [n, "1"])))).toContain("all: true true");
	writeFileSync(join(work, ".env"), names.map((n) => `${n}=1\n`).join(""));
	expect(run({})).toContain("all: false false");
});
