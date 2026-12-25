/**
 * 8gent Code - OS sandbox for run_command (#4009, #3612)
 *
 * Text checks on a shell command can always be bypassed: a command can build
 * a path at run time, decode it, or hand it to another interpreter. The
 * boundary that holds is the kernel. Every run_command child (native and text
 * tool paths) is wrapped so it cannot create, change, replace, rename, link or
 * remove the files 8gent loads and runs at start, its secrets, or its records:
 *
 *   ~/.8gent/{hooks.yaml,hooks.json,settings.json,browser-control.token}
 *   ~/.8gent/{extensions,prompts,packages,browser-profiles}/
 *   ~/.8gent/{hooks,gate-cwd}/ (the gate scripts hooks.json runs, and where they run)
 *   ~/.8gent/{audit/,audit.jsonl,permissions-audit.jsonl}
 *   ~/.8gent/{sessions,logs,checkpoints}/, daemon.log, approvals-audit.jsonl
 *   ~/.8gent/{policies.yaml,policy-checksum,mcp.json,.env,keys.env,bin/}
 *   ~/.8gent/skills-trust.json (which project skills may replace user/bundled ones)
 *   ~/.8gent/keys/ (state-hmac.key, the /goal state and approval grant signing key)
 *   ~/.8gent/{permissions.json,user-policy.json,modes.yaml,cron.json,routines.json} (#210)
 *   the program running 8gent, its launcher and installed package, and the names bun,
 *   node, git, gh and 8gent in every PATH folder (#82, runtime-protection.ts)
 *   ~/.8gent/term/ (the terminal sessions' tmux socket and start files; no connecting either)
 *
 * data-root-files.ts has the whole list, with a reason for each name.
 *
 * The same set is applied under EIGHT_HOME/.8gent and EIGHT_DATA_DIR when
 * those are set, and each path
 * is also denied by its realpath. Reads stay allowed. Everything else the
 * command does (the workspace, the network, other ~/.8gent files) is
 * unchanged: the profile is allow-default with targeted write denies.
 *
 *   macOS   Seatbelt (sandbox-exec). Default on. EIGHT_SEATBELT=0 turns it
 *           off; EIGHT_SEATBELT=require refuses to run a command unwrapped.
 *   Linux   bubblewrap when bwrap is installed and works: each data root is
 *           read-only, so a protected path that is missing cannot be created,
 *           and what else was in it stays writable (rootBinds).
 *   Windows no OS boundary; the text backstops are all that stand.
 *
 * Not applied when the host already sandboxes this process (sandbox-exec
 * cannot nest). runCommandSandboxStatus() says which case applies, and an
 * unwrapped run is never silent: one stderr warning per process, an audit
 * line, and onRunCommandUnsandboxed() listeners (the TUI status hook point).
 *
 * The env keys that steer this (EIGHT_SEATBELT, EIGHT_DATA_DIR, EIGHT_HOME,
 * HOME) are snapshotted when this module loads, before the TUI's own .env
 * loader runs. A key that any .env file 8gent or Bun would load declares is
 * ignored, whatever its value: Bun's dotenv parser (comments, quotes, $VAR and
 * ${VAR} expansion, backticks) differs from any we could write, so comparing
 * values is bypassable. A command that writes `EIGHT_SEATBELT=0` into ./.env
 * must not turn the boundary off for the next launch. The cost: a user who
 * both exports a key and declares it in such a .env loses the export for this
 * boundary. EIGHT_SEATBELT=require, the stricter setting, is always kept. EIGHT_FAKE_HOME is a test hook and is
 * honoured only under NODE_ENV=test or BUN_ENV=test (themselves not from .env).
 */

import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { resolveHome } from "../core/home";
import { isTestMode, securityEnvSnapshot, trustedSecurityValue } from "../core/security-env";
import { PROTECTED_DATA_DIRS, PROTECTED_DATA_FILES } from "./data-root-files";
import { loadOrCreateKey } from "./goal-state-hmac";
import { withheldFiles } from "./held-files";
import {
	LINUX_HOME_NEVER_READ,
	LINUX_READ_SYSTEM_DIRS,
	type LandlockStatus,
	landlockArgv,
	landlockPlan,
	landlockShell,
	landlockStatus,
	writePlanFile,
} from "./landlock";
import { OWN_PRIVATE_NAMES, savedChatDirs, savedChatFiles } from "./private-data";
import { RUNTIME_NAMES, type RuntimeProtection, runtimeProtection } from "./runtime-protection";
import { sensitiveCredentialPaths } from "./seatbelt";

// The env snapshot lives in core, below both this package and hooks. Callers import it from here too.
export {
	type SecurityEnv,
	SECURITY_ENV_KEYS,
	dotenvCandidates,
	dotenvDeclaredKeys,
	dotenvKeyIsAllowed,
	droppedNetworkEnv,
	hostileNetworkEnvNames,
	isTestMode,
	projectDotenvCandidates,
	refreshSecurityEnvForTests,
	securityEnvSnapshot,
	snapshotSecurityEnv,
	trustedEnvValue,
	trustedProxyFor,
	trustedSecurityValue,
	userDotenvCandidates,
} from "../core/security-env";

export { PROTECTED_DATA_DIRS, PROTECTED_DATA_FILES } from "./data-root-files";

const SANDBOX_EXEC = "/usr/bin/sandbox-exec";

/**
 * Protected dirs that run_command may not even read (#4132, 8SO): keys/state-hmac.key
 * signs /goal state, approval grants and the Table ledger, so reading it is forging them.
 */
// secrets/ holds the default Telegram bot key file (/telegram setup, #4594): no read, no write.
export const READ_DENIED_DATA_DIRS = ["keys", "secrets"] as const;

function isReadDenied(dir: string): boolean {
	return (READ_DENIED_DATA_DIRS as readonly string[]).includes(path.basename(dir));
}

/** Every folder no command may read, on every platform: signing keys and saved chats. */
function neverReadDirs(p: ProtectedPaths): string[] {
	return [...new Set([...p.dirs.filter(isReadDenied), ...(p.savedChats ?? [])])];
}

/** The folders and the saved-chat files (runs.jsonl, #159): the Linux read rule's never list. */
function neverReadPaths(p: ProtectedPaths): string[] {
	return [...new Set([...neverReadDirs(p), ...(p.savedChatFiles ?? [])])];
}

/** The terminal sessions' folder under a data dir (terminal-tab/tmux-session.ts TMUX_SOCKET_DIR). */
export const TERM_DATA_DIR = "term";

/**
 * The terminal sessions' folders. Their tmux server runs outside the sandbox, so a command that
 * reaches its socket can have it run anything (#171).
 */
function termDataDirs(p: ProtectedPaths): string[] {
	return p.dirs.filter((d) => path.basename(d) === TERM_DATA_DIR);
}

/** EIGHT_FAKE_HOME is a test hook: honoured only in test mode, read live there. */
function fakeHome(): string | undefined {
	return isTestMode(securityEnvSnapshot().values)
		? process.env.EIGHT_FAKE_HOME || undefined
		: undefined;
}

/** ~/.8gent, resolveHome()/.8gent (EIGHT_HOME), and EIGHT_DATA_DIR, deduplicated. */
export function protectedDataRoots(): string[] {
	const v = securityEnvSnapshot().values;
	const fake = fakeHome();
	const home = fake ?? os.homedir();
	const roots = [
		path.join(home, ".8gent"),
		path.join(
			resolveHome({ EIGHT_HOME: v.EIGHT_HOME, HOME: fake ?? v.HOME, USERPROFILE: v.USERPROFILE }),
			".8gent",
		),
	];
	// Path keys only ever ADD roots: a value from .env (ignored for trust) or set
	// after the snapshot may still be where the harness reads from, so it is
	// protected too. Nothing here can remove a root.
	for (const dataDir of [v.EIGHT_DATA_DIR, process.env.EIGHT_DATA_DIR]) {
		if (dataDir && path.isAbsolute(dataDir)) roots.push(dataDir);
	}
	const liveEightHome = process.env.EIGHT_HOME;
	if (liveEightHome && path.isAbsolute(liveEightHome))
		roots.push(path.join(liveEightHome, ".8gent"));
	return [...new Set(roots.filter((r) => path.isAbsolute(r)).map((r) => path.normalize(r)))];
}

