/**
 * Every name 8gent uses directly under a data root (~/.8gent, EIGHT_HOME/.8gent, EIGHT_DATA_DIR),
 * in one list (#210, #165). The run_command sandbox takes its protected set from here, and
 * data-root-files.test.ts reads the source for names that are not listed: a new file has to be put
 * on one side or the other, with a reason, before the tests pass.
 *
 * TRUSTED: 8gent acts on it. It decides a permission, runs a program, schedules work, says where
 * words or keys go, or is a record 8gent relies on. A sandboxed command cannot change it or make it.
 * PLAIN: 8gent shows it, remembers it or feeds it to a model as text. A command may write it.
 *
 * What was said in chats is listed in private-data.ts, and is protected from there.
 */

export type TrustedWhy = "permission" | "program" | "schedule" | "destination" | "record";

export interface TrustedName {
	kind: "file" | "dir";
	why: TrustedWhy;
	/** What 8gent does with it, in one line. The table in docs/security/run-command-sandbox.md has it too. */
	use: string;
	/** The command a person changes it with, when there is one. */
	setting?: string;
}

const file = (why: TrustedWhy, use: string, setting?: string): TrustedName => ({
	kind: "file",
	why,
	use,
	setting,
});
const dir = (why: TrustedWhy, use: string, setting?: string): TrustedName => ({
	kind: "dir",
	why,
	use,
	setting,
});

