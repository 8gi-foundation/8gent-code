/**
 * What inside the 8gent data folder a model may not read in a shell: one list for the three
 * layers that enforce it (read-boundary.ts, run-command-sandbox.ts, landlock.ts). They used
 * to hold a copy each, and saved chats were missing from all three (#153).
 */

import * as path from "node:path";

/** Folders under a data root that hold what was said in chats. */
export const SAVED_CHAT_NAMES = [
	"sessions",
	"timetravel", // the full history of every chat, for rewind and fork
	"checkpoints",
	"turns", // one file per turn: the ask, the tool calls, the answer
	"tabs", // the messages of each open chat tab
	"exports", // chats saved as a page with /export
	"bug-reports", // the end of the chat a report was made from
	"inbox", // notes between a chat and the boardroom
	"jobs",
	"runs", // a goal's ledger and receipts: ~/.8gent/runs/<id>/
] as const;

/**
 * Files directly under a data root that keep words a person typed or a model answered (#159).
 * Never put a file in SAVED_CHAT_NAMES: on Linux each of those is made a folder and covered by
 * a tmpfs (run-command-sandbox.ts buildBwrapArgs), which would break the writer of the file.
 */
export const SAVED_CHAT_FILES = [
	"runs.jsonl", // runlog.ts appendRun: the first 120 characters of every ask, and the folder
	"daemon.log", // daemon/index.ts: each bus and goal event, model text included
	"bot-memory.json", // telegram-bot/memory.ts: the bot's conversations
	"auto-created-skills.jsonl", // self-autonomy/skill-creator.ts: the model's description and rationale
	"approvals-audit.jsonl", // daemon/channel-approvals.ts: each command a model asked to run
] as const;

/** Of those, the notes a person may hand to the file tools by naming the folder in their ask. */
export const PERSON_NAMED_NOTES: readonly string[] = ["inbox", "jobs"];

/** Settings that move one of those folders somewhere else. */
const SAVED_CHAT_DIR_KEYS = ["EIGHT_TIMETRAVEL_DIR", "EIGHT_INBOX_DIR", "EIGHT_JOBS_DIR"] as const;

/**
 * The first name under a data root that makes a path private, as a regex group. Only `[^/]*`
 * wildcards and plain names: SBPL, JavaScript and a case-folding pass all have to read it.
 */
export const OWN_PRIVATE_NAMES = `(memory[^/]*|brain[^/]*|clients|browser-[^/]*|audit[^/]*|backups|app-backups|cron[^/]*|runs[^/]*|${SAVED_CHAT_NAMES.join("|")})`;

/**
 * Every folder that holds saved chats: under each data root, and where a setting moved one.
 * A setting only adds a folder, so the usual place stays covered for older chats.
 */
export function savedChatDirs(
	dataRoots: readonly string[],
	env: Readonly<Record<string, string | undefined>> = process.env,
): string[] {
	const moved = SAVED_CHAT_DIR_KEYS.map((k) => env[k]?.trim()).filter((d) => !!d) as string[];
	return [
		...dataRoots.flatMap((r) => SAVED_CHAT_NAMES.map((n) => path.join(r, n))),
		// The stores resolve a relative value against the working folder, so this does too.
		...moved.map((d) => path.resolve(d)),
	];
}

/** Every saved-chat file (SAVED_CHAT_FILES) under each data root. */
export function savedChatFiles(dataRoots: readonly string[]): string[] {
	return dataRoots.flatMap((r) => SAVED_CHAT_FILES.map((f) => path.join(r, f)));
}