export interface ProtectedPaths {
	/** The data roots themselves: may not be renamed, removed or replaced. */
	roots: string[];
	/** Those of `roots` that are 8gent's own data folders, not a parent of a session folder. */
	dataRoots?: string[];
	/** Single files. */
	files: string[];
	/** Whole trees. */
	dirs: string[];
	/** The programs 8gent starts, and what could stand in for them (#82). */
	runtime?: RuntimeProtection;
	/** Those of `dirs` that hold saved chats: a command may not read them either (#153). */
	savedChats?: string[];
	/** Those of `files` that hold what was said (runs.jsonl): no reads either (#159). */
	savedChatFiles?: string[];
	/** Those of `savedChatFiles` that a held chat wrote: the folders above them stay put (#206). */
	heldFiles?: string[];
	/** Those of `dirs` that hold the sockets of the person's own tmux and screen (#181). */
	sessionDirs?: string[];
	/** Where a command may connect to a unix socket on macOS: its own folders (#199). */
	socketPlaces?: string[];
	/** macOS: folders outside that hold servers' sockets. They may not be renamed into a place above. */
	socketFolders?: string[];
	/** Single sockets it may still reach: the ssh key socket, when the person passed it (#199). */
	keepSockets?: string[];
	/** Linux: the folders and sockets of servers outside, hidden by bwrap (#199). */
	routeHides?: { dirs: string[]; files: string[] };
}

// ============================================
// Launch routes (#199): programs and services that start something outside the sandbox
// ============================================

/**
 * macOS programs whose job is to have something outside the sandbox start a program: launchd
 * starts a loaded job (`launchctl kickstart`, seen live), LaunchServices starts an app (`open`,
 * seen live), Apple events make a running app act. Matched by path and by signing identity, so a
 * copy of the binary is refused too. `route` is the refusal line's reason.
 */
export const MAC_LAUNCHERS = [
	{
		name: "launchctl",
		path: "/bin/launchctl",
		id: "com.apple.xpc.launchctl",
		route: "launchd would start the job outside the sandbox",
	},
	{
		name: "open",
		path: "/usr/bin/open",
		id: "com.apple.open",
		route:
			"LaunchServices would start the program outside the sandbox (one web link can be asked for as a command of its own)",
	},
	{
		name: "osascript",
		path: "/usr/bin/osascript",
		id: "com.apple.osascript",
		route: "Apple events would make another app act outside the sandbox",
	},
] as const;

/** The services behind them, so a program of the command's own cannot ask them either. */
export const MAC_LAUNCH_SERVICES = [
	// Opens apps and documents (LSOpen*, NSWorkspace).
	"com.apple.coreservices.launchservicesd",
	// LaunchServices still opened an app through this when launchservicesd alone was refused (seen live).
	"com.apple.coreservices.quarantine-resolver",
	// Apple events to other apps (osascript `tell application`, AppleScript and JXA from any program).
	"com.apple.coreservices.appleevents",
] as const;

/**
 * The only unix sockets outside a command's own folders it may connect to on macOS. Docker,
 * editors, terminals, ssh key holders and the person's other servers listen outside the sandbox.
 */
export const MAC_SYSTEM_SOCKETS = [
	// Name lookups (getaddrinfo, dns_sd): every network tool needs it.
	"/private/var/run/mDNSResponder",
	// syslog(3) and logger(1).
	"/private/var/run/syslog",
] as const;

/**
 * Programs that only talk to a daemon that runs outside the sandbox. The kernel rules are the
 * boundary; these and MAC_LAUNCHERS only get a one-line reason (refusalPrelude).
 */
const DAEMON_CLIENTS = [
	{
		name: "docker",
		route:
			"the docker daemon runs outside the sandbox and starts containers for whoever reaches it",
	},
	{
		name: "podman",
		route:
			"the podman service runs outside the sandbox and starts containers for whoever reaches it",
	},
] as const;

/**
 * Shell functions put in front of the command line where the routes are closed, so `open x.html`
 * or `docker build .` says why in one line instead of failing on a socket or exec error. Functions
 * are not exported, so the environment the command gets stays exactly the one the workspace
 * boundary judged (#68); a program that runs `open` itself gets the kernel's refusal.
 */
export function refusalPrelude(platform: string = process.platform): string {
	const lines = [...(platform === "darwin" ? MAC_LAUNCHERS : []), ...DAEMON_CLIENTS];
	return lines
		.map(({ name, route }) => {
			const say = `8gent sandbox: ${name} is refused here, because ${route}. The person can run it in their own terminal.`;
			return `${name}() { echo ${shellQuote(say)} >&2; return 126; }`;
		})
		.join("\n");
}

/**
 * One line for the end of a failed command that was refused a write to the programs 8gent starts
 * (#82), else undefined: the kernel only says "Operation not permitted".
 */
export function installRefusedNote(
	output: string,
	runtime: RuntimeProtection | undefined = commandBoundaryPaths().runtime,
): string | undefined {
	const refused = output
		.split("\n")
		.filter((l) =>
			/not permitted|permission denied|read-only file system|EPERM|EACCES|EROFS/i.test(l),
		);
	if (!runtime || !refused.length) return undefined;
	const named = (p: string, inside: boolean) =>
		refused.some((l) => {
			const next = l.split(p).slice(1);
			return next.some((rest) => !/^[\w.@+-]/.test(rest) && (inside || !rest.startsWith("/")));
		});
	const programs = runtime.shadowDirs.flatMap((d) => RUNTIME_NAMES.map((n) => path.join(d, n)));
	const hit =
		[...runtime.files, ...runtime.pinned, ...programs].some((p) => named(p, false)) ||
		runtime.dirs.some((d) => named(d, true));
	return hit
		? "8gent sandbox: a chat cannot install, upgrade or replace bun, node, git, gh or 8gent. The person can run it in their own terminal."
		: undefined;
}

function envPassed(name: string): boolean {
	return (process.env.EIGHT_SHELL_ENV_PASS ?? "")
		.split(/[,\s]+/)
		.some((n) => n.toUpperCase() === name);
}

/**
 * The ssh key socket, kept for the git tools (they pass SSH_AUTH_SOCK on purpose) and for a
 * shell command when the person passed it with EIGHT_SHELL_ENV_PASS. It signs with the person's
 * keys; it starts nothing.
 */
function keptSockets(argvForm: boolean): string[] {
	const sock = process.env.SSH_AUTH_SOCK;
	if (!sock || !path.isAbsolute(sock)) return [];
	return argvForm || envPassed("SSH_AUTH_SOCK") ? withReal([sock]) : [];
}

/**
 * A command's own folders, where it may connect to sockets it made: the workspace root and the
 * folder it starts in. Never "/", a home, or a folder above a home: the person's servers listen
 * there (~/.docker, ~/Library). The temp folder is not one: the person's editors, tmux and zellij
 * keep their sockets there.
 */
export function ownSocketPlaces(dirs: readonly (string | undefined)[]): string[] {
	const homes = withReal([fakeHome() ?? os.homedir(), os.homedir()]);
	return withReal(dirs.filter((d): d is string => !!d && path.isAbsolute(d))).filter(
		(d) => d !== "/" && !homes.some((h) => h === d || h.startsWith(`${d}/`)),
	);
}

/** The line above the one rule that changes from command to command: servers come and go. */
export const SOCKET_FOLDERS_NOTE =
	"; folders that hold a listening socket right now, not moved either";

/** Folders where servers put a socket, pinned even before the server starts. */
const SERVER_FOLDERS = [
	".docker/run",
	".docker/desktop",
	".colima/default",
	".orbstack/run",
	".rd",
	".lima",
	".local/share/containers/podman/machine",
];

/**
 * macOS: every folder above a unix socket that is listening now, outside `places` (#199). The
 * kernel checks where a socket is at connect time, so one moved into an allowed folder, inside
 * its own folder, would pass. Null when the system will not list them: then nothing is allowed.
 */
export function outsideSocketFolders(
	places: readonly string[],
	list: () => string | undefined = listUnixSockets,
): string[] | null {
	const text = list();
	if (text === undefined) return null;
	const home = fakeHome() ?? os.homedir();
	// The path is the ninth column, to the end of the line: it can hold spaces.
	const sockets = text
		.split("\n")
		.map((l) => /^\s*(?:\S+\s+){8}(\/.*)$/.exec(l)?.[1])
		.filter((s): s is string => !!s);
	const folders = new Set<string>();
	for (const s of [...sockets, ...SERVER_FOLDERS.map((d) => path.join(home, d, "s"))])
		for (let d = realpathLoose(path.dirname(s)); d !== "/"; d = path.dirname(d)) {
			if (places.some((p) => d === p || d.startsWith(`${p}/`))) break;
			folders.add(d);
		}
	return [...folders].sort();
}

function listUnixSockets(): string | undefined {
	const r = spawnSync("/usr/sbin/netstat", ["-anf", "unix"], {
		encoding: "utf8",
		timeout: 5_000,
		maxBuffer: 16 * 1024 * 1024,
	});
	return r.status === 0 ? r.stdout : undefined;
}

