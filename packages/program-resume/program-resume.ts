/**
 * Program Resume Protocol (OSC 7577) — the program side.
 *
 * A program tells the terminal how to bring it back after the terminal restarts. The
 * terminal holds one command per process, so the report must carry everything needed
 * to resume: the session id, the restrictions the program was started with, and the
 * directory it ran in. Without the restrictions the terminal would resume a session with
 * MORE access than the user chose.
 *
 * Spec: https://www.superlogical.com/rex/docs/build/program-resume
 *
 * This is 8gent's port of pi v1.7.0's reference implementation, so the wire format, the
 * limits and the safe refusals are identical. Anything that cannot be carried is refused
 * (undefined) rather than truncated, and the caller then sends the clear record, so the
 * terminal never keeps an older command in its place.
 */

import { createHash } from "node:crypto";
import { isAbsolute } from "node:path";

/** The environment variable the terminal sets to advertise OSC 7577 support. */
export const PROGRAM_RESUME_TOKEN_ENV = "OSC7577_TOKEN";

/** The command the terminal should run to bring the program back. */
export interface ProgramResumeCommand {
	/** The program and its arguments, in the order typed. */
	readonly argv: readonly string[];
	/** The directory the command runs in. Must be absolute when present. */
	readonly cwd?: string;
}

/** Who is reporting, and the secret that proves the report is genuine. */
export interface ProgramResumeSender {
	readonly token: string;
	readonly pid: number;
	readonly time: number;
}

/**
 * Take the token out of `env` and return it.
 *
 * A program that reports must not pass the token on: a child that kept it could replace
 * the parent's command, or - if it runs with fewer rights - register one that later runs
 * with the user's full rights. So the token is removed from this process's environment
 * at startup, and every child environment is built without it.
 */
export function takeProgramResumeToken(env: NodeJS.ProcessEnv = process.env): string | undefined {
	const token = env[PROGRAM_RESUME_TOKEN_ENV];
	delete env[PROGRAM_RESUME_TOKEN_ENV];
	return token || undefined;
}

/**
 * A copy of `env` without the token, for handing to a child process.
 *
 * The caller's environment is left alone: it is the program's own, and other code may
 * still need to read it.
 */
export function withoutProgramResumeToken(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
	if (!(PROGRAM_RESUME_TOKEN_ENV in env)) return env;
	const copy: NodeJS.ProcessEnv = { ...env };
	delete copy[PROGRAM_RESUME_TOKEN_ENV];
	return copy;
}

/** Limits every terminal accepts. Longer reports may be ignored, which would leave an older command in place. */
export const MAX_SEQUENCE_BYTES = 2048;
export const MAX_ARGV_ELEMENTS = 64;

/**
 * Encode a report of `command`.
 *
 * Returns undefined when the protocol cannot carry the command (control characters, a
 * relative program or cwd, or over the limits); the caller then sends
 * {@link formatProgramResumeClear} so the terminal does not resume an older command.
 */
export function formatProgramResume(
	command: ProgramResumeCommand,
	sender: ProgramResumeSender,
): string | undefined {
	if (!isReportableCommand(command)) return undefined;
	const pairs = [`argv=${command.argv.map(encodeText).join(",")}`];
	if (command.cwd !== undefined) pairs.push(`cwd=${encodeText(command.cwd)}`);
	const sequence = formatReport(pairs, sender);
	return Buffer.byteLength(sequence, "utf8") <= MAX_SEQUENCE_BYTES ? sequence : undefined;
}

/** Encode a report that removes the sender's command, for example when the user quits. */
export function formatProgramResumeClear(sender: ProgramResumeSender): string {
	return formatReport(["clear=1"], sender);
}

function formatReport(pairs: string[], sender: ProgramResumeSender): string {
	const body = [`pid=${sender.pid}`, `time=${sender.time}`, ...pairs].join(":");
	// Plain SHA-256 with the token last, not an HMAC: the spec chose it so shell scripts
	// can report with sha256sum, without ever putting the token on a command line.
	const mac = createHash("sha256").update(`${body}:${sender.token}`, "utf8").digest("hex");
	return `\x1b]7577;${body}:mac=${mac}\x1b\\`;
}

const CONTROL_CHARACTER = /[\u0000-\u001f\u007f-\u009f]/;

function isReportableText(text: string): boolean {
	// Lone surrogates have no UTF-8 encoding; Buffer would silently replace them and
	// change the argument.
	return text.isWellFormed() && !CONTROL_CHARACTER.test(text);
}

function isReportableCommand(command: ProgramResumeCommand): boolean {
	const [program] = command.argv;
	if (program === undefined || command.argv.length > MAX_ARGV_ELEMENTS) return false;
	const isBareName = program.length > 0 && !program.startsWith("-") && !/[\\/]/.test(program);
	if (!isBareName && !isAbsolute(program)) return false;
	if (command.cwd !== undefined && !(isAbsolute(command.cwd) && isReportableText(command.cwd))) return false;
	return command.argv.every(isReportableText);
}

function encodeText(text: string): string {
	return Buffer.from(text, "utf8").toString("base64");
}
