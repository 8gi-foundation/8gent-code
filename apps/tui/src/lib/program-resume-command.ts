/**
 * Build the command that brings a session back.
 *
 * The command repeats the flags the session was started with, as typed, so a terminal
 * that restarts cannot bring the session back with MORE access than it had. The
 * session identity is replaced with the id of the session that is actually stored, so
 * the command names something the resume path can find.
 *
 * Nothing here talks to the session store: the caller passes the id it knows is
 * stored, and this only shapes the command.
 */

export interface ResumeCommandOptions {
	/** The id of the stored session, or undefined when there is nothing to resume. */
	sessionId: string | undefined;
	/** The flags as typed, without the program name (process.argv.slice(2)). */
	argv: readonly string[];
	/** The program name to report. 8gent reports the literal name, not its path. */
	program?: string;
	/** The directory the command runs in. Must be absolute when present. */
	cwd?: string;
}

/** Flags that name a session, and so are replaced rather than repeated. */
const SESSION_FLAGS = new Set(["--name", "--resume"]);

export function buildResumeCommand(options: ResumeCommandOptions): string[] | undefined {
	const { sessionId } = options;
	// No stored session, nothing to resume. The terminal must not be told to resume
	// something that was never written.
	if (!sessionId) return undefined;

	const program = options.program ?? "8gent";
	const kept: string[] = [];
	let subcommand: string | undefined;

	const argv = options.argv;
	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i];
		if (arg === "--") break;

		// The subcommand is the first bare word; the rest are the user's flags.
		if (!arg.startsWith("-") && subcommand === undefined && kept.length === 0) {
			subcommand = arg;
			continue;
		}

		const eq = arg.indexOf("=");
		const name = eq === -1 ? arg : arg.slice(0, eq);
		if (SESSION_FLAGS.has(name)) {
			// Skip the value too, for the "--flag value" form.
			if (eq === -1 && argv[i + 1] !== undefined && !argv[i + 1].startsWith("-")) i++;
			continue;
		}
		kept.push(arg);
	}

	return [program, subcommand ?? "repl", "--resume", sessionId, ...kept];
}