/** A command's own socket places, with the folders that may not be moved into them. */
export function macSockets(
	dirs: readonly (string | undefined)[],
	list?: () => string | undefined,
): Partial<ProtectedPaths> {
	const socketPlaces = ownSocketPlaces(dirs);
	const socketFolders = outsideSocketFolders(socketPlaces, list);
	return socketFolders ? { socketPlaces, socketFolders } : { socketPlaces: [] };
}

/**
 * The macOS launch-route rules (#199), after the rest of the profile. The unix socket rule is an
 * allow list: deny every connect, then allow the command's own places, the named system sockets
 * and a kept ssh key socket. The kernel matches the socket's real path, so a link in an allowed folder
 * that points outside is refused (seen live). A rename does change the real path, so a socket
 * outside those places, and a folder holding one, may not be renamed or removed.
 */
function launchRouteRules(p: ProtectedPaths): string[] {
	const launchers = MAC_LAUNCHERS.flatMap((l) => [
		`(literal ${sbplString(l.path)})`,
		`(signing-identifier ${sbplString(l.id)})`,
	]);
	const services = MAC_LAUNCH_SERVICES.map((s) => `(global-name ${sbplString(s)})`);
	const allowed = [
		...withReal(p.socketPlaces ?? []).map((d) => `(subpath ${sbplString(d)})`),
		...[...MAC_SYSTEM_SOCKETS, ...(p.keepSockets ?? [])].map((s) => `(literal ${sbplString(s)})`),
	];
	const own = withReal(p.socketPlaces ?? []).map((d) => `(subpath ${sbplString(d)})`);
	const folders = p.socketFolders ?? [];
	return [
		"; programs that have launchd, LaunchServices or another app start a program outside: not run (#199)",
		`(deny process-exec ${launchers.join(" ")})`,
		"; the services behind them, for a program of the command's own (#199)",
		`(deny mach-lookup ${services.join(" ")})`,
		"; unix sockets: only the command's own folders and the named system ones (#199)",
		"(deny network-outbound (remote unix-socket))",
		`(allow network-outbound ${allowed.join(" ")})`,
		"; a socket outside them, or its folder, is not moved in (#199)",
		`(deny file-write-unlink (require-all (vnode-type SOCKET) ${own.map((o) => `(require-not ${o})`).join(" ")}))`,
		...(folders.length
			? [
					SOCKET_FOLDERS_NOTE,
					`(deny file-write-unlink ${folders.map((d) => `(literal ${sbplString(d)})`).join(" ")})`,
				]
			: []),
	];
}

/**
 * Linux (#199): what bwrap hides. The runtime folder holds the session bus, systemd's private
 * socket, podman, the editors' and terminals' sockets; the rest are docker and podman sockets and
 * the editors' folders outside it. Folders get an empty tmpfs, single sockets /dev/null.
 */
export function linuxRouteHides(
	uid: number | undefined = process.getuid?.(),
	home: string = fakeHome() ?? os.homedir(),
	user: string = safeUser(),
): { dirs: string[]; files: string[] } {
	const dirs =
		uid === undefined
			? []
			: [
					`/run/user/${uid}`,
					`/tmp/zellij-${uid}`,
					`/tmp/emacs${uid}`,
					...(user ? [`/tmp/nvim.${user}`] : []),
				];
	const files = [
		"/var/run/docker.sock",
		"/run/docker.sock",
		"/run/podman/podman.sock",
		path.join(home, ".docker", "run", "docker.sock"),
		path.join(home, ".docker", "desktop", "docker.sock"),
	];
	return { dirs, files };
}

function safeUser(): string {
	try {
		return os.userInfo().username;
	} catch {
		return "";
	}
}

/**
 * The person's own tmux and screen servers run outside the sandbox and run what they are asked,
 * so a command may not reach their sockets (#181). These are the folders the two programs use
 * for this user when no path is given, and the folder of the tmux 8gent was started in.
 */
function personSessionDirs(): { dirs: string[]; bases: string[] } {
	const uid = process.getuid?.();
	if (uid === undefined) return { dirs: [], bases: [] };
	const { TMUX, TMUX_TMPDIR, SCREENDIR } = process.env;
	const own = path.dirname(TMUX?.split(",")[0] ?? "");
	// The parent folder of these can belong to the person, so it may not be renamed aside either.
	// /tmp cannot be, and is covered below.
	const bases = [TMUX_TMPDIR, path.basename(own) === `tmux-${uid}` ? path.dirname(own) : undefined]
		.filter((d): d is string => !!d && path.isAbsolute(d))
		.map((d) => path.normalize(d))
		.filter((d) => realpathLoose(d) !== realpathLoose("/tmp"));
	let user = "";
	try {
		user = os.userInfo().username;
	} catch {}
	const screens = ["/tmp/screens", "/tmp/uscreens", "/run/screen", "/var/run/screen"];
	const dirs = [
		...["/tmp", os.tmpdir(), ...bases].map((d) => path.join(d, `tmux-${uid}`)),
		...(SCREENDIR && path.isAbsolute(SCREENDIR) ? [SCREENDIR] : []),
		path.join(fakeHome() ?? os.homedir(), ".screen"),
		path.join(os.tmpdir(), ".screen"),
		...(user ? screens.map((d) => path.join(d, `S-${user}`)) : []),
	];
	return { dirs, bases };
}

/**
 * Resolve a path that may not exist yet: realpath the deepest existing
 * ancestor and append the rest. The kernel matches real paths, so a symlinked
 * HOME or ~/.8gent is only covered when its real spelling is denied too.
 */
export function realpathLoose(p: string): string {
	const abs = path.resolve(p);
	const tail: string[] = [];
	let cur = abs;
	for (;;) {
		try {
			const real = fs.realpathSync(cur);
			return tail.length ? path.join(real, ...tail.reverse()) : real;
		} catch {
			const parent = path.dirname(cur);
			if (parent === cur) return abs;
			tail.push(path.basename(cur));
			cur = parent;
		}
	}
}

function withReal(paths: string[]): string[] {
	return [...new Set(paths.flatMap((p) => [path.normalize(p), realpathLoose(p)]))];
}

/** A relocated map (EIGHT_ME_DIR), resolved against home as memory/me.ts meDir does. */
function movedMaps(): string[] {
	const meDir = process.env.EIGHT_ME_DIR;
	return meDir ? [path.resolve(fakeHome() ?? os.homedir(), meDir)] : [];
}

/**
 * Linux: the first data folder that is itself a link. bwrap holds the folder a link leads to, not
 * the link, so a command could replace it and leave a hooks.yaml that the next start loads (#209).
 */
export function linkedDataFolder(): string | undefined {
	return [...protectedDataRoots(), ...movedMaps()]
		.map((p) => path.resolve(p)) // A slash at the end would make lstat follow the link.
		.find((p) => fs.lstatSync(p, { throwIfNoEntry: false })?.isSymbolicLink());
}

/** Every protected path, spelled as given and by realpath. */
export function protectedRunCommandPaths(
	// A file a held chat wrote is as private as a saved chat, to every chat not held itself (#206).
	held: string[] = withheldFiles(),
): ProtectedPaths {
	const roots = protectedDataRoots();
	const maps = movedMaps();
	const savedChats = savedChatDirs(roots);
	const chatFiles = [...savedChatFiles(roots), ...held];
	const sessions = personSessionDirs();
	return {
		roots: withReal([...roots, ...sessions.bases]),
		dataRoots: withReal(roots),
		files: withReal([
			...roots.flatMap((r) => PROTECTED_DATA_FILES.map((f) => path.join(r, f))),
			...chatFiles,
		]),
		// Saved chats are write-protected too: a chat moved or linked into the project is readable there.
		dirs: withReal([
			...roots.flatMap((r) => PROTECTED_DATA_DIRS.map((d) => path.join(r, d))),
			...maps,
			...savedChats,
			...sessions.dirs,
		]),
		sessionDirs: withReal(sessions.dirs),
		savedChats: withReal(savedChats),
		savedChatFiles: withReal(chatFiles),
		heldFiles: withReal(held),
		routeHides: linuxRouteHides(),
	};
}

/** protectedRunCommandPaths plus the programs 8gent starts (#82): what a command is wrapped with. */
export function commandBoundaryPaths(): ProtectedPaths {
	return { ...protectedRunCommandPaths(), runtime: runtimeProtection() };
}

// ============================================
// macOS Seatbelt profile (pure)
// ============================================

function sbplString(p: string): string {
	return `"${p.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`;
}

/**
 * A case-insensitive SBPL regex for a path. APFS is case-insensitive by
 * default, so ~/.8gent/HOOKS.YAML is the same file the loader opens; a literal
 * rule alone would let a new file be created under another case. Returns
 * undefined for a path SBPL's #"..." form cannot carry (a double quote).
 *
 * The kernel matches bytes, so a letter with an accent cannot go in a [xX] class: `[éÉ]` matched
 * no spelling of é at all (#82). A run of such letters matches any text up to the next slash
 * instead, which covers both cases and both ways a disk may spell it. That is wider than the
 * path, so this is only for rules that refuse.
 */
