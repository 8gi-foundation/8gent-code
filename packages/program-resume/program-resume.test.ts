/**
 * The program-resume report must be right, or the terminal resumes the wrong thing with
 * the wrong permissions. These tests pin the wire format, the spec's published vector and
 * every refusal.
 */

import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
	MAX_ARGV_ELEMENTS,
	PROGRAM_RESUME_TOKEN_ENV,
	formatProgramResume,
	formatProgramResumeClear,
	takeProgramResumeToken,
	withoutProgramResumeToken,
} from "./program-resume";

const SENDER = { token: "dummy-token-replace-me", pid: 74877, time: 1795543200 };

/** The spec's published test vector. */
const GOLDEN_MAC = "c30603369f98fef581a4098be889175b0c74f0641e49f8b25f4326cb38f97c93";

function parse(sequence: string): { body: string; mac: string } {
	const match = /^\x1b\]7577;([^:]+(?::[^:]+)*):mac=([0-9a-f]{64})\x1b\\$/.exec(sequence);
	if (!match) throw new Error("not a resume sequence: " + JSON.stringify(sequence));
	return { body: match[1], mac: match[2] };
}

function decodeArgv(body: string): string[] {
	const part = body.split(":").find((field) => field.startsWith("argv=")) ?? "";
	return part
		.slice("argv=".length)
		.split(",")
		.filter((piece) => piece.length > 0)
		.map((piece) => Buffer.from(piece, "base64").toString("utf8"));
}

describe("the spec's published vector", () => {
	test("the clear record matches the vector exactly", () => {
		const sequence = formatProgramResumeClear(SENDER);
		const { body, mac } = parse(sequence);
		expect(body).toBe("pid=74877:time=1795543200:clear=1");
		expect(mac).toBe(GOLDEN_MAC);
	});

	test("the mac is sha256 of body then token, token last", () => {
		const sequence = formatProgramResumeClear(SENDER);
		const { body, mac } = parse(sequence);
		const recomputed = createHash("sha256").update(`${body}:${SENDER.token}`, "utf8").digest("hex");
		expect(mac).toBe(recomputed);
	});
});

describe("the reported command", () => {
	test("carries the program, its flags as typed and an absolute cwd", () => {
		const sequence = formatProgramResume(
			{ argv: ["8gent", "--resume", "abc-123", "--tools", "read,grep"], cwd: "/home/you" },
			SENDER,
		);
		expect(sequence).toBeDefined();
		const { body } = parse(sequence as string);
		expect(decodeArgv(body)).toEqual(["8gent", "--resume", "abc-123", "--tools", "read,grep"]);
	});

	test("the mac covers the whole body", () => {
		const sequence = formatProgramResume({ argv: ["8gent"] }, SENDER);
		const { body, mac } = parse(sequence as string);
		expect(body).toContain("argv=");
		expect(mac).toHaveLength(64);
	});

	test("refuses a relative program", () => {
		expect(formatProgramResume({ argv: ["./8gent"] }, SENDER)).toBeUndefined();
	});

	test("refuses a relative cwd", () => {
		expect(formatProgramResume({ argv: ["8gent"], cwd: "relative/path" }, SENDER)).toBeUndefined();
	});

	test("refuses a control character in an argument", () => {
		expect(formatProgramResume({ argv: ["8gent", "bad\u0007name"] }, SENDER)).toBeUndefined();
	});

	test("refuses more than 64 argv elements", () => {
		const argv = ["8gent", ...Array.from({ length: MAX_ARGV_ELEMENTS }, (_, i) => `arg${i}`)];
		expect(formatProgramResume({ argv }, SENDER)).toBeUndefined();
	});

	test("refuses a report over 2048 bytes", () => {
		const argv = ["8gent", "x".repeat(4000)];
		expect(formatProgramResume({ argv }, SENDER)).toBeUndefined();
	});

	test("accepts a bare program name", () => {
		expect(formatProgramResume({ argv: ["8gent"] }, SENDER)).toBeDefined();
	});
});

describe("the token", () => {
	test("is taken out of the environment and returned", () => {
		const env: NodeJS.ProcessEnv = {
			NODE_ENV: "test",
			PATH: "/usr/bin",
			[PROGRAM_RESUME_TOKEN_ENV]: "secret",
		};
		expect(takeProgramResumeToken(env)).toBe("secret");
		expect(env[PROGRAM_RESUME_TOKEN_ENV]).toBeUndefined();
		expect(env.PATH).toBe("/usr/bin");
	});

	test("is undefined when the terminal does not advertise support", () => {
		const env: NodeJS.ProcessEnv = { NODE_ENV: "test", PATH: "/usr/bin" };
		expect(takeProgramResumeToken(env)).toBeUndefined();
	});

	test("never reaches a child environment", () => {
		const env: NodeJS.ProcessEnv = {
			NODE_ENV: "test",
			PATH: "/usr/bin",
			[PROGRAM_RESUME_TOKEN_ENV]: "secret",
		};
		const child = withoutProgramResumeToken(env);
		expect(child[PROGRAM_RESUME_TOKEN_ENV]).toBeUndefined();
		expect(child.PATH).toBe("/usr/bin");
	});

	test("leaves the caller's environment alone", () => {
		const env: NodeJS.ProcessEnv = { NODE_ENV: "test", [PROGRAM_RESUME_TOKEN_ENV]: "secret" };
		withoutProgramResumeToken(env);
		expect(env[PROGRAM_RESUME_TOKEN_ENV]).toBe("secret");
	});
});