export const TRUSTED_DATA_NAMES: Readonly<Record<string, TrustedName>> = {
	// What 8gent may do without asking.
	"permissions.json": file("permission", "command patterns that run without a card"),
	"user-policy.json": file("permission", 'every saved "always" and "never" answer'),
	"modes.yaml": file("permission", "your own modes: the tools each one may use"),
	"policies.yaml": file("permission", "your own policy rules"),
	"policy-checksum": dir("permission", "shows a changed policy file (a file or a folder)"),
	"settings.json": file("permission", "settings, with who post_message may write to", "/settings"),
	"vet-rules.json": file("permission", "your own rules for commands to refuse"),
	"yolo.json": file("permission", "the one yes to run tools without cards"),
	"skills-trust.json": file("permission", "project skills that may replace yours"),
	"allow-loopback.json": file("permission", "local ports the browser may open"),
	"promotion-policy.json": file("permission", "if a trained model may go live without a person"),
	"safe-apps.json": file("permission", "apps that are never quit for you"),
	"cua-configured": file("permission", "turns the desktop control tools on"),
	"telegram.json": file("permission", "the Telegram bot's key and who may talk to it", "/telegram"),
	// holdout.json in it is the bar to pass. The whole folder, as for keys/ below.
	kernel: dir("permission", "the check a trained model must pass, and its training data"),
	"user.json": file(
		"permission",
		"your name, which is masked before words leave, and your preferences",
		"/preferences",
	),
	denials: dir("permission", "commands refused in a session, so a resume does not run them"),
	roam: dir("permission", "phones that may watch a session"),
	daemons: dir("destination", "where daemons with another data folder listen"),
	"held-files": dir("permission", "files that hold words from a private chat"),

	// What 8gent runs.
	"hooks.yaml": file("program", "commands run on tool events"),
	"hooks.json": file("program", "commands run on tool events"),
	hooks: dir("program", "the scripts hooks.json runs"),
	"gate-cwd": dir("program", "the empty folder those scripts run in"),
	"mcp.json": file("program", "tool servers to start"),
	"table-harness.json": file("program", "which program an approved Table proposal starts"),
	"update-resume.json": file("program", "how to start again after /update"),
	"run.pid": file("program", "the process the Telegram stop command ends"),
	"keybindings.json": file("program", "what a key does"),
	extensions: dir("program", "code loaded at start"),
	packages: dir("program", "installed packages"),
	prompts: dir("program", "your slash commands"),
	themes: dir("program", "colours, loaded at start", "/theme"),
	bin: dir("program", "helper programs 8gent installed"),
	runtime: dir("program", "the Node 8gent installed"),
	venvs: dir("program", "the Python 8gent installed for video"),
	state: dir("program", "which local model server is ours, and its key"),
	"8gent-code": dir("program", "the checkout a helper 8gent starts from when none is named"),
	repo: dir("program", "a checkout Lil Eight starts the daemon from"),
	// The tmux server runs outside the sandbox and runs what it is asked (8SO F1 on #164).
	term: dir("program", "terminal sessions: the tmux socket and start files"),

	// What 8gent does later on its own.
	"cron.json": file("schedule", "scheduled jobs, shell commands included", "/cron"),
	"routines.json": file("schedule", "scheduled prompts and scouts"),
	"work-queue.jsonl": file("schedule", "prompts waiting to run, read again at start"),
	"sessions-journal.json": file("schedule", "sessions and turns to carry on after a crash"),
	"daemon-state.json": file("schedule", "what the daemon had open when it stopped"),
	"wake-held.json": file("schedule", "events waiting to wake a session"),
	"vessel-work-state.json": file("schedule", "which board cards a vessel has answered"),

	// Where words and keys go, and who is let in.
	"config.json": file("destination", "models, wake rules, install answers", "/model"),
	"providers.json": file("destination", "model addresses and their keys"),
	"failover.json": file("destination", "which model takes over"),
	"router.json": file("destination", "which model gets which kind of task", "/router"),
	"roles.json": file("destination", "which model each helper uses"),
	"roles.json.tmp": file("destination", "roles.json while it is saved (a fixed name)"),
	"table-officers.json": file("destination", "which model answers for each officer"),
	"channels.yaml": file("destination", "chat channels and their addresses"),
	"auth-profiles.json": file("destination", "keys per provider"),
	"auth-proxy.json": file("destination", "the model proxy address"),
	"auth-token.enc": file("destination", "your 8gent sign-in", "/auth"),
	"github-token.enc": file("destination", "your GitHub sign-in", "/github"),
	"vault.enc": file("destination", "saved keys", "/apikeys"),
	".env": file("destination", "keys and settings read at start"),
	"keys.env": file("destination", "saved keys", "/apikeys"),
	"browser-control.token": file("destination", "lets a program drive your browser"),
	"browser-control.port": file("destination", "where that token is sent"),
	"server.token": file("destination", "lets a program use the local store"),
	"daemon.token": file("destination", "lets a program use the daemon"),
	"daemon.json": file("destination", "where the daemon listens"),
	"relay-pairing-secret": file("destination", "signs orders to Helm"),
	"operator-bot-token.sha256": file("destination", "stops the bot starting on the wrong token"),
	"flow-bridge.json": file("destination", "pairing with the Flow app"),
	"browser-profiles": dir("destination", "browser sign-ins and their tokens"),
	// keys/state-hmac.key signs /goal state, approval grants and the Table ledger (#4132, 8SO). The
	// whole folder: a file rule alone lets it be renamed aside and a forged one moved in.
	keys: dir("destination", "the signing key for goals, grants and Table"),
	secrets: dir("destination", "the Telegram bot key", "/telegram"),

	// What happened, and what the founder confirmed.
	"audit.jsonl": file("record", "what tools did"),
	"permissions-audit.jsonl": file("record", "every permission answer"),
	"approvals-audit.jsonl": file("record", "every approval from a channel"),
	"daemon.log": file("record", "the daemon's log"),
	"learned.jsonl": file("record", "what 8gent learned, and when"),
	cell: dir("record", "self-improvement rounds, their fixed checks and what they spent"),
	audit: dir("record", "what tools did"),
	sessions: dir("record", "saved chats"),
	logs: dir("record", "logs"),
	checkpoints: dir("record", "points a chat can go back to"),
	// proposed/ too: 8gent proposes with write_file, never the shell (8SO F1 on #83).
	me: dir("record", "the founder's map", "/me"),
};

const namesOf = (kind: TrustedName["kind"]): readonly string[] =>
	Object.keys(TRUSTED_DATA_NAMES).filter((n) => TRUSTED_DATA_NAMES[n].kind === kind);

/** Files 8gent acts on or relies on, relative to a data root. */
export const PROTECTED_DATA_FILES = namesOf("file");
/** Folders whose whole tree is protected, relative to a data root. */
export const PROTECTED_DATA_DIRS = namesOf("dir");

/**
 * One spelling for a file name that macOS and Windows open as the same file. Upper case first:
 * the long s and the joined "fi" become plain letters there, as they do on disk.
 */
export const foldName = (s: string): string => s.normalize("NFD").toUpperCase().toLowerCase();

/** A file directly under a data root that 8gent may be about to rename onto a trusted name. */
const HALF_SAVED = /\..*tmp/i;