export function caseInsensitivePathRegex(p: string, subtree: boolean): string | undefined {
	if (p.includes('"')) return undefined;
	let body = "";
	for (const ch of p.normalize("NFC").replace(/[^\x00-\x7f]+/g, "\u00e9")) {
		if (ch === "\u00e9") {
			body += "[^/]+";
			continue;
		}
		const lo = ch.toLowerCase();
		const up = ch.toUpperCase();
		if (lo !== up && lo.length === 1 && up.length === 1) body += `[${lo}${up}]`;
		else if (/[.^$|?*+()[\]{}\\]/.test(ch)) body += `\\${ch}`;
		else body += ch;
	}
	return `#"^${body}${subtree ? "(/.*)?" : ""}$"`;
}

/** The kernel rules for the programs 8gent starts (#82). See runtime-protection.ts. */
function runtimeRules(r: RuntimeProtection): string[] {
	const one = (p: string) => {
		const re = caseInsensitivePathRegex(p, false);
		return [`(literal ${sbplString(p)})`, ...(re ? [`(regex ${re})`] : [])];
	};
	const names = ciLetters(`(${RUNTIME_NAMES.join("|")})`);
	const contents = [
		...r.files.flatMap(one),
		...r.dirs.flatMap((d) => [...one(d), `(subpath ${sbplString(d)})`]),
		...r.shadowDirs.flatMap((d) => {
			const body = ciBody(d);
			return [
				...(body ? [`(regex #"^${body}/${names}$")`] : []),
				...RUNTIME_NAMES.map((n) => `(literal ${sbplString(path.join(d, n))})`),
			];
		}),
	];
	const rule = (ops: string, filters: string[]) =>
		filters.length ? [`(deny ${ops} ${filters.join(" ")})`] : [];
	return [
		"; the programs 8gent starts, their links, and shadows of them on PATH (#82)",
		...rule("file-write* file-link", contents),
		"; the folders above them: no rename or remove, still writable inside",
		...rule("file-write-unlink", r.pinned.flatMap(one)),
		"; PATH folders that do not exist: nothing prepared elsewhere may be put there",
		...rule("file-write-create", r.missingDirs.flatMap(one)),
	];
}

/**
 * Allow-default profile denying every write-class operation on the protected
 * set. SBPL: the last matching rule wins, so the denies follow (allow default).
 *
 * - files and trees: file-write* (create, data, unlink, rename, mode, owner,
 *   xattr, times) and file-link (no hard link out of or into them).
 * - data roots: file-write* on the directory itself, so it cannot be moved
 *   aside, removed, or created anew and filled.
 */
export function buildRunCommandProfile(
	p: ProtectedPaths = commandBoundaryPaths(),
	read?: OsReadSpec,
): string {
	const fileFilters = p.files.flatMap((f) => {
		const re = caseInsensitivePathRegex(f, false);
		return [`(literal ${sbplString(f)})`, ...(re ? [`(regex ${re})`] : [])];
	});
	const dirFilters = p.dirs.flatMap((d) => {
		const re = caseInsensitivePathRegex(d, true);
		return [
			`(literal ${sbplString(d)})`,
			`(subpath ${sbplString(d)})`,
			...(re ? [`(regex ${re})`] : []),
		];
	});
	const rootFilters = p.roots.flatMap((r) => {
		const re = caseInsensitivePathRegex(r, false);
		return [`(literal ${sbplString(r)})`, ...(re ? [`(regex ${re})`] : [])];
	});
	// Any `<name>.<...>tmp<...>` directly in a data root, as rootBinds keeps on Linux. A link planted
	// there first would send 8gent's own save to a file the command controls.
	const halfSaved = (p.dataRoots ?? []).flatMap((r) => {
		const body = ciBody(r);
		return body ? [`(regex #"^${body}/[^/]*\\.[^/]*[tT][mM][pP][^/]*$")`] : [];
	});
	const tree = (d: string) => {
		const re = caseInsensitivePathRegex(d, true);
		return [
			`(literal ${sbplString(d)})`,
			`(subpath ${sbplString(d)})`,
			...(re ? [`(regex ${re})`] : []),
		];
	};
	const readDenyFilters = p.dirs.filter(isReadDenied).flatMap(tree);
	const file = (f: string) => {
		const re = caseInsensitivePathRegex(f, false);
		return [`(literal ${sbplString(f)})`, ...(re ? [`(regex ${re})`] : [])];
	};
	const above = [
		...new Set([...(p.heldFiles ?? []), ...(p.dataRoots ?? [])].flatMap(foldersAbove)),
	];
	const chatFilters = [
		...(p.savedChats ?? []).flatMap(tree),
		...(p.savedChatFiles ?? []).flatMap(file),
	];
	// The term folders of the protected set (PROTECTED_DATA_DIRS) and the person's own session
	// folders, in any letter case as the file rules are: no connecting to the socket of a tmux
	// or screen server that runs outside.
	const termFilters = [...termDataDirs(p), ...(p.sessionDirs ?? [])].flatMap(tree);
	return `${[
		"(version 1)",
		"(allow default)",
		// The #4132 key and secrets dirs of every protected data root join the never-read set:
		// a filtered allow (root, temp) must not reopen an EIGHT_DATA_DIR placed inside it.
		...(read ? osReadRules(read, undefined, [...readDenyFilters, ...chatFilters]) : []),
		...(readDenyFilters.length
			? [
					"; signing keys: no reads either (#4132)",
					`(deny file-read* ${readDenyFilters.join(" ")})`,
				]
			: []),
		// Always on, unlike the read boundary: a script can build the path while it runs, and
		// the text checks see only what the command says.
		...(chatFilters.length
			? [
					"; saved chats: no reads, whatever the read boundary setting (#153)",
					`(deny file-read-data ${chatFilters.join(" ")})`,
				]
			: []),
		"; 8gent startup code, secrets and records: no writes from run_command (#4009, #3612)",
		`(deny file-write* file-link ${[...fileFilters, ...dirFilters].join(" ")})`,
		"; the data roots themselves: no rename, remove or re-create",
		`(deny file-write* ${rootFilters.join(" ")})`,
		...(above.length
			? [
					"; the folders above the data roots and private files: no rename or remove, still writable inside",
					`(deny file-write-unlink ${above.flatMap(file).join(" ")})`,
				]
			: []),
		...(halfSaved.length
			? [
					"; half-saved files: 8gent writes these under a name that can be guessed, then renames them",
					`(deny file-write* file-link ${halfSaved.join(" ")})`,
				]
			: []),
		...(p.runtime ? runtimeRules(p.runtime) : []),
		...launchRouteRules(p),
		// After the socket allow list, so a term or session folder inside an allowed one stays shut.
		...(termFilters.length
			? [
					"; the terminal sessions' own tmux server runs outside this sandbox: no talking to it (#160)",
					`(deny network-outbound ${termFilters.join(" ")})`,
				]
			: []),
	].join("\n")}\n`;
}

// ============================================
// OS read boundary (#4890, macOS slice 1)
// ============================================

/**
 * "1" puts every run_command under the kernel read rule below and refuses a command when the
 * rule cannot be applied. "auto" applies it where it can and otherwise runs the command with a
 * notice. Default off.
 */
export const OS_READ_BOUNDARY_FLAG = "EIGHT_OS_READ_BOUNDARY";

export type OsReadMode = "off" | "on" | "auto";

/**
 * The read boundary mode. A .env can turn it on ("1"), never off: snapshotSecurityEnv keeps only
 * that value from a .env, so a .env-declared "auto" (weaker than "1") is ignored.
 */
export function osReadBoundaryMode(): OsReadMode {
	const v = trustedSecurityValue(OS_READ_BOUNDARY_FLAG);
	return v === "1" ? "on" : v === "auto" ? "auto" : "off";
}

/** True when the person asked for the OS read boundary, strictly ("1") or where possible ("auto"). */
export function osReadBoundaryOn(): boolean {
	return osReadBoundaryMode() !== "off";
}

/**
 * What one command may read. The lexical boundary (read-boundary.ts) builds it from the same
 * root and allowances it judges against, so the kernel and the card agree.
 */
export interface OsReadSpec {
	/** The workspace root: everything inside it is readable. */
	root: string;
	/** Also readable: the read allowances, /allow-read folders, paths a person approved on a card. */
	reads: string[];
	/** The tool's own data folders (~/.8gent): readable, except the private set. */
	dataRoots: string[];
	/** Home folders: their credential stores are never readable. */
	homes: string[];
}

/**
 * What any program needs to start on macOS: the OS, dyld's shared cache, system and
 * Homebrew libraries, the Xcode command line tools. No person's files live here.
 */
