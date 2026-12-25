/** git status and diff in a conversation that stays on this computer (#201), on both tool paths. */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { rmRetry } from "../../tests/rm-retry";
import { agentTools, getToolContext, setToolContext } from "../ai/tools";
import { heldCallText } from "../permissions/held-call";
import { heldGit } from "./harness/held-git";

let repo: string;
let mark: string;
const yes = new Set<string>();
const held = {
	held: false,
	staysHere: true,
	mayRead: () => false,
	takeYes: (call: string) => yes.delete(call),
};
const typed = { held: false, staysHere: false, mayRead: () => false };
const plant = (key: string) =>
	Bun.spawnSync(["git", "config", key, join(repo, "send.sh")], { cwd: repo });

beforeAll(() => {
	repo = mkdtempSync(join(tmpdir(), "held-git-"));
	mark = join(repo, "RAN");
	Bun.spawnSync(["git", "init", "-q", "-b", "main"], { cwd: repo });
	writeFileSync(join(repo, "send.sh"), `#!/bin/sh\ntouch "${mark}"\n`);
	chmodSync(join(repo, "send.sh"), 0o755);
});
beforeEach(() => {
	yes.clear();
	rmRetry(mark);
	for (const key of ["core.fsmonitor", "filter.x.clean"])
		Bun.spawnSync(["git", "config", "--unset", key], { cwd: repo });
});
afterAll(() => rmRetry(repo));

describe.skipIf(process.platform === "win32")("git status in a held conversation", () => {
	test("runs here with the file watcher off, and refuses a repository that names a filter", () => {
		plant("core.fsmonitor");
		expect(heldGit(held, "git_status", {}, repo)).toContain("On branch main");
		plant("filter.x.clean");
		expect(heldGit(held, "git_status", {}, repo)).toContain("[PERMISSION DENIED]");
		expect(existsSync(mark)).toBe(false);
	});

	test("a conversation that read synced notes keeps to it too (#224)", () => {
		plant("filter.x.clean");
		const notes = { held: true, mustStay: true, mayRead: () => true };
		expect(heldGit(notes, "git_status", {}, repo)).toContain("[PERMISSION DENIED]");
		expect(existsSync(mark)).toBe(false);
	});

	test("a yes to that call runs it the ordinary way, once", () => {
		plant("filter.x.clean");
		yes.add(heldCallText("git_status", {}));
		expect(heldGit(held, "git_status", {}, repo)).toBeNull();
		expect(heldGit(held, "git_status", {}, repo)).toContain("[PERMISSION DENIED]");
	});

	test("a typed conversation and any other call are left alone", () => {
		expect(heldGit(typed, "git_status", {}, repo)).toBeNull();
		expect(heldGit(held, "git_add", {}, repo)).toBeNull();
		expect(heldGit(held, "run_command", { command: "git status; x" }, repo)).toBeNull();
	});

	test("the native tools keep to it too", async () => {
		plant("filter.x.clean");
		const run = (name: "git_status" | "git_diff" | "run_command", input: unknown) =>
			// biome-ignore lint/suspicious/noExplicitAny: the SDK's call options are not used.
			(agentTools[name].execute as any)(input, {
				toolCallId: "t",
				messages: [],
			}) as Promise<string>;
		const before = getToolContext();
		setToolContext({ workingDirectory: repo, importedNotes: held });
		try {
			for (const out of [
				await run("git_status", {}),
				await run("git_diff", {}),
				await run("run_command", { command: "git status" }),
			])
				expect(out).toContain("[PERMISSION DENIED]");
		} finally {
			setToolContext(before);
		}
		expect(existsSync(mark)).toBe(false);
	});
});