/**
 * The trusted name a path under a data root belongs to, or null. `parts` is the path below the
 * root, in folders. A half-saved file (`settings.json.812.tmp`) belongs to the name it is for.
 */
export function trustedDataName(parts: readonly string[], foldCase: boolean): string | null {
	const first = foldCase ? foldName(parts[0] ?? "") : (parts[0] ?? "");
	if (Object.hasOwn(TRUSTED_DATA_NAMES, first)) return first;
	if (!HALF_SAVED.test(first)) return null;
	return (
		Object.keys(TRUSTED_DATA_NAMES).find(
			(n) => first.startsWith(`${n}.`) || first.startsWith(`.${n}.`),
		) ?? null
	);
}

/** Names a command may write, by the reason 8gent does not act on them. */
export const PLAIN_DATA_NAMES: Readonly<Record<string, readonly string[]>> = {
	"text a model reads; nothing runs from it by itself": [
		"skills",
		"learned-skills",
		"imported",
		"quarantine",
		"board-context.md",
		"memory",
		"memory.db",
		"memory-checkpoints",
		"projects",
		"goals.json",
		"tasks.json",
		"context",
		"healing",
		"self-heal",
		"intelligence",
		"wake",
		"scouts",
		"prepared",
		"officers",
		"mesh",
		"messages",
	],
	"lists and notes shown on screen": [
		"notes.json",
		"ideas.json",
		"questions.json",
		"btw.json",
		"opportunities.json",
		"revenue.json",
		"inbox.json",
		"task-queue.json",
		"control.json",
		"active-companion.json",
		"companion-deck.json",
		"intro-seen",
		"language.json",
		"bring-it-home.json",
		"telegram-voice.json",
		"dj-resume.json",
		"overlay.json",
		"blessed.json",
	],
	"version notes: read and shown, never installed from": [
		"install.json",
		"update-check.json",
		"model-version.json",
	],
	"things made for you": [
		"apps", // Nothing in 8gent starts one yet: runApp() has no caller. If it gets one, this is TRUSTED.
		"artifacts",
		"assets",
		"creative",
		"music",
		"sounds",
		"adhd-audio",
		"browser-shots",
		"huddles",
		"reports",
		"passport",
		"security",
		"table", // The ledger in it is signed with keys/.
		"ledgers",
	],
	"work folders a command has to write in": [
		"workspace",
		"worktrees",
		"spawn-worktrees",
		"vessel-work",
		"scratch",
		"tool-results",
		"factory", // Workers claim jobs in it by command (bin/factory.ts). 8gent does not start them.
	],
	"model weights and training data": [
		"models",
		"personal-lora",
		"training-data",
		"bdh-corpus",
		"8llm",
		"local-trainer-state.json",
		"livedemo-ledger.jsonl",
	],
	"caches, counts and measurements": [
		"cache",
		"browser-cache",
		"browser-history.json",
		"ast-index",
		"flow",
		"scorecards",
		"registry.db",
		"design-systems.db",
		"capabilities.json",
		"tool-capability.json",
		"model-ledger.json",
		"router-bandit.json",
		"router-stats.json",
		"embedding-cache.json",
		"edit-ambiguous.jsonl",
		"locality.jsonl",
		"persona-feedback.jsonl",
		"evolution",
		"session-usage",
		"post-message.log",
		"daemon-error.log",
		"daemon-console.log",
		"linkedin.db",
		"usage.json",
		"run-checkpoint.json",
		"benchmark-baseline.json",
		"claude-baseline.json",
		"throughput.jsonl",
		"search-origins.jsonl",
		"telegram-observed.jsonl",
		"telegram-sessions.json",
		"one-yes-denials.jsonl",
		"visualiser-boredom.jsonl",
		"voice-silence-history.jsonl",
		"tab-context-windows.json",
		"evolution.log",
		"nightly.log",
		"dreams.log",
		"lil-eight.log",
		"tui.log",
		"debug.log",
	],
	"looked for, never used": ["auth.json"],
	"in a project's own .8gent folder, or inside one of the folders above": [
		".gitignore",
		"state.db",
		"index",
		"batches",
		"state.json",
		"rishi-pilot",
		"result.json",
		"output.log",
		"dist",
		"node_modules",
		"blobs",
		"browser-", // The prefix a text check looks for.
	],
};
