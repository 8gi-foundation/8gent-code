/**
 * Program resume (OSC 7577). Tells the terminal how to bring this session back after the
 * terminal restarts.
 *
 * The terminal holds one command per process, so the report must carry the session id,
 * the restrictions this session was started with, and the directory it ran in. Without
 * the restrictions the terminal would resume a session with MORE access than the user
 * chose - so the reported command repeats the restriction flags as typed.
 *
 * NOTE THE ASYMMETRY WITH lib/program-status.ts, which is easy to get wrong:
 * OSC 7501 is cleared on SIGINT and SIGTERM, so a killed agent does not leave a tab
 * looking busy. OSC 7577 must NOT be cleared then. Ending the agent through the
 * terminal (SIGHUP, SIGTERM) is exactly when the terminal needs the resume command, so
 * this reporter installs no signal handler and clears only on an explicit quit.
 *
 * Feature detection follows the spec: support exists iff the terminal set
 * OSC7577_TOKEN. The token is taken out of the environment at startup by
 * lib/strip-program-resume-token.ts, so the reporter uses the captured token and never
 * looks at the environment again.
 *
 * Format: ESC ] 7577 ; pid=…:time=…:argv=…[:cwd=…] : mac=… ESC \
 */

import {
	type ProgramResumeCommand,
	formatProgramResume,
	formatProgramResumeClear,
} from "../../../../packages/program-resume/index.js";

export interface ProgramResumeReporterOptions {
	/** The token from the terminal, if it advertised OSC 7577 support. */
	token: string | undefined;
	/** The command that resumes the current session, or undefined when there is none. */
	command: () => ProgramResumeCommand | undefined;
	/** Where the sequence goes: the terminal, not a log. */
	write: (text: string) => void;
	/** The terminal's stdout. A pipe or a file gets no sequence. */
	stream?: { isTTY?: boolean };
	env?: Record<string, string | undefined>;
	now?: () => number;
	pid?: number;
}

export interface ProgramResumeReporter {
	/** Report the current command if it changed since the last report. */
	report(): void;
	/** Remove the command: the user quit, so there is nothing left to resume. */
	clear(): void;
}

/**
 * Whether to report at all.
 *
 * A terminal that does not know OSC 7577 ignores the sequence ("well-behaved terminals
 * ignore unknown OSCs"), so this is safe either way - but there is no point writing to
 * a pipe, and an operator can turn it off with EIGHT_NO_PROGRAM_RESUME=1.
 */
export function programResumeEnabled(
	stream: { isTTY?: boolean },
	env: Record<string, string | undefined>,
): boolean {
	if (!stream.isTTY) return false;
	const optOut = env.EIGHT_NO_PROGRAM_RESUME;
	if (optOut && optOut !== "0") return false;
	if (env.TERM === "dumb") return false;
	return true;
}

export function createProgramResumeReporter(
	options: ProgramResumeReporterOptions,
): ProgramResumeReporter {
	const token = options.token;
	const env = options.env ?? process.env;
	const enabled = Boolean(token) && programResumeEnabled(options.stream ?? process.stdout, env);
	let reported: string | undefined;

	const sender = () => ({
		token: token as string,
		pid: options.pid ?? process.pid,
		time: Math.floor((options.now ?? Date.now)() / 1000),
	});

	return {
		report() {
			if (!enabled) return;
			const command = options.command();
			// A command the protocol cannot carry is CLEARED, so the terminal does not
			// resume an older command in its place.
			const sequence = command ? formatProgramResume(command, sender()) : undefined;
			const next = sequence ?? formatProgramResumeClear(sender());
			if (next === reported) return;
			reported = next;
			options.write(next);
		},
		clear() {
			if (!enabled) return;
			if (reported === undefined) return;
			reported = undefined;
			options.write(formatProgramResumeClear(sender()));
		},
	};
}
