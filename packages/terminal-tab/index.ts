/**
 * @8gent/terminal-tab — public exports.
 *
 * Used by:
 *   - apps/tui/src/hooks/useTerminal.ts (via PtySession + ansi-strip + RingBuffer)
 *   - future /term command in app.tsx
 */

export { PtySession } from "./pty-session.js";
export type { PtySessionOpts, DataHandler, ExitHandler } from "./pty-session.js";
export { stripControl, hasAltScreenEnter, hasAltScreenExit } from "./ansi-strip.js";
export { RingBuffer } from "./ring-buffer.js";
export { checkNodePty, ptyFixLine, resetPtyCheck } from "./pty-available.js";
export type { PtyCheck } from "./pty-available.js";
export { findNodeBinary } from "./find-node.js";
export { resolveTermCommand } from "./command-resolver.js";
export type { ResolvedTermCommand, PresetEntry, ResolveOpts } from "./command-resolver.js";
export {
	deleteSession,
	getSession,
	isPidAlive,
	loadSessions,
	pruneDead,
	saveSession,
	DEFAULT_DIR as SESSIONS_DIR,
} from "./session-store.js";
export type { WindowSession } from "./session-store.js";
export {
	buildOsascript,
	buildWrapperScript,
	focusWindow,
	generateSessionId,
	killSession,
	spawnInWindow,
} from "./window-session.js";
export type { SpawnInWindowOpts, WindowSessionHandle } from "./window-session.js";
export {
	attachInTerminal,
	buildPipePaneArgs,
	buildEnterKeyArgs,
	buildSendKeysArgs,
	buildTmuxNewSessionArgs,
	sessionEnvWith,
	tmuxProcessEnv,
	composeShellCommand,
	hasSession as hasTmuxSession,
	isTmuxAvailable,
	killTmuxSession,
	listTmuxSessions,
	parseLogTail,
	readSessionLog,
	sendKeys as sendTmuxKeys,
	spawnTmuxSession,
	SESSIONS_LOG_DIR,
	TMUX_SOCKET_DIR,
	LOG_MAX_AGE_MS,
	claimRun,
	ensurePrivateDir,
	createSessionLog,
	newTmuxRun,
	realTmuxSync,
	releaseRun,
	removeSessionLog,
	sessionEnv,
	sessionShellCommand,
	stopServer,
	sweepDeadRuns,
	sweepSessionLogs,
	thisTmuxRun,
	tmuxArgv,
} from "./tmux-session.js";
export type {
	ParsedLogTail,
	TmuxRun,
	TmuxSyncRunner,
	TmuxSessionHandle,
	TmuxSpawnOpts,
} from "./tmux-session.js";
export {
	ACCOUNT_ENV,
	accountsFile,
	accountFolders,
	accountEnv,
	checkConfigDir,
	loadAccounts,
	parseAccounts,
	resolveSpawnAccount,
} from "./accounts.js";
export type { AccountCli, CliAccount, AccountsLoad } from "./accounts.js";