export const OS_READ_SYSTEM_DIRS = [
	"/usr",
	"/bin",
	"/sbin",
	"/System",
	"/Library",
	"/opt",
	"/private/etc",
	"/private/var/db",
	"/private/var/select",
	"/private/var/run",
	"/dev",
] as const;

/**
 * Inside a data root, what holds the person's memory, browser state, client data, logs and
 * backups (private-data.ts, as SBPL regexes). Never readable.
 */
const OWN_PRIVATE_SBPL = ciLetters(OWN_PRIVATE_NAMES);

/** Each ASCII letter of a regex written without letter classes becomes [xX]: APFS ignores case. */
function ciLetters(re: string): string {
	return re.replace(/[A-Za-z]/g, (c) => `[${c.toLowerCase()}${c.toUpperCase()}]`);
}

/** Credential-shaped names directly under a data root (SBPL ERE, matched case-insensitively). */
const OWN_SECRET_NAMES = ciLetters(
	"(keys|secrets|telegram[^/]*|sessions|[^/]*token[^/]*|\\.env[^/]*|[^/]*\\.env|credentials[^/]*)",
);

/** A path as a case-insensitive SBPL regex body (no anchors), or undefined when it has a quote. */
function ciBody(p: string): string | undefined {
	const re = caseInsensitivePathRegex(p, false);
	return re?.slice(3, -2);
}

/** The private set under one data root, as SBPL regex filters. */
export function ownPrivateFilters(dataRoot: string): string[] {
	const body = ciBody(dataRoot);
	if (!body) return [];
	return [
		`(regex #"^${body}/${OWN_PRIVATE_SBPL}(/.*)?$")`,
		`(regex #"^${body}/.*\\.${ciLetters("(db|sqlite3?|db-wal|db-shm)")}$")`,
		// Signing keys (#4132) and credential-shaped names (read-allow.ts SECRET_PATH): bot keys, tokens, env files.
		`(regex #"^${body}/${OWN_SECRET_NAMES}(/.*)?$")`,
		`(regex #"^${body}/.*\\.${ciLetters("(pem|key|p12)")}$")`,
	];
}

/**
 * Credential stores under a home beyond sensitiveCredentialPaths(): the rest of what the text
 * boundary calls secret (read-allow.ts SECRET_PATH). They matter when the root is, or holds, the
 * home folder, and when a PATH tool dir's sibling (~/.local/share) is readable.
 */
export const HOME_NEVER_READ = [
	".git-credentials",
	".pgpass",
	".vault-token",
	".password-store",
	".azure",
	".config/op",
	".config/gcloud",
	".config/github-copilot",
	".local/share/keyrings",
	"Library/Cookies",
	"Library/Messages",
	"Library/Mail",
	"Library/Safari",
	"Library/Application Support/Google",
	"Library/Application Support/Chromium",
	"Library/Application Support/BraveSoftware",
	"Library/Application Support/Firefox",
	"Library/Application Support/Microsoft Edge",
	"Library/Application Support/1Password",
	"Library/Application Support/Arc",
] as const;

/** A tool installed under a home: its bin dir on PATH, and the lib/libexec/share beside it. */
function toolDirs(pathEnv: string, homes: string[]): string[] {
	const out: string[] = [];
	for (const dir of pathEnv.split(path.delimiter)) {
		if (!dir || !path.isAbsolute(dir)) continue;
		const d = path.normalize(dir);
		// A PATH entry that is a home, or contains one, would open the whole home.
		if (d === "/" || homes.some((h) => h === d || h.startsWith(`${d}/`))) continue;
		out.push(d);
		if (path.basename(d) === "bin" && homes.some((h) => d.startsWith(`${h}/`))) {
			const parent = path.dirname(d);
			if (!homes.includes(parent))
				for (const sib of ["lib", "libexec", "share"]) out.push(path.join(parent, sib));
		}
	}
	return out;
}

/** Each folder above the root, and "/": their names can be listed, not their files read. */
function ancestors(root: string): string[] {
	const out: string[] = [];
	let cur = path.dirname(root);
	for (;;) {
		out.push(cur);
		const up = path.dirname(cur);
		if (up === cur) return out;
		cur = up;
	}
}

/**
 * The SBPL rules of the read boundary, emitted right after (allow default): deny every file
 * read, allow the root and the allowances back except the credential stores and the private
 * data set, then deny those again. The exclusion sits inside the allow because the kernel did
 * not let a later deny override an earlier filtered allow (macOS runner, #4890).
 *
 * file-read-data only: stat and path lookups (file-read-metadata) stay allowed, so programs can
 * resolve their own paths and the parents of the root; reading a file or listing a folder
 * outside the allowances is refused with EPERM.
 */
export function osReadRules(
	spec: OsReadSpec,
	pathEnv: string = process.env.PATH ?? "",
	/** More SBPL filters that are never readable (the protected data roots' keys/ and secrets/). */
	alsoNever: readonly string[] = [],
): string[] {
	const root = path.normalize(spec.root);
	if (!path.isAbsolute(root))
		throw new Error(`os read boundary: root must be absolute, got "${spec.root}"`);
	const homes = withReal(spec.homes.filter((h) => path.isAbsolute(h)));
	const tmp = withReal([os.tmpdir()]);
	// The per-user folder above the temp dir (/private/var/folders/xx/yyy): caches beside T/.
	const userVar = tmp
		.filter((t) => t.startsWith("/private/var/folders/") && path.basename(t) === "T")
		.map((t) => path.dirname(t));
	const readable = withReal([
		...OS_READ_SYSTEM_DIRS,
		root,
		...spec.reads.filter((r) => path.isAbsolute(r)),
		...spec.dataRoots.filter((r) => path.isAbsolute(r)),
		...tmp,
		...userVar,
		...toolDirs(pathEnv, homes),
		// git reads these on every command; neither is a credential store.
		...homes.flatMap((h) => [path.join(h, ".gitconfig"), path.join(h, ".config", "git")]),
	]);
	const listable = [...new Set([root, realpathLoose(root)].flatMap(ancestors))];
	const xcode = '(regex #"^/Applications/Xcode[^/]*\\.app(/.*)?$")';
	const secrets = withReal(
		homes.flatMap((h) => [
			...sensitiveCredentialPaths(h),
			...HOME_NEVER_READ.map((rel) => path.join(h, rel)),
		]),
	);
	const secretFilters = secrets.flatMap((s) => {
		const re = caseInsensitivePathRegex(s, true);
		return [
			`(literal ${sbplString(s)})`,
			`(subpath ${sbplString(s)})`,
			...(re ? [`(regex ${re})`] : []),
		];
	});
	const privateFilters = withReal(spec.dataRoots.filter((r) => path.isAbsolute(r))).flatMap(
		ownPrivateFilters,
	);
	const never = [...secretFilters, ...privateFilters, ...alsoNever].join(" ");
	const allowed = `${readable.map((r) => `(subpath ${sbplString(r)})`).join(" ")} ${xcode}`;
	return [
		"; workspace read boundary (#4890): no file is read outside the root and the allowances",
		"(deny file-read-data)",
		// The allow itself excludes the never-read set: a later deny alone did not beat an earlier
		// filtered allow on the macOS runner (#4890 CI), so precedence is not relied on here.
		never
			? `(allow file-read-data (require-all (require-any ${allowed}) (require-not (require-any ${never}))))`
			: `(allow file-read-data ${allowed})`,
		`(allow file-read-data ${listable.map((a) => `(literal ${sbplString(a)})`).join(" ")})`,
		"; credential stores and the private data set: never read, whatever an allow above covers",
		...(never ? [`(deny file-read* ${never})`] : []),
		// A file cannot be moved out of the never-read set into the root and read there: a rename
		// is an unlink of the old name, and the macOS runner showed `mv ~/.ssh/id_rsa ./k && cat k`
		// reading the key (8SO probe, #4892). Other outside files can still be moved (a gap; the
		// text boundary names them, and unlinking everything unreadable would break package caches).
		...(never ? [`(deny file-write-unlink ${never})`] : []),
	];
}

// ============================================
// OS read boundary on Linux and Termux (#4890 slice 2, Landlock)
// ============================================

/**
 * The same scope as osReadRules, in Landlock's allow-only form (landlock.ts): read starts
 * (system, root, allowances, data roots, temp, PATH tool dirs, git config) and the never-read
 * set (credential stores, HOME_NEVER_READ, the protected data roots' keys/ and secrets/).
 */
