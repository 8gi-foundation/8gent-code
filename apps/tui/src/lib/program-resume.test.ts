/**
 * The program-resume reporter decides what the terminal will run after it restarts, so
 * its behaviour is pinned here: report once per change, clear on quit, and never clear
 * because a signal arrived.
 */

import { describe, expect, test } from "bun:test";
import { createProgramResumeReporter, programResumeEnabled } from "./program-resume.js";

const TOKEN = "dummy-token-replace-me";
const COMMAND = { argv: ["8gent", "--resume", "s1", "--tools", "read,grep"], cwd: "/home/you" };

function harness(overrides: Record<string, unknown> = {}) {
	const writes: string[] = [];
	let command: unknown = COMMAND;
	const reporter = createProgramResumeReporter({
		token: TOKEN,
		command: () => command as typeof COMMAND,
		write: (text: string) => writes.push(text),
		stream: { isTTY: true },
		env: { TERM: "xterm-256color" },
		now: () => 1795543200000,
		pid: 4242,
		...overrides,
	} as never);
	return {
		reporter,
		writes,
		setCommand: (next: unknown) => {
			command = next;
		},
	};
}

describe("programResumeEnabled", () => {
	test("a real terminal gets reports", () => {
		expect(programResumeEnabled({ isTTY: true }, { TERM: "xterm-256color" })).toBe(true);
	});

	test("a pipe or a file does not", () => {
		expect(programResumeEnabled({ isTTY: false }, { TERM: "xterm-256color" })).toBe(false);
	});

	test("an operator can turn it off", () => {
		expect(
			programResumeEnabled(
				{ isTTY: true },
				{ TERM: "xterm-256color", EIGHT_NO_PROGRAM_RESUME: "1" },
			),
		).toBe(false);
		expect(
			programResumeEnabled(
				{ isTTY: true },
				{ TERM: "xterm-256color", EIGHT_NO_PROGRAM_RESUME: "0" },
			),
		).toBe(true);
	});

	test("a dumb terminal does not", () => {
		expect(programResumeEnabled({ isTTY: true }, { TERM: "dumb" })).toBe(false);
	});
});

describe("the reporter", () => {
	test("reports the session's command", () => {
		const { reporter, writes } = harness();
		reporter.report();
		expect(writes).toHaveLength(1);
		expect(writes[0]).toStartWith("\x1b]7577;");
		expect(writes[0]).toContain("pid=4242:");
		expect(writes[0]).toContain(":mac=");
	});

	test("the reported command repeats the restriction flags as typed", () => {
		const { reporter, writes } = harness();
		reporter.report();
		const argv = writes[0]
			.split(":")
			.find((field) => field.startsWith("argv="))
			?.slice("argv=".length)
			.split(",")
			.map((piece) => Buffer.from(piece, "base64").toString("utf8"));
		expect(argv).toEqual(["8gent", "--resume", "s1", "--tools", "read,grep"]);
	});

	test("does not repeat an unchanged command", () => {
		const { reporter, writes } = harness();
		reporter.report();
		reporter.report();
		expect(writes).toHaveLength(1);
	});

	test("reports a changed command", () => {
		const { reporter, writes, setCommand } = harness();
		reporter.report();
		setCommand({ argv: ["8gent", "--resume", "s2"], cwd: "/home/you" });
		reporter.report();
		expect(writes).toHaveLength(2);
		expect(writes[1]).not.toBe(writes[0]);
	});

	test("clears on quit", () => {
		const { reporter, writes } = harness();
		reporter.report();
		reporter.clear();
		expect(writes).toHaveLength(2);
		expect(writes[1]).toContain("clear=1");
	});

	test("clearing nothing writes nothing", () => {
		const { reporter, writes } = harness();
		reporter.clear();
		expect(writes).toHaveLength(0);
	});

	test("a command the protocol cannot carry is cleared, not truncated", () => {
		const { reporter, writes } = harness({ command: () => ({ argv: ["./8gent"] }) });
		reporter.report();
		expect(writes).toHaveLength(1);
		expect(writes[0]).toContain("clear=1");
		expect(writes[0]).not.toContain("argv=");
	});

	test("writes nothing without a token", () => {
		const { reporter, writes } = harness({ token: undefined });
		reporter.report();
		reporter.clear();
		expect(writes).toHaveLength(0);
	});

	test("writes nothing to a pipe", () => {
		const { reporter, writes } = harness({ stream: { isTTY: false } });
		reporter.report();
		expect(writes).toHaveLength(0);
	});
});
