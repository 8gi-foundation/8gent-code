/**
 * The resume command is what the terminal runs after it restarts, so it has to name a
 * session that exists and repeat the flags as typed - no more, no fewer.
 */

import { describe, expect, test } from "bun:test";
import { buildResumeCommand } from "./program-resume-command.js";

describe("buildResumeCommand", () => {
	test("names the program and the session", () => {
		expect(buildResumeCommand({ sessionId: "s1", argv: ["tui"] })).toEqual([
			"8gent",
			"tui",
			"--resume",
			"s1",
		]);
	});

	test("repeats the flags as typed", () => {
		expect(
			buildResumeCommand({ sessionId: "s1", argv: ["tui", "--provider=deepseek/deepseek-flash"] }),
		).toEqual(["8gent", "tui", "--resume", "s1", "--provider=deepseek/deepseek-flash"]);
	});

	test("replaces the session flags rather than repeating them", () => {
		expect(
			buildResumeCommand({
				sessionId: "s2",
				argv: ["tui", "--name", "old", "--resume", "old", "--durable"],
			}),
		).toEqual(["8gent", "tui", "--resume", "s2", "--durable"]);
	});

	test("no stored session, nothing to resume", () => {
		expect(buildResumeCommand({ sessionId: undefined, argv: ["tui"] })).toBeUndefined();
	});

	test("keeps the subcommand the user typed", () => {
		expect(buildResumeCommand({ sessionId: "s1", argv: ["chat"] })).toEqual([
			"8gent",
			"chat",
			"--resume",
			"s1",
		]);
	});

	test("defaults to the repl subcommand", () => {
		expect(buildResumeCommand({ sessionId: "s1", argv: [] })).toEqual([
			"8gent",
			"repl",
			"--resume",
			"s1",
		]);
	});

	test("reports the program name, not its path", () => {
		const argv = buildResumeCommand({ sessionId: "s1", argv: ["tui"] });
		expect(argv?.[0]).toBe("8gent");
	});
});