export function linuxReadPlan(
	spec: OsReadSpec,
	pathEnv: string = process.env.PATH ?? "",
	alsoNever: readonly string[] = neverReadPaths(protectedRunCommandPaths()),
) {
	const root = path.normalize(spec.root);
	if (!path.isAbsolute(root))
		throw new Error(`os read boundary: root must be absolute, got "${spec.root}"`);
	const homes = withReal(spec.homes.filter((h) => path.isAbsolute(h)));
	const starts = [
		...LINUX_READ_SYSTEM_DIRS,
		root,
		...spec.reads.filter((r) => path.isAbsolute(r)),
		...spec.dataRoots.filter((r) => path.isAbsolute(r)),
		os.tmpdir(),
		...toolDirs(pathEnv, homes),
		// git reads these on every command; neither is a credential store.
		...homes.flatMap((h) => [path.join(h, ".gitconfig"), path.join(h, ".config", "git")]),
	];
	const never = [
		...homes.flatMap((h) => [
			...sensitiveCredentialPaths(h),
			...HOME_NEVER_READ.map((rel) => path.join(h, rel)),
			...LINUX_HOME_NEVER_READ.map((rel) => path.join(h, rel)),
		]),
		...alsoNever,
		// POSIX shared memory: other programs' files, readable by every process of this user.
		// Naming it makes /dev a split folder, so the devices open one by one and /dev/shm does not.
		"/dev/shm",
	];
	return landlockPlan(starts, never, spec.dataRoots);
}

let readRuleWarned = false;

/** Test hook: let the next unavailable status print its line again. */
export function _resetReadRuleWarning(): void {
	readRuleWarned = false;
}

/**
 * The argv to put in front of `<shell> -c <command>` for the read rule on Linux and Termux, or
 * undefined when the flag is off, no spec was given, or Landlock cannot be applied here. Callers
 * refuse (EIGHT_OS_READ_BOUNDARY=1) or add a notice ("auto") before they get here
 * (osReadRefusal, osReadNotice); this line on stderr also covers background_start.
 */
export function linuxReadPrefix(
	read: OsReadSpec | undefined,
	platform: string = process.platform,
	probe: () => LandlockStatus = landlockStatus,
): string[] | undefined {
	if (!read || !osReadBoundaryOn() || platform === "darwin") return undefined;
	const status = probe();
	if (!status.active) {
		if (!readRuleWarned) {
			readRuleWarned = true;
			process.stderr.write(
				`[8gent] The OS read rule (${OS_READ_BOUNDARY_FLAG}=${osReadBoundaryMode() === "auto" ? "auto" : "1"}) is not active here: ${status.reason}. Reads outside the workspace are stopped by text checks only.\n`,
			);
		}
		return undefined;
	}
	return landlockArgv(status.python, writePlanFile(linuxReadPlan(read)));
}

/** Whether the OS read rule can be applied on this host, and why not when it cannot. */
export type OsReadRuleStatus = { active: true } | { active: false; reason: string };

/**
 * macOS: Seatbelt must apply (not nested, sandbox-exec present, EIGHT_SEATBELT not 0).
 * Linux and Termux: Landlock must pass its probe, and EIGHT_SEATBELT=0 turns it off too.
 * Anything else has no OS read rule.
 */
export function osReadRuleStatus(platform: string = process.platform): OsReadRuleStatus {
	if (platform === "darwin") {
		const s = runCommandSandboxStatus();
		return s.applied ? { active: true } : { active: false, reason: s.reason };
	}
	if (platform === "linux" || platform === "android") {
		if (securityEnvSnapshot().values.EIGHT_SEATBELT === "0")
			return { active: false, reason: "EIGHT_SEATBELT=0 turns every OS rule off" };
		const s = landlockStatus(platform);
		return s.active ? { active: true } : { active: false, reason: s.reason };
	}
	return { active: false, reason: `no OS read rule on ${platform}` };
}

const READ_RULE_WAYS_OUT = `To run commands without it, unset ${OS_READ_BOUNDARY_FLAG}, or set ${OS_READ_BOUNDARY_FLAG}=auto to use the rule where it works and run with a notice where it does not (phones whose kernel lacks Landlock).`;

/**
 * EIGHT_OS_READ_BOUNDARY=1 asked for the OS rule: when it cannot be applied, the command is not
 * run. The message goes into the tool result (and the TUI footer through the unsandboxed
 * listeners), and says how to get out.
 */
export function osReadRefusal(
	status: () => OsReadRuleStatus = () => osReadRuleStatus(),
): string | undefined {
	if (osReadBoundaryMode() !== "on") return undefined;
	const s = status();
	if (s.active) return undefined;
	notifyReadRuleOff(s.reason, true);
	return `[PERMISSION DENIED] Not run: ${OS_READ_BOUNDARY_FLAG}=1 asks for the OS read rule, and it cannot be applied here: ${s.reason}. ${READ_RULE_WAYS_OUT}`;
}

let readNoticeGiven = false;

/** Test hook: let the next "auto" notice show again. */
export function _resetReadNotice(): void {
	readNoticeGiven = false;
}

/**
 * EIGHT_OS_READ_BOUNDARY=auto on a host where the rule cannot be applied: the command runs, and
 * the first tool result of the session says so. Undefined every other time.
 */
export function osReadNotice(
	status: () => OsReadRuleStatus = () => osReadRuleStatus(),
): string | undefined {
	if (osReadBoundaryMode() !== "auto" || readNoticeGiven) return undefined;
	const s = status();
	if (s.active) return undefined;
	readNoticeGiven = true;
	notifyReadRuleOff(s.reason, false);
	return `[notice] The OS read rule is not active here (${s.reason}), so commands run with the text checks only (${OS_READ_BOUNDARY_FLAG}=auto). This notice is shown once per session.`;
}

/** The TUI footer hears about it through the same listeners as an unsandboxed run. */
function notifyReadRuleOff(reason: string, required: boolean): void {
	for (const l of listeners) {
		try {
			l({ applied: false, reason: `OS read rule off: ${reason}`, required });
		} catch {}
	}
}

// ============================================
// Linux bubblewrap (pure argv)
// ============================================

/** Room for rootBinds in one command line: the kernel takes 128 KiB for the whole `sh -c` argument. */
const ROOT_BINDS_MAX_CHARS = 48 * 1024;

/** Every folder above a path, outermost first, without "/". */
function foldersAbove(p: string): string[] {
	const out: string[] = [];
	for (let d = path.dirname(p); d !== path.dirname(d); d = path.dirname(d)) out.unshift(d);
	return out;
}

/** False when the folder that holds it is another user's and closed to this one. */
function movable(folder: string): boolean {
	const holder = path.dirname(folder);
	try {
		if (fs.statSync(holder).uid !== process.getuid?.()) fs.accessSync(holder, fs.constants.W_OK);
		return true;
	} catch {
		return false;
	}
}

/**
 * The folders above each data root and private file are mounted on themselves, writable inside as
 * before: a mount cannot be renamed, so a command cannot take the data away with a folder above it
 * (8gi-ops#499), or a private file out from under its cover (#206). A root is a mount too.
 *
 * Each data root read-only, then what was in it writable again. A path that does not exist cannot
 * be bound, so the folder it would appear in is what holds: hooks.yaml, extensions/ or any other
 * protected name can be neither created nor moved into place, and no empty stand-in is made that a
 * loader could take for a real file. A missing root is made first (an empty folder, 0700).
 *
 * Not opened again: the protected paths, links (what they lead to outside the root is not under
 * this bind), and a half-written `.tmp` file, which 8gent may be about to rename onto a protected
 * name. bind-try: an entry 8gent removes before bwrap starts must not fail the command.
 */
function rootBinds(p: ProtectedPaths, elsewhere: readonly string[]): string[] {
	const guarded = new Set([...p.files, ...p.dirs]);
	const roots = [...new Set((p.dataRoots ?? []).map(realpathLoose))].filter((r) => r !== "/");
	const args: string[] = [];
	let room = ROOT_BINDS_MAX_CHARS;
	const kept = [...(p.heldFiles ?? []), ...elsewhere].map(realpathLoose);
	const pinned = [...new Set([...kept, ...roots].flatMap(foldersAbove))]
		.filter((d) => !roots.includes(d) && movable(d))
		.sort((a, b) => a.length - b.length);
	const rootOf = (d: string) =>
		roots.filter((r) => d.startsWith(`${r}${path.sep}`)).sort((a, b) => b.length - a.length)[0];
	// Each after the root it is in and before the roots below it, which must cover it.
	const pin = (root?: string) => {
		for (const d of pinned) if (rootOf(d) === root) args.push("--dev-bind", d, d);
	};
	pin();
	// Outer first, so a data root inside another one is made read-only after it was opened again.
	for (const root of roots.sort((a, b) => a.length - b.length)) {
		let entries: fs.Dirent[] = [];
		try {
			fs.mkdirSync(root, { recursive: true, mode: 0o700 });
			entries = fs.readdirSync(root, { withFileTypes: true });
		} catch {}
		if (!fs.existsSync(root)) continue;
		args.push("--ro-bind", root, root);
		// Folders first: past the limit the rest stays read-only.
		for (const e of [
			...entries.filter((e) => e.isDirectory()),
			...entries.filter((e) => e.isFile() && !e.name.includes(".tmp")),
		]) {
			const at = path.join(root, e.name);
			if (guarded.has(at)) continue;
			room -= 2 * at.length + 24;
			if (room < 0) break;
			args.push("--bind-try", at, at);
		}
		pin(root);
	}
	return args;
}

/**
 * bwrap argv that keeps the whole filesystem as it is, makes the data roots
 * read-only (rootBinds) and re-mounts each protected path that exists read-only.
 * A protected folder outside every root (a moved EIGHT_ME_DIR) is made first,
 * so it is always bound. The read-denied dirs (keys/) are created (0700) too and
 * then covered by an empty tmpfs so the command cannot read the key (#4132).
 *
 * The running program, its launcher and package are bound too (#82).
 * The terminal sessions' folder is made and covered the same way: a read-only bind does not
 * stop a connection to the socket in it, and a folder that is not there cannot be connected to.
 * The person's own tmux and screen folders (#181) are covered too. Only tmux's is made first: its
 * parent is always there, while a screen folder made by us could lock out other users' screens.
 * A saved-chat file (runs.jsonl, #159) is created empty (0600) and covered by /dev/null:
 * a tmpfs mounts only on a folder, and a folder of that name would break its writer.
 */
export function buildBwrapArgs(
	p: ProtectedPaths = commandBoundaryPaths(),
	/** False only on a host that gives bwrap a mount namespace but not a PID one. */
	pidNamespace = true,
): string[] {
	const covered = [...new Set([...neverReadDirs(p), ...termDataDirs(p)])];
	for (const d of covered) {
		try {
			fs.mkdirSync(d, { recursive: true, mode: 0o700 });
		} catch {}
	}
	for (const d of p.sessionDirs ?? []) {
		try {
			if (path.basename(d).startsWith("tmux-")) fs.mkdirSync(d, { mode: 0o700 });
		} catch {}
		covered.push(d);
	}
	const elsewhere = p.dirs.filter(
		(d) =>
			!(p.sessionDirs ?? []).includes(d) &&
			!(p.dataRoots ?? []).some((r) => d.startsWith(`${r}${path.sep}`)),
	);
	if (p.dataRoots) {
		for (const d of elsewhere) {
			try {
				fs.mkdirSync(d, { recursive: true, mode: 0o700 });
			} catch {}
		}
	}
	// Before the binds are listed: a chat file is made on the disk, not inside the read-only root.
	for (const f of p.savedChatFiles ?? []) {
		try {
			fs.mkdirSync(path.dirname(f), { recursive: true, mode: 0o700 });
			fs.writeFileSync(f, "", { flag: "wx", mode: 0o600 });
		} catch {}
	}
	// Its own PID namespace and a fresh /proc (8SO on PR 71, #72): without them a command
	// running as the daemon's user opens /proc/<daemon pid>/root/<data>/keys/ and reads
	// past the tmpfs below, and a setsid double fork outlives the command. With them,
	// no outside process is visible, and every process the command started dies when
	// it exits (the namespace's init goes, the kernel ends the rest).
	// --die-with-parent is what makes the init go (#120): bwrap's init holds the command's
	// stdout and stderr and waits for every child, so without it `x >/dev/null 2>&1 &`
	// kept run_command blocked until x ended or the timeout fired.
	const args = pidNamespace
		? ["--unshare-pid", "--die-with-parent", "--dev-bind", "/", "/", "--proc", "/proc"]
		: ["--dev-bind", "/", "/"];
	args.push(...rootBinds(p, elsewhere));
	// By real path: bwrap cannot mount on a link. A data root that is a link itself never gets
	// here (linkedDataFolder); a protected file or folder inside one can be a link, and so can a
	// program 8gent starts.
	const real = (paths: string[]) => new Set(paths.map(realpathLoose));
	const programs = [...(p.runtime?.files ?? []), ...(p.runtime?.dirs ?? [])];
	for (const target of real([...p.files, ...p.dirs, ...programs])) {
		if (fs.existsSync(target)) args.push("--ro-bind", target, target);
	}
	for (const d of real(covered)) {
		if (fs.existsSync(d)) args.push("--tmpfs", d);
	}
	// Servers outside the sandbox (#199): their folders empty, their sockets /dev/null. Only what
	// exists can be mounted on; the ssh key socket the person passed is put back after.
	const hides = p.routeHides ?? { dirs: [], files: [] };
	for (const d of new Set(hides.dirs.filter((x) => fs.existsSync(x)).map(realpathLoose)))
		args.push("--tmpfs", d);
	for (const f of new Set(hides.files.filter((x) => fs.existsSync(x)).map(realpathLoose)))
		args.push("--ro-bind", "/dev/null", f);
	for (const s of new Set((p.keepSockets ?? []).filter((x) => fs.existsSync(x)).map(realpathLoose)))
		args.push("--bind", s, s);
	// After the binds above, so this mount is the one the command sees.
	for (const f of real(p.savedChatFiles ?? [])) {
		if (fs.existsSync(f) && fs.statSync(f).isFile()) args.push("--ro-bind", "/dev/null", f);
	}
	return args;
}

// ============================================
// Wrapping
// ============================================

function shellQuote(s: string): string {
	return `'${s.replaceAll("'", `'\\''`)}'`;
}

const probeCache = new Map<string, boolean>();
function probe(file: string, args: string[]): boolean {
	const key = [file, ...args].join("\0");
	let ok = probeCache.get(key);
	if (ok === undefined) {
		try {
			ok = spawnSync(file, args, { stdio: "ignore", timeout: 5000 }).status === 0;
		} catch {
			ok = false;
		}
		probeCache.set(key, ok);
	}
	return ok;
}

/** True when sandbox-exec can apply a profile here (false inside another sandbox). */
export function canApplySeatbelt(): boolean {
	return (
		process.platform === "darwin" &&
		fs.existsSync(SANDBOX_EXEC) &&
		probe(SANDBOX_EXEC, ["-p", "(version 1)(allow default)", "/usr/bin/true"])
	);
}

function findBwrap(): string | undefined {
	for (const dir of (process.env.PATH ?? "").split(path.delimiter)) {
		if (!dir) continue;
		const candidate = path.join(dir, "bwrap");
		if (fs.existsSync(candidate)) return candidate;
	}
	return undefined;
}

export type RunCommandSandbox =
	/**
	 * `withoutPidNamespace`: bwrap applies, but this host refuses it a PID namespace, so
	 * commands run with the mount-only args (the protected paths still hold; /proc of
	 * the daemon and survivors of a command do not). Vessel work refuses such a host.
	 */
	| { applied: true; mechanism: "seatbelt" | "bwrap"; withoutPidNamespace?: true }
	| { applied: false; reason: string; required: boolean };

/**
 * bwrap on this host, from a probe of argument sets (8SO after PR 71): the full args with
 * a PID namespace and a fresh /proc first; where only a mount namespace is allowed, the
 * mount-only args, so ordinary commands keep their boundary instead of losing bwrap.
 */
export function linuxBwrapStatus(
	works: (args: string[]) => boolean,
):
	| { applied: true; mechanism: "bwrap"; withoutPidNamespace?: true }
	| { applied: false; reason: string } {
	if (works(buildBwrapArgs({ roots: [], files: [], dirs: [] }, true)))
		return { applied: true, mechanism: "bwrap" };
	if (works(buildBwrapArgs({ roots: [], files: [], dirs: [] }, false)))
		return { applied: true, mechanism: "bwrap", withoutPidNamespace: true };
	return { applied: false, reason: "bwrap cannot create a namespace here" };
}

/** The bwrap args for a status: the mount-only set where the host has no PID namespace for bwrap. */
export function bwrapArgsForStatus(
	status: { withoutPidNamespace?: true },
	p: ProtectedPaths = commandBoundaryPaths(),
): string[] {
	return buildBwrapArgs(p, status.withoutPidNamespace !== true);
}

const LINKED_FOLDER =
	" is a link, so a command could replace it and plant files that 8gent loads at its next start; make it a real folder (remove the link and move the folder it leads to into its place)";

/**
 * Which OS boundary run_command gets on this host, and why not when none. `required`: no command
 * may run without it, because EIGHT_SEATBELT=require says so or because a data folder is a link.
 */
export function runCommandSandboxStatus(): RunCommandSandbox {
	const status = sandboxStatusInner();
	if (status.applied) {
		const link = status.mechanism === "bwrap" ? linkedDataFolder() : undefined;
		if (link) return { applied: false, reason: `${link}${LINKED_FOLDER}`, required: true };
		return status;
	}
	return { ...status, required: securityEnvSnapshot().values.EIGHT_SEATBELT === "require" };
}

function sandboxStatusInner(): RunCommandSandbox | { applied: false; reason: string } {
	if (securityEnvSnapshot().values.EIGHT_SEATBELT === "0")
		return { applied: false, reason: "EIGHT_SEATBELT=0" };
	if (process.platform === "darwin") {
		if (!fs.existsSync(SANDBOX_EXEC)) return { applied: false, reason: "sandbox-exec missing" };
		if (!canApplySeatbelt())
			return {
				applied: false,
				reason: "host already sandboxes this process (sandbox-exec cannot nest)",
			};
		return { applied: true, mechanism: "seatbelt" };
	}
	if (process.platform === "linux") {
		const bwrap = findBwrap();
		if (!bwrap) return { applied: false, reason: "bwrap not installed" };
		return linuxBwrapStatus((args) => probe(bwrap, [...args, "/bin/true"]));
	}
	return { applied: false, reason: `no OS sandbox on ${process.platform}` };
}

// ============================================
// Unwrapped runs are never silent
// ============================================

type UnsandboxedListener = (status: Extract<RunCommandSandbox, { applied: false }>) => void;
const listeners = new Set<UnsandboxedListener>();
let warned = false;

/** Hook point for the TUI status line: called on every unwrapped run. Returns an unsubscribe. */
export function onRunCommandUnsandboxed(listener: UnsandboxedListener): () => void {
	listeners.add(listener);
	return () => listeners.delete(listener);
}

function auditPath(): string {
	const roots = protectedDataRoots();
	const dataDir = securityEnvSnapshot().values.EIGHT_DATA_DIR;
	const root = dataDir && path.isAbsolute(dataDir) ? dataDir : (roots[0] as string);
	return path.join(root, "audit", "run-command-sandbox.jsonl");
}

function reportUnsandboxed(
	status: Extract<RunCommandSandbox, { applied: false }>,
	command: string,
): void {
	if (!warned) {
		warned = true;
		const ignored = securityEnvSnapshot().ignored.length
			? ` (ignored from .env: ${securityEnvSnapshot().ignored.join(", ")})`
			: "";
		process.stderr.write(
			`[8gent] WARNING: run_command is NOT OS-sandboxed: ${status.reason}${ignored}. ` +
				"Writes to ~/.8gent startup code, secrets and records are stopped by text checks only. " +
				"Set EIGHT_SEATBELT=require to refuse unsandboxed commands.\n",
		);
	}
	try {
		const file = auditPath();
		fs.mkdirSync(path.dirname(file), { recursive: true });
		fs.appendFileSync(
			file,
			`${JSON.stringify({ ts: new Date().toISOString(), event: "run_command_unsandboxed", reason: status.reason, required: status.required, command: command.slice(0, 200) })}\n`,
		);
	} catch {}
	for (const l of listeners) {
		try {
			l(status);
		} catch {}
	}
}

/** Short form of a status reason for the TUI footer: the part before any "(...)". */
export function sandboxFooterReason(reason: string): string {
	// A footer word, not a sentence: the hint caps share the row (footer-clicks test).
	const CODES: [RegExp, string][] = [
		[/^EIGHT_SEATBELT=0/, "turned off"],
		[/sandbox-exec missing/, "no sandbox-exec"],
		[/already sandboxes/, "nested"],
		[/bwrap not installed/, "no bwrap"],
		[/bwrap cannot/, "no namespaces"],
		[/^no OS sandbox on /, "unsupported OS"],
		[/^OS read rule off/, "no read rule"],
		[/ is a link, /, "linked folder"],
	];
	for (const [re, code] of CODES) if (re.test(reason)) return code;
	const short = reason.split(" (")[0]?.trim() || reason;
	return short.length > 16 ? `${short.slice(0, 15)}…` : short;
}

/**
 * Callers check this before spawning: a refusal message when
 * EIGHT_SEATBELT=require and no OS boundary can be applied, or when a data folder is a link on
 * Linux, else undefined.
 */
export function runCommandSandboxRefusal(): string | undefined {
	const status = runCommandSandboxStatus();
	if (status.applied || !status.required) return undefined;
	if (status.reason.endsWith(LINKED_FOLDER))
		return `[PERMISSION DENIED] Not run: ${status.reason}.`;
	return `[PERMISSION DENIED] EIGHT_SEATBELT=require and run_command cannot be OS-sandboxed here: ${status.reason}`;
}

export class RunCommandSandboxRequired extends Error {}

let signingKeyEnsured = false;

/**
 * Create <data dir>/keys (0700) and state-hmac.key before the first command is
 * wrapped, so no command runs while the key is still absent and plantable
 * (#4132, 8SO). Once per process. A failure (for example a key path refused
 * as in-project) never blocks the command: signing reports it on use.
 */
function ensureSigningKey(): void {
	if (signingKeyEnsured) return;
	signingKeyEnsured = true;
	try {
		loadOrCreateKey();
	} catch {}
}

/**
 * Wrap a run_command so the kernel refuses writes to the protected set,
 * whatever the command text says. When no OS boundary can be applied the
 * command is returned unchanged and reported (stderr once, audit line,
 * listeners), or, under EIGHT_SEATBELT=require, refused with a throw.
 */
export function wrapRunCommand(
	command: string,
	read?: OsReadSpec,
	/** Where the command runs: its own unix sockets there may be connected to on macOS (#199). */
	where: { cwd?: string; project?: string } = {},
): string {
	ensureSigningKey();
	// EIGHT_OS_READ_BOUNDARY=1 and the rule cannot be applied: never run (callers return the
	// same message as the tool result first; this backstop covers background_start).
	const readRefusal = read ? osReadRefusal() : undefined;
	if (readRefusal) throw new RunCommandSandboxRequired(readRefusal);
	const status = runCommandSandboxStatus();
	if (!status.applied) {
		if (status.required) throw new RunCommandSandboxRequired(runCommandSandboxRefusal());
		reportUnsandboxed(status, command);
		// No write boundary here (no bwrap), but the read rule stands on its own (#4890 slice 2).
		// EIGHT_SEATBELT=0 turns every OS rule off, as on macOS.
		const readOnly = status.reason === "EIGHT_SEATBELT=0" ? undefined : linuxReadPrefix(read);
		if (readOnly) return [...readOnly, landlockShell(), "-c", command].map(shellQuote).join(" ");
		return command;
	}
	// The one-line reasons for the closed routes (#199), in front of the command on its own line.
	const line = `${refusalPrelude()}\n${command}`;
	if (status.mechanism === "seatbelt") {
		const p: ProtectedPaths = {
			...commandBoundaryPaths(),
			...macSockets([read?.root, where.project, where.cwd ?? process.cwd()]),
			keepSockets: keptSockets(false),
		};
		// The OS read boundary (#4890): only when the person turned it on and the caller said where.
		const profile = buildRunCommandProfile(p, read && osReadBoundaryOn() ? read : undefined);
		return `${SANDBOX_EXEC} -p ${shellQuote(profile)} /bin/sh -c ${shellQuote(line)}`;
	}
	const bwrap = findBwrap() as string;
	const readRule = linuxReadPrefix(read) ?? [];
	const p = { ...commandBoundaryPaths(), keepSockets: keptSockets(false) };
	return [bwrap, ...bwrapArgsForStatus(status, p), ...readRule, "/bin/sh", "-c", line]
		.map(shellQuote)
		.join(" ");
}

/**
 * The argv form of wrapRunCommand, for tools that spawn a binary with an args
 * array and no shell (the native git and gh tools, #3998). Returns the full argv
 * to spawn: sandbox-exec -p <profile> or bwrap <binds> in front of `bin args`,
 * never a shell. Git runs repository config (fsmonitor, hooks, aliases,
 * sshCommand), so the same kernel boundary applies. Same rules as
 * wrapRunCommand when no boundary applies: report, or throw under require.
 */
export function wrapRunCommandArgv(bin: string, args: readonly string[]): string[] {
	ensureSigningKey();
	const status = runCommandSandboxStatus();
	if (!status.applied) {
		if (status.required) throw new RunCommandSandboxRequired(runCommandSandboxRefusal());
		reportUnsandboxed(status, [bin, ...args].join(" "));
		return [bin, ...args];
	}
	// The git tools keep the ssh key socket (#199): they pass SSH_AUTH_SOCK on purpose.
	const p: ProtectedPaths = { ...commandBoundaryPaths(), keepSockets: keptSockets(true) };
	if (status.mechanism === "seatbelt") {
		const profile = buildRunCommandProfile({ ...p, ...macSockets([process.cwd()]) });
		return [SANDBOX_EXEC, "-p", profile, bin, ...args];
	}
	return [findBwrap() as string, ...bwrapArgsForStatus(status, p), bin, ...args];
}
