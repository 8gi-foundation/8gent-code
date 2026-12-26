/**
 * Gateway - WebSocket server for the daemon.
 *
 * Accepts connections from OS frontend, Telegram, Discord, etc.
 * Routes messages to the AgentPool, broadcasts agent events to clients.
 */

import { AsyncLocalStorage } from "node:async_hooks";
import { logAccess } from "../audit/index";
import type { LogAccessInput } from "../audit/types";
import { SessionManager, defaultSessionsDir } from "../eight/session-manager";
import { handleHarnessRoute } from "../harness/http";
import { runWithoutApprovalSurface } from "../permissions/index";
import {
	SPEAK_URL_RE,
	TableStore,
	handleTableAudioHttp,
	handleTableSpeakHttp,
	installTablePolicies,
} from "../table/index";
import { type AgentPool, KNOWN_CHANNELS } from "./agent-pool";
import { telegramBridgeHealth } from "./bridge-health";
import { channelApprovals, isBridgeSecret, parseTurn } from "./channel-approvals";
import { CLASSROOM_CHANNEL, classroomCreateRefusal, installClassroomPolicies } from "./classroom";
import { type CronJob, addJob, getJobs, removeJob } from "./cron";
import type {
	DispatchHub,
	DispatchLedger,
	DispatchRateLimiter,
	DispatchRouter,
	SurfaceRegistry,
	TokenVerifier,
} from "./dispatch";
import { type EventName, bus } from "./events";
import { type GoalManager, type GoalRpcOutbound, handleGoalRpc } from "./goal-rpc";
import { stripFileNote } from "./file-notes";
import { handleStageHttp } from "./huddle-stage";
import type { RoamAudit, RoamHost } from "./roam";
import { setRoamRuntime, startRoam } from "./roam-runtime";
import { DAEMON_CAPABILITIES, classifyInput, daemonCommands, gateInput } from "./input-gate";
import {
	handleLiveHttp,
	installLiveAnatomy,
	liveClose,
	liveMessage,
	liveOpen,
} from "./live-anatomy";
import {
	assertSafeBind,
	daemonProof,
	guardRequest,
	identifyTargetOk,
	isLoopbackHost,
	requireToken,
	resolveBindHost,
	sameToken,
} from "./origin-guard";
import {
	type ComputerWS,
	handleComputerClose,
	handleComputerMessage,
	handleComputerOpen,
} from "./routes/computer";
import {
	type DispatchWS,
	handleDispatchClose,
	handleDispatchMessage,
	handleDispatchOpen,
} from "./routes/dispatch";
import {
	type StoreWS,
	ensureServerToken,
	handleStoreClose,
	handleStoreMessage,
	handleStoreOpen,
} from "./routes/store/index";
import {
	ResumeSecrets,
	SHAREABLE_CHANNELS,
	type SharedPool,
	type SharedSessionInbound,
	type SharedSessionOutbound,
	type SharedStore,
	handleResume,
	handleSharedSession,
	isSharedSessionType,
	persistSession,
} from "./shared-sessions";
import { bindParticipant, handleTableFrame, isLoopbackAddress, isTableFrame } from "./table-routes";
import {
	type TimeTravelInbound,
	type TimeTravelOutbound,
	handleTimeTravel,
} from "./timetravel-verbs";
import { ownerEvent, wakeRouter } from "./wake-wiring";

export interface GatewayConfig {
	port: number;
	authToken: string | null; // null = no auth required
	/**
	 * The operator token from <dataDir>/daemon.token, used when authToken is not set. It is
	 * the HMAC key for the identity proof (#4829) and proves a loopback socket may attach the
	 * Telegram home session (#4834). When authToken is set it plays both roles instead.
	 */
	operatorToken?: string | null;
	pool: AgentPool;
	/** Optional dispatch deps. When omitted, /dispatch route returns 503. */
	dispatch?: {
		registry: SurfaceRegistry;
		router: DispatchRouter;
		ledger: DispatchLedger;
		rateLimiter: DispatchRateLimiter;
		verifier: TokenVerifier;
		hub: DispatchHub;
	};
	/** Optional goal-loop manager. When omitted, goal.* RPCs return an error. */
	goal?: GoalManager;
	/** The GET /health body, when set (a founder cell: tenant slug and mode only, 8gi-ops#95). */
	health?: () => Record<string, unknown>;
}

interface ClientState {
	id: string;
	channel: string; // "os", "telegram", "discord", "api", "computer"
	sessionId: string | null;
	authenticated: boolean;
	/** Proved it is the Telegram approval bridge (#3621): only it answers approvals. */
	approvalBridge?: boolean;
	/** Proved the operator token (#4834): may attach the Telegram home session. */
	operator?: boolean;
	/** When the bridge declared this socket's session the Telegram home session (#4834). */
	homeAt?: number;
	/** A paired phone on the roam listener (#143): a viewer, never a prompt sender. */
	roam?: boolean;
	/** It has named a channel other than the terminal's, so it never gets synced notes (#148). */
	notTerminal?: boolean;
	/** Marks a connection upgraded on the /computer route. */
	isComputerRoute?: boolean;
	/** Marks a connection upgraded on the /dispatch route. */
	isDispatchRoute?: boolean;
	/** Marks a connection upgraded on the /store route. */
	isStoreRoute?: boolean;
	/** Table channels this connection is subscribed to (message:appended fan-out). */
	subscribedChannels: Set<string>;
	/** The participant this connection acts as for Table ("human:<handle>"). Pinned
	 *  once via bindParticipant(); never reassigned on the same connection. */
	participantId?: string;
	/** Peer address captured at open, for the Table per-frame loopback guard (F1). */
	remoteAddress?: string;
	/** Times of this connection's restores from disk, for the rate limit (#3929). */
	restores?: number[];
}

type InboundMessage =
	| { type: "auth"; token: string; participantId?: string }
	/** The daemon proves it holds the secret before a client sends its token (#4829). */
	| { type: "identify"; nonce: string; target?: string }
	/** The bridge says the session on this socket is where the Telegram conversation lives (#4834). */
	| { type: "home:declare" }
	/** persist: true saves the session after every turn (#3929), so it can be resumed later. */
	| { type: "session:create"; channel: string; persist?: boolean }
	| { type: "session:resume"; sessionId: string; channel?: string; resumeSecret?: string }
	| { type: "session:compact"; sessionId: string }
	| { type: "session:destroy"; sessionId: string }
	/** `turn` counts only from the registered approval bridge (#3621). */
	/** `stayLocal`: the text goes only to a model on this computer, or nowhere (#141). */
	| { type: "prompt"; text: string; turn?: unknown; messageId?: string; stayLocal?: boolean }
	/** Which model this socket's session will really use, and whether it runs here (#141). */
	| { type: "session:where" }
	| { type: "approvals:register"; secret: string }
	| { type: "sessions:list" }
	| { type: "cron:list" }
	| { type: "cron:add"; job: unknown }
	| { type: "cron:remove"; jobId: string }
	| { type: "health" }
	| {
			type: "approval:response";
			requestId: string;
			approved: boolean;
			scope?: "chat";
			/** The surface could not show the card: closes it as undelivered, not declined. */
			undelivered?: boolean;
			/** Telegram id of who pressed, for the audit log. */
			approver?: string;
	  }
	| { type: "ping" }
	| TimeTravelInbound
	| SharedSessionInbound;

type OutboundMessage =
	| { type: "auth:ok" }
	| { type: "auth:fail" }
	| {
			type: "session:created";
			sessionId: string;
			resumeSecret?: string;
			/** Effective policy scope and tool list, so a client can fail closed (#3939). */
			scope?: string;
			tools?: string[];
			/** Daemon capabilities, e.g. "input-gate": clients may gate slash sending on it. */
			capabilities?: string[];
			/** Slash names the daemon's input gate accepts; prefer over any local copy. */
			commands?: string[];
	  }
	| { type: "identify:ok"; proof: string }
	| {
			type: "session:where";
			sessionId: string | null;
			onDevice: boolean;
			/** The conversation stays on this computer: its text is not saved or sent elsewhere (#201). */
			held?: boolean;
			provider?: string;
			model?: string;
	  }
	| { type: "session:resumed"; sessionId: string; capabilities?: string[]; commands?: string[] }
	| { type: "sessions:list"; sessions: unknown[] }
	| { type: "cron:list"; jobs: unknown[] }
	| { type: "cron:added"; jobId: string }
	| { type: "cron:removed"; jobId: string }
	| { type: "health"; data: unknown }
	| { type: "event"; event: EventName; payload: unknown }
	| { type: "error"; message: string }
	| { type: "pong" }
	| { type: "approval:resolved"; requestId: string; ok: boolean; reason?: string }
	| { type: "approvals:registered"; ok: boolean }
	| TimeTravelOutbound
	| SharedSessionOutbound;

const clients = new Map<any, ClientState>();
let nextClientId = 0;

/**
 * Shared Table store, constructed lazily on first table frame. Opens the
 * bun:sqlite DB at ~/.8gent/table/table.db and the signed Table ledger. Policies
 * are installed once at gateway boot (installTablePolicies() in startGateway).
 */
let tableStore: TableStore | null = null;
function getTableStore(): TableStore {
	if (!tableStore) tableStore = new TableStore();
	return tableStore;
}

/** Fan-out a Table frame to every connection subscribed to `channelId`. */
function broadcastToChannel(channelId: string, frame: unknown): void {
	for (const [ws, s] of clients) {
		if (!s.authenticated) continue;
		if (s.subscribedChannels.has(channelId)) {
			try {
				ws.send(JSON.stringify(frame));
			} catch {
				// client disconnected
			}
		}
	}
}

/**
 * The session store shared with the TUI (~/.8gent/sessions, SessionManager's
 * format). Lazy, so a daemon that never shares a session never creates it.
 */
let sessionStore: { dir: string; store: SessionManager } | null = null;
function getSessionStore(): SharedStore {
	// The same directory the TUI uses (SessionManager's default, which honours
	// EIGHT_DATA_DIR). Resolved per call: it can differ between test files.
	const dir = defaultSessionsDir();
	if (sessionStore?.dir !== dir) sessionStore = { dir, store: new SessionManager(dir) };
	return sessionStore.store as unknown as SharedStore;
}

/**
 * Sessions whose store file this daemon may write (#3929): restored from it,
 * or shared when no file existed. See SharedSessionDeps.persistable.
 */
const persistable = new Set<string>();

/** Resume secrets for remote session:resume (#3929). */
const resumeSecrets = new ResumeSecrets();

/** Most restores from disk one connection may make per minute. */
const RESTORES_PER_MINUTE = 5;
function allowRestore(state: ClientState): boolean {
	const now = Date.now();
	state.restores = (state.restores ?? []).filter((t) => now - t < 60_000);
	if (state.restores.length >= RESTORES_PER_MINUTE) return false;
	state.restores.push(now);
	return true;
}

/** Connections bound to a session (shared sessions, #3929). */
function clientsOn(sessionId: string, except?: unknown): number {
	let n = 0;
	for (const [ws, s] of clients) {
		if (ws !== except && s.sessionId === sessionId && !s.isComputerRoute) n++;
	}
	return n;
}

/**
 * The Telegram home session (#4834): the session the proven approval bridge declared
 * with `home:declare` (the bridge can hold two Telegram sessions: the adapter's carries
 * the conversation). Never from any other client's claim. The latest declaration wins.
 */
function homeSessionId(): string | null {
	let best: ClientState | null = null;
	for (const s of clients.values()) {
		if (!s.approvalBridge || s.channel !== "telegram" || !s.sessionId || !s.homeAt) continue;
		if (!best || s.homeAt >= (best.homeAt ?? 0)) best = s;
	}
	return best?.sessionId ?? null;
}

/** Show the other clients on a session what this one sent (#3929). */
/** A line that controls the Mac's own roam listener: its text and its answer stay on the Mac (#143). */
const ROAM_COMMAND = /^\s*\/roam(\s|$)/i;

function echoPrompt(from: unknown, sessionId: string, text: string, channel: string): void {
	const payload = { sessionId, text, channel };
	for (const [ws, s] of clients) {
		if (ws === from || s.isComputerRoute || !s.authenticated || s.sessionId !== sessionId) continue;
		if (s.roam) {
			// A phone gets the reduced view, and never sees the Mac's own /roam commands.
			const view = ROAM_COMMAND.test(text) ? null : roamView("user:message", payload);
			if (view !== null) send(ws, { type: "event", event: "user:message", payload: view });
			continue;
		}
		send(ws, { type: "event", event: "user:message", payload });
	}
}

function generateSessionId(): string {
	return `s_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

function send(ws: any, msg: OutboundMessage): void {
	try {
		ws.send(JSON.stringify(msg));
	} catch {
		// Client disconnected
	}
}

/**
 * Which channel started the turn an event belongs to (#4834). The Telegram session can be
 * joined by the TUI, and the bridge must post only replies to Telegram's own turns, so every
 * turn-output event carries `origin`. Taken from the turn's own async context; failing that,
 * from the one turn in flight on the session; ambiguous means null, and the bridge drops it.
 */
/** Largest prompt text the gateway accepts, in bytes. */
const PROMPT_MAX_BYTES = 64 * 1024;
/** Longest messageId the gateway accepts, in characters. */
const MESSAGE_ID_MAX = 128;

const turnContext = new AsyncLocalStorage<{ origin: string }>();
const inflightTurns = new Map<string, Map<number, string>>();
let turnSeq = 0;

function beginTurn(sessionId: string, origin: string): number {
	const id = ++turnSeq;
	const m = inflightTurns.get(sessionId) ?? new Map<number, string>();
	m.set(id, origin);
	inflightTurns.set(sessionId, m);
	return id;
}

function endTurn(sessionId: string, id: number): void {
	const m = inflightTurns.get(sessionId);
	m?.delete(id);
	if (m && m.size === 0) inflightTurns.delete(sessionId);
}

function turnOriginFor(sessionId: string): string | null {
	const ctx = turnContext.getStore();
	if (ctx) return ctx.origin;
	const m = inflightTurns.get(sessionId);
	return m && m.size === 1 ? ([...m.values()][0] ?? null) : null;
}

const TURN_OUTPUT_EVENTS = new Set<string>([
	"tool:start",
	"tool:result",
	"agent:thinking",
	"agent:stream",
	"agent:error",
]);

function tagOrigin(sessionId: string, event: string, payload: unknown): unknown {
	const p = payload as { reason?: unknown } | null;
	const turnOutput =
		TURN_OUTPUT_EVENTS.has(event) || (event === "session:end" && p?.reason === "turn-complete");
	if (!turnOutput || !payload || typeof payload !== "object") return payload;
	return { ...(payload as object), origin: turnOriginFor(sessionId) };
}

const ROAM_EVENTS = new Set<string>(["agent:stream", "user:message", "session:end", "agent:error"]);

/**
 * What a phone is shown of an event (#143): only fields the page uses. Provider error text can
 * carry paths or key fragments and a stream chunk can carry audio, so neither is forwarded raw.
 * Null drops the event (a notice meant for the Mac's own terminal).
 */
export function roamView(event: string, payload: unknown): unknown | null {
	const p = (payload && typeof payload === "object" ? payload : {}) as Record<string, unknown>;
	if (p.local === true) return null;
	if (event === "agent:stream") return { sessionId: p.sessionId, chunk: p.chunk, final: p.final };
	if (event === "agent:error") {
		return { sessionId: p.sessionId, error: "Your Mac hit a problem on that turn." };
	}
	if (event === "user:message") return { sessionId: p.sessionId, text: p.text };
	return { sessionId: p.sessionId, reason: p.reason };
}

/**
 * How a roam socket sees sessions (#143). It reuses the shared-session handler with the
 * restrictions of a viewer: live sessions only, no restore from disk, no persist mark, no
 * home alias, no resume secret, and the channel is the daemon's own word "roam", never the client's.
 */
export function makeRoamHost(pool: AgentPool): RoamHost {
	return {
		opened(ws, _send, _label, address) {
			clients.set(ws, {
				id: `r_${nextClientId++}`,
				channel: "roam",
				sessionId: null,
				authenticated: true,
				roam: true,
				subscribedChannels: new Set<string>(),
				remoteAddress: address,
			});
		},
		frame(ws, frame) {
			const state = clients.get(ws);
			if (!state?.roam) return { type: "error", message: "not a roam socket" };
			if (frame.type === "session:attach" && !pool.hasSession(String(frame.sessionId))) {
				return { type: "error", message: "session not found" };
			}
			const { reply, bind } = handleSharedSession(frame as unknown as SharedSessionInbound, {
				pool: pool as unknown as SharedPool,
				store: getSessionStore(),
				boundSessionId: state.sessionId,
				clientsOn: (id) => clientsOn(id),
				persistable: new Set<string>(),
				allowRestore: () => false,
				operator: false,
				homeSessionId: null,
			});
			if (bind !== undefined) state.sessionId = bind;
			// A file note (#79) sits in a user message in the history, and names Mac paths and other
			// sessions' ids. A phone gets the person's own words only; the Mac-side attach is unchanged.
			if (reply.type === "session:attached") {
				const transcript = reply.transcript.flatMap((m) => {
					if (m.role !== "user") return [m];
					const text = stripFileNote(m.content);
					return text === null ? [] : [{ ...m, content: text }];
				});
				return { ...reply, transcript };
			}
			return reply;
		},
		closed(ws) {
			clients.delete(ws);
		},
	};
}

/**
 * May a session this connection creates, forks or restores read synced notes (#148)? Only the
 * terminal on this computer: a loopback connection that is not the Telegram bridge and has never
 * named another channel. Asking for "tui" afterwards does not undo that.
 */
function maySyncedNotes(state: ClientState, channel?: string): boolean {
	if (channel !== undefined && channel !== "tui") state.notTerminal = true;
	return !state.notTerminal && !state.approvalBridge && isLoopbackAddress(state.remoteAddress);
}

function broadcastToSession(sessionId: string, event: EventName, payload: unknown): void {
	payload = tagOrigin(sessionId, event, payload);
	for (const [ws, state] of clients) {
		// Computer-route clients use the v1.1 protocol envelope; the legacy v1.0
		// broadcast skips them so they only see the typed StreamEvent stream.
		if (state.isComputerRoute) continue;
		// Approval traffic names commands and carries live ids: the bridge only.
		if (event.startsWith("approval:") && !state.approvalBridge) continue;
		// A roam viewer sees the conversation, never tool calls or their results (#143).
		if (state.roam && !ROAM_EVENTS.has(event)) continue;
		if (state.sessionId === sessionId && state.authenticated) {
			if (state.roam) {
				const view = roamView(event, payload);
				if (view !== null) send(ws, { type: "event", event, payload: view });
				continue;
			}
			send(ws, { type: "event", event, payload });
		}
	}
}

/** Where each running gateway really listens, for the identity check (#4829). */
const ownEndpoints = new WeakMap<GatewayConfig, { port: number; host: string }>();

/** A request-scoped throw (#5031) is an error frame to that client, never the end of the daemon. */
function handleMessage(ws: any, config: GatewayConfig, raw: string): void {
	try {
		dispatchMessage(ws, config, raw);
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err);
		console.warn(`[gateway] frame handler threw: ${message}`);
		try {
			send(ws, { type: "error", message });
		} catch {
			// client disconnected
		}
	}
}

function dispatchMessage(ws: any, config: GatewayConfig, raw: string): void {
	const state = clients.get(ws);
	if (!state) return;

	let msg: InboundMessage;
	try {
		msg = JSON.parse(raw);
	} catch {
		send(ws, { type: "error", message: "invalid JSON" });
		return;
	}
	// Only a plain object with a string type is a frame; null, numbers, strings, arrays are not.
	if (
		typeof msg !== "object" ||
		msg === null ||
		Array.isArray(msg) ||
		typeof (msg as { type?: unknown }).type !== "string"
	) {
		send(ws, { type: "error", message: "bad frame" });
		return;
	}

	// Identity proof (#4829): answered before auth, because the client must see it
	// before it sends a token. HMAC(secret, domain + nonce): reveals nothing of the secret.
	if (msg.type === "identify") {
		const secret = config.authToken ?? config.operatorToken ?? null;
		if (!secret) {
			send(ws, { type: "error", message: "this daemon has no identity secret" });
		} else if (typeof msg.nonce !== "string" || !/^[0-9a-f]{32,128}$/.test(msg.nonce)) {
			send(ws, { type: "error", message: "identify needs a hex nonce of 32 to 128 characters" });
		} else if (
			!ownEndpoints.has(config) ||
			!identifyTargetOk(
				msg.target,
				ownEndpoints.get(config)?.port ?? -1,
				ownEndpoints.get(config)?.host ?? "",
				isLoopbackAddress(state.remoteAddress),
			)
		) {
			// Dialled for another address: a relay, or a client that is talking to something else.
			send(ws, { type: "error", message: "identify target is not this daemon" });
		} else {
			send(ws, {
				type: "identify:ok",
				proof: daemonProof(secret, msg.nonce, msg.target as string),
			});
		}
		return;
	}

	// Auth check
	if (config.authToken && !state.authenticated) {
		if (msg.type === "auth") {
			if (sameToken(msg.token, config.authToken)) {
				// F2: bind + PIN the Table participant to a verified human identity
				// BEFORE authenticating. A bad/agent/duplicate declaration fails auth,
				// so one connection can never post as arbitrary different participants.
				if (msg.participantId) {
					const r = bindParticipant(state, msg.participantId);
					if (!r.ok) {
						send(ws, { type: "error", message: `participant rejected: ${r.error}` });
						send(ws, { type: "auth:fail" });
						return;
					}
				}
				state.authenticated = true;
				state.operator = true; // the configured token is the operator token
				send(ws, { type: "auth:ok" });
			} else {
				send(ws, { type: "auth:fail" });
			}
			return;
		}
		send(ws, { type: "error", message: "not authenticated" });
		return;
	}

	// goal.* RPC interception. Fire-and-forget; handler emits responses
	// via the ws.send callback. Returns true if handled.
	if (typeof (msg as any).type === "string" && (msg as any).type.startsWith("goal.")) {
		if (!config.goal) {
			send(ws, { type: "error", message: "goal-loop manager not configured" });
			return;
		}
		const sendGoal = (out: GoalRpcOutbound) => {
			try {
				ws.send(JSON.stringify(out));
			} catch {
				// client disconnected
			}
		};
		void handleGoalRpc(msg, { manager: config.goal, send: sendGoal });
		return;
	}

	// Table channel:* / message:* frame interception (contract §3). Delegated to
	// table-routes.ts, backed by the shared @8gent/table store. Untrusted channel
	// text never reaches a shell tool - the @mention flow hands it to the agent
	// as a data envelope and the only agent write is the ToolG8-gated post tool.
	if (isTableFrame((msg as { type?: unknown }).type)) {
		handleTableFrame(
			{
				store: getTableStore(),
				pool: config.pool,
				broadcast: broadcastToChannel,
				sendRaw: (frame) => {
					try {
						ws.send(JSON.stringify(frame));
					} catch {
						// client disconnected
					}
				},
				state,
			},
			msg as unknown as Record<string, unknown>,
		);
		return;
	}

	const pool = config.pool;

	// Shared sessions (#3929): list, attach, detach, abort. Loopback-only on
	// every frame, like Table, whatever the listener's bind.
	if (isSharedSessionType((msg as { type?: unknown }).type)) {
		if (!isLoopbackAddress(state.remoteAddress)) {
			send(ws, { type: "error", message: "shared sessions are loopback-only" });
			return;
		}
		const { reply, bind, surface } = handleSharedSession(msg as SharedSessionInbound, {
			pool: pool as unknown as SharedPool,
			store: getSessionStore(),
			boundSessionId: state.sessionId,
			clientsOn: (id) => clientsOn(id),
			persistable,
			allowRestore: () => allowRestore(state),
			operator: state.operator === true,
			homeSessionId: homeSessionId(),
			syncedNotes: maySyncedNotes(state, (msg as { channel?: string }).channel),
		});
		if (bind !== undefined) state.sessionId = bind;
		if (surface) state.channel = surface;
		send(
			ws,
			reply.type === "session:attached"
				? { ...reply, resumeSecret: resumeSecrets.issue(reply.sessionId) }
				: reply,
		);
		return;
	}

	switch (msg.type) {
		case "ping":
			send(ws, { type: "pong" });
			break;

		case "auth": {
			// Reached only in no-auth mode (the guarded auth handler above returns
			// early when config.authToken is set). A loopback client may declare its
			// Table participant without a token, but F2 still applies: only a
			// "human:<handle>" id, pinned once. A bad/agent/re-bind attempt is refused
			// so one connection cannot switch identity between posts.
			if (msg.participantId) {
				const r = bindParticipant(state, msg.participantId);
				if (!r.ok) {
					send(ws, { type: "error", message: `participant rejected: ${r.error}` });
					send(ws, { type: "auth:fail" });
					return;
				}
			}
			// No-auth mode answers auth:ok to anything (it always has); only the operator
			// flag carries meaning, and only the exact operator token sets it (#4834).
			if (config.operatorToken && sameToken(msg.token, config.operatorToken)) state.operator = true;
			send(ws, { type: "auth:ok" });
			break;
		}

		case "session:create": {
			// classroom (#3939) runs on untrusted web text: authenticated loopback only.
			if (msg.channel === CLASSROOM_CHANNEL) {
				const refusal = classroomCreateRefusal({
					loopback: isLoopbackAddress(state.remoteAddress),
					authenticated: state.authenticated,
				});
				if (refusal) {
					send(ws, { type: "error", message: refusal });
					break;
				}
			}
			// An unknown channel string is refused, never defaulted into a wider scope.
			if (msg.channel && !(KNOWN_CHANNELS as readonly string[]).includes(msg.channel)) {
				send(ws, {
					type: "error",
					message: `unknown channel: ${String(msg.channel).slice(0, 40)}`,
				});
				break;
			}
			const sessionId = generateSessionId();
			state.sessionId = sessionId;
			state.channel = msg.channel || "api";
			// The session is ready before it is announced: what the client sends next waits on its
			// own socket and reaches this session, in order. The first build takes about 0.1 s.
			const notes = maySyncedNotes(state, state.channel) ? { syncedNotes: true } : undefined;
			try {
				pool.createSession(sessionId, state.channel, notes);
			} catch (err) {
				// A refused create leaves no session.
				state.sessionId = null;
				throw err;
			}
			// Opt-in save after every turn, so a panel-only chat can be resumed
			// later, also after a daemon restart (#3929). Shareable channels only.
			if (msg.persist === true && SHAREABLE_CHANNELS.has(state.channel)) persistable.add(sessionId);

			send(ws, {
				type: "session:created",
				sessionId,
				resumeSecret: resumeSecrets.issue(sessionId),
				capabilities: [...DAEMON_CAPABILITIES],
				commands: daemonCommands(),
				...(state.channel === CLASSROOM_CHANNEL
					? { scope: CLASSROOM_CHANNEL, tools: [] as string[] }
					: {}),
			});
			bus.emit("session:start", { sessionId, channel: state.channel });
			break;
		}

		case "session:resume": {
			// A resume on a fresh socket would otherwise default to "api" (#3538).
			// session:create already takes the channel from the client.
			const channel = msg.channel || state.channel;
			// Shared-session rules (#3929): private channels stay private, a saved
			// session is restored with its history, never recreated empty.
			const { reply, bind, surface } = handleResume(msg.sessionId, {
				pool: pool as unknown as SharedPool,
				store: getSessionStore(),
				boundSessionId: state.sessionId,
				clientsOn: (id) => clientsOn(id, ws),
				persistable,
				allowRestore: () => allowRestore(state),
				isBridge: state.approvalBridge === true,
				loopback: isLoopbackAddress(state.remoteAddress),
				channel,
				syncedNotes: maySyncedNotes(state, msg.channel),
				resumeSecretOk: resumeSecrets.matches(msg.sessionId, msg.resumeSecret),
			});
			if (reply.type === "error") {
				send(ws, reply);
				break;
			}
			state.sessionId = bind ?? state.sessionId;
			state.channel = surface ?? channel;
			bus.emit("session:start", {
				sessionId: msg.sessionId,
				channel: state.channel,
			});
			send(
				ws,
				reply.type === "session:resumed"
					? {
							...reply,
							resumeSecret: resumeSecrets.issue(msg.sessionId),
							capabilities: [...DAEMON_CAPABILITIES],
							commands: daemonCommands(),
						}
					: reply,
			);
			break;
		}

		case "session:compact": {
			if (msg.sessionId) {
				bus.emit("agent:thinking", { sessionId: msg.sessionId });
			}
			break;
		}

		case "session:destroy": {
			if (msg.sessionId) {
				// Only the session this connection is on (#3929).
				if (msg.sessionId !== state.sessionId) {
					send(ws, { type: "error", message: "can only end the session you are on" });
					break;
				}
				// The Telegram home session is the bridge's to end: a TUI bound to it can only leave (#4834).
				if (msg.sessionId === homeSessionId() && !state.approvalBridge) {
					state.sessionId = null;
					break;
				}
				// Others are still on it: this client leaves, the session goes on.
				if (clientsOn(msg.sessionId, ws) > 0) {
					state.sessionId = null;
					break;
				}
				persistable.delete(msg.sessionId);
				resumeSecrets.forget(msg.sessionId);
				// Only the bridge's own socket may cancel its live prompt.
				if (state.approvalBridge) channelApprovals.endSession(msg.sessionId);
				pool.destroySession(msg.sessionId);
				bus.emit("session:end", {
					sessionId: msg.sessionId,
					reason: "client-destroy",
				});
				for (const [, s] of clients) {
					if (s.sessionId === msg.sessionId) s.sessionId = null;
				}
			}
			break;
		}

		case "session:where": {
			const at = state.sessionId ? pool.sessionRunsOn(state.sessionId) : null;
			send(ws, {
				type: "session:where",
				sessionId: state.sessionId,
				// No session yet, or none found: unknown, and unknown is not here.
				onDevice: at?.onDevice === true,
				...(at ? { provider: at.provider, model: at.model, held: at.held } : {}),
			});
			break;
		}

		case "prompt": {
			if (!state.sessionId) {
				send(ws, { type: "error", message: "no active session" });
				return;
			}

			// Queuing is on by default, so bound what one prompt can put in memory:
			// text must be a string, and a string of at most PROMPT_MAX_BYTES.
			if (typeof msg.text !== "string") {
				send(ws, { type: "error", message: "prompt text must be a string" });
				return;
			}
			if (Buffer.byteLength(msg.text) > PROMPT_MAX_BYTES) {
				send(ws, {
					type: "error",
					message: `prompt too large (limit ${PROMPT_MAX_BYTES} bytes); send it in smaller parts`,
				});
				return;
			}
			if (typeof msg.messageId === "string" && msg.messageId.length > MESSAGE_ID_MAX) {
				send(ws, {
					type: "error",
					message: `messageId too long (limit ${MESSAGE_ID_MAX} characters)`,
				});
				return;
			}

			// Route the message to the agent via the pool
			// This runs async - events will be broadcast as the agent works
			const sid = state.sessionId;
			// Only the bridge's own socket can make a turn ask for approval; a
			// client that merely resumed the session cannot.
			const turn = state.approvalBridge ? parseTurn(msg.turn) : undefined;
			if (typeof msg.text === "string") echoPrompt(ws, sid, msg.text, state.channel);
			// The owner's prompt wakes the router first: a background turn yields to it (#4868).
			if (state.channel === "tui" || state.channel === "telegram")
				void wakeRouter()?.submit(ownerEvent(sid, state.channel));
			// A turn for a TUI or a Day8 player runs here with no card to show: anything that
			// needs a yes is refused, never auto-approved or sent to a terminal (#4829, #5203).
			// A bridge turn binds its own approver.
			const noCardChannels = ["tui", "day8"];
			const noCard =
				noCardChannels.includes(state.channel) ||
				noCardChannels.includes(pool.getSessionInfo(sid)?.channel ?? "");
			const origin = state.channel;
			const inTurn = <T>(fn: () => T): T => turnContext.run({ origin }, fn);
			const runModelTurn = (): void => {
				const turnId = beginTurn(sid, origin);
				const run = () =>
					inTurn(() =>
						pool.chat(sid, msg.text, turn, {
							messageId: typeof msg.messageId === "string" ? msg.messageId : undefined,
							...(msg.stayLocal ? { stayLocal: true } : {}),
						}),
					);
				(noCard ? runWithoutApprovalSurface(run) : run())
					.then((_response) => {
						// Final response - signal session:end for this turn
						inTurn(() => bus.emit("session:end", { sessionId: sid, reason: "turn-complete" }));
					})
					.catch((err) => {
						inTurn(() =>
							bus.emit("agent:error", {
								sessionId: sid,
								error: err instanceof Error ? err.message : String(err),
							}),
						);
					})
					.finally(() => {
						endTurn(sid, turnId);
						// Shareable sessions are saved after every turn so the TUI and a
						// later session:attach can resume them (#3929).
						persistSession(pool as unknown as SharedPool, getSessionStore, sid, persistable);
					});
			};
			// Every channel's text passes the deterministic gate before the model (#4530).
			// classifyInput runs on every line, synchronously; only a slash line takes the async handler.
			if (classifyInput(msg.text, { sessionId: sid, channel: state.channel }).kind === "pass") {
				runModelTurn();
				break;
			}
			const agent = pool.getAgent(sid);
			const info = pool.getSessionInfo(sid);
			void gateInput(msg.text, {
				sessionId: sid,
				channel: state.channel,
				// /roam controls a listener: only a loopback client may run it (#143).
				local: isLoopbackAddress(state.remoteAddress),
				model: agent?.getModel?.(),
				runtime: agent?.getRuntime?.(),
				messageCount: info?.messageCount,
				busy: info?.busy,
			}).then((r) => {
				if (!r.handled) return runModelTurn();
				inTurn(() => {
					bus.emit("agent:stream", {
						sessionId: sid,
						chunk: r.text ?? "",
						final: true,
						// The answer to /roam (the pairing code, the phones and their addresses) is the Mac's alone.
						...(ROAM_COMMAND.test(msg.text) ? { local: true } : {}),
						...(r.audio ? { audio: r.audio } : {}),
					});
					bus.emit("session:end", { sessionId: sid, reason: "turn-complete" });
				});
			});
			break;
		}

		case "sessions:list": {
			// Classroom sessions are private to their creator: not even listed (#3939).
			send(ws, {
				type: "sessions:list",
				// Neither classroom sessions (private to their creator) nor Telegram ones: the home
				// session's id must not be handed to a socket that asks (#4834).
				sessions: pool
					.getActiveSessions()
					.filter((s) => s.channel !== CLASSROOM_CHANNEL && s.channel !== "telegram"),
			});
			break;
		}

		case "cron:list": {
			send(ws, { type: "cron:list", jobs: getJobs() });
			break;
		}

		case "cron:add": {
			const job = msg.job as CronJob;
			if (!job || !job.id || !job.name) {
				send(ws, {
					type: "error",
					message: "invalid cron job: requires id, name, expression, type, payload",
				});
				break;
			}
			addJob(job);
			send(ws, { type: "cron:added", jobId: job.id });
			break;
		}

		case "cron:remove": {
			const removed = removeJob(msg.jobId);
			if (removed) {
				send(ws, { type: "cron:removed", jobId: msg.jobId });
			} else {
				send(ws, { type: "error", message: `cron job ${msg.jobId} not found` });
			}
			break;
		}

		case "timetravel:list":
		case "timetravel:rewind":
		case "timetravel:fork": {
			// Session time-travel verbs (#2757 step 2): list checkpoints,
			// rewind the live agent, or fork a new session from a checkpoint.
			const out = handleTimeTravel(msg, {
				pool,
				activeSessionId: state.sessionId,
				channel: state.channel,
				syncedNotes: maySyncedNotes(
					state,
					msg.type === "timetravel:fork" ? msg.channel : undefined,
				),
			});
			if (out.type === "timetravel:forked") {
				// Bind this client to the fork so its next prompt continues there.
				state.sessionId = out.sessionId;
				bus.emit("session:start", {
					sessionId: out.sessionId,
					channel: state.channel,
				});
			}
			send(ws, out);
			break;
		}

		case "home:declare": {
			if (!state.approvalBridge) {
				send(ws, { type: "error", message: "not-bridge" });
				break;
			}
			if (!state.sessionId || state.channel !== "telegram") {
				send(ws, { type: "error", message: "no telegram session on this socket" });
				break;
			}
			state.homeAt = Date.now();
			break;
		}

		case "approvals:register": {
			state.approvalBridge = isBridgeSecret(msg.secret);
			if (!state.approvalBridge)
				console.warn(`[gateway] client ${state.id} failed approval-bridge registration`);
			send(ws, { type: "approvals:registered", ok: state.approvalBridge });
			break;
		}

		case "approval:response": {
			// Resolve the waiting prompt. This used to re-emit approval:required,
			// so every press drew a second card and resolved nothing (#3621).
			if (!state.approvalBridge) {
				console.warn(`[gateway] refused approval:response from non-bridge client ${state.id}`);
				send(ws, {
					type: "approval:resolved",
					requestId: String(msg.requestId),
					ok: false,
					reason: "not-bridge",
				});
				break;
			}
			const decision = msg.undelivered
				? "undelivered"
				: !msg.approved
					? "deny"
					: msg.scope === "chat"
						? "allow_chat"
						: "approve";
			const result = channelApprovals.respond(
				state.sessionId,
				String(msg.requestId),
				decision,
				typeof msg.approver === "string" ? msg.approver : null,
			);
			send(ws, { type: "approval:resolved", requestId: String(msg.requestId), ...result });
			break;
		}

		case "health": {
			send(ws, {
				type: "health",
				data: {
					status: "ok",
					sessions: pool.size,
					uptime: process.uptime(),
					cronJobs: getJobs().length,
				},
			});
			break;
		}

		default:
			send(ws, { type: "error", message: "unknown message type" });
	}
}

/**
 * Subscribe the gateway to all bus events and broadcast to relevant sessions.
 * Once per process: the listeners use the module-level client map, so a
 * second startGateway (a restart, or a second test file) would otherwise
 * deliver every event twice - two approval cards for one prompt.
 */
let busSubscribed = false;
function subscribeToBus(): void {
	if (busSubscribed) return;
	busSubscribed = true;
	const events: EventName[] = [
		"tool:start",
		"tool:result",
		"agent:thinking",
		"agent:stream",
		"agent:error",
		"memory:saved",
		"approval:required",
		"approval:closed",
		"session:start",
		"session:end",
	];
	for (const event of events) {
		bus.on(event, (payload: any) => {
			if (payload.sessionId) {
				broadcastToSession(payload.sessionId, event, payload);
			}
		});
	}
}

async function handleAuditAccess(req: Request, config: GatewayConfig): Promise<Response> {
	if (config.authToken) {
		const provided = req.headers.get("authorization")?.replace(/^Bearer\s+/i, "");
		if (provided !== config.authToken) {
			return Response.json({ error: "unauthorized" }, { status: 401 });
		}
	}
	let body: Partial<LogAccessInput>;
	try {
		body = (await req.json()) as Partial<LogAccessInput>;
	} catch {
		return Response.json({ error: "invalid JSON" }, { status: 400 });
	}
	const { actor, actorKind, targetTable, targetId, operation, reason, sessionId } = body;
	if (!actor || !actorKind || !targetTable || !targetId || !operation || !reason) {
		return Response.json({ error: "missing required field" }, { status: 400 });
	}
	try {
		const id = logAccess({
			actor,
			actorKind,
			targetTable,
			targetId,
			operation,
			reason,
			sessionId: sessionId ?? null,
		});
		return Response.json({ id }, { status: 201 });
	} catch (err) {
		return Response.json({ error: (err as Error).message }, { status: 400 });
	}
}

export function startGateway(config: GatewayConfig): ReturnType<typeof Bun.serve> {
	subscribeToBus();
	// The live anatomy page's event log (#4190).
	installLiveAnatomy(bus, config.authToken);
	// An attached session is never evicted from under its clients (#3929).
	config.pool.setInUse?.((id) => clientsOn(id) > 0);

	// Install the Table deny-by-default policy set once (idempotent). Table
	// agents bind under the "__table__" scope; these rules block
	// run_command/network/write_file and explicitly allow only channel_post.
	installTablePolicies();
	installClassroomPolicies();

	// Roam (#143) is off unless EIGHT_ROAM=1 or the Mac user types /roam on.
	const roamAudit: RoamAudit = (e) => {
		try {
			// Metadata only: who, from where, what kind of frame, which session. Never text.
			logAccess({
				actor: `roam:${e.label}`,
				actorKind: "human",
				targetTable: "roam",
				targetId: e.source || "-",
				operation: "read",
				reason: e.detail ? `${e.action} ${e.detail}` : e.action,
				sessionId: e.sessionId ?? null,
			});
		} catch {
			// an audit failure must not take the daemon down
		}
	};
	setRoamRuntime({
		host: makeRoamHost(config.pool),
		audit: roamAudit,
		hasToken: Boolean(config.authToken || config.operatorToken),
		// local: true keeps the notice (and the pairing code in it) off any phone on the session.
		notify: (sessionId, text) => {
			const notice = { sessionId, chunk: text, final: true, local: true };
			bus.emit("agent:stream", notice);
		},
	});
	if (process.env.EIGHT_ROAM === "1") {
		const r = startRoam();
		if (!r.ok) console.warn(`[gateway] roam stays off: ${r.detail ?? r.reason}`);
	}

	// Loopback unless DAEMON_HOSTNAME says otherwise, and never a wider bind
	// without a token. The /computer route and Table frames keep their own
	// per-surface loopback checks on top of this.
	const hostname = resolveBindHost();
	assertSafeBind(hostname, config.authToken);

	const server = Bun.serve({
		port: config.port,
		hostname,
		fetch(req, server) {
			// Before any route or upgrade: refuse web pages that are not ours
			// (cross-site WebSocket hijack) and foreign Host headers (DNS rebinding).
			const refused = guardRequest(req, hostname, config.port);
			if (refused) return refused;

			const url = new URL(req.url);

			// With a token configured, the routes that reach a model or a tool must
			// present it at connect time. The root socket, /store and /live/ws keep
			// their own first-frame token check; /health and /audit/access are unchanged.
			if (
				url.pathname === "/computer" ||
				url.pathname === "/dispatch" ||
				url.pathname === "/ops/agent-pool/status" ||
				url.pathname.startsWith("/harness") ||
				SPEAK_URL_RE.test(url.pathname)
			) {
				const denied = requireToken(req, config.authToken);
				if (denied) return denied;
			}

			// Tag computer-route upgrades so the websocket open handler can branch.
			if (url.pathname === "/computer") {
				const peer = (
					server as unknown as {
						requestIP?: (r: Request) => { address?: string } | null;
					}
				).requestIP?.(req);
				const ip = peer?.address ?? "";
				const loopback = ip === "127.0.0.1" || ip === "::1" || ip === "::ffff:127.0.0.1";
				if (!loopback) {
					return new Response("forbidden: computer channel is loopback-only in v0", {
						status: 403,
					});
				}
				// Bun's upgrade typings vary across versions; cast the data option.
				if (
					(server.upgrade as (r: Request, opts?: any) => boolean)(req, {
						data: { route: "computer" },
					})
				) {
					return undefined;
				}
				return new Response("WebSocket upgrade required", { status: 426 });
			}

			// /store route - JSON-RPC 2.0 over WS for session/kg/fs cross-host sharing.
			if (url.pathname === "/store") {
				// Eagerly create the token so first-time clients can pull it
				// from `~/.8gent/server.token`.
				ensureServerToken();
				if (
					(server.upgrade as (r: Request, opts?: any) => boolean)(req, {
						data: { route: "store" },
					})
				) {
					return undefined;
				}
				return new Response("WebSocket upgrade required", { status: 426 });
			}

			// /dispatch route - cross-surface remote dispatch.
			if (url.pathname === "/dispatch") {
				if (!config.dispatch) {
					return new Response("dispatch protocol not configured", { status: 503 });
				}
				if (
					(server.upgrade as (r: Request, opts?: any) => boolean)(req, {
						data: { route: "dispatch" },
					})
				) {
					return undefined;
				}
				return new Response("WebSocket upgrade required", { status: 426 });
			}

			// The live anatomy page (#4190) answers loopback peers only, whatever
			// the daemon binds to (8SO, message 5844). /live/ws asks for the daemon
			// token in its first frame when one is set.
			const livePeer = isLoopbackAddress(
				(
					server as unknown as {
						requestIP?: (r: Request) => { address?: string } | null;
					}
				).requestIP?.(req)?.address ?? "",
			);
			if (url.pathname === "/live/ws") {
				if (!livePeer) {
					return new Response("forbidden: the live view is loopback-only", { status: 403 });
				}
				if (
					(server.upgrade as (r: Request, opts?: any) => boolean)(req, {
						data: { route: "live" },
					})
				) {
					return undefined;
				}
				return new Response("WebSocket upgrade required", { status: 426 });
			}

			if (server.upgrade(req)) return undefined;

			// GET /live and its pinned Mermaid copy (#4190).
			{
				const live = handleLiveHttp(req, url, livePeer);
				if (live) return live;
			}

			// The huddle STAGE and its assets (spec section 8): the loopback page a
			// Flow desktop pane points a WKWebView at once and never navigates
			// again, plus that huddle's rendered slides and synthesised narration.
			// Anchored to /huddle/<id>/{stage,slides,audio}, so it can never shadow
			// a control endpoint; anything else falls straight through.
			{
				const staged = handleStageHttp(url, `ws://127.0.0.1:${server.port}`);
				if (staged) return staged;
			}

			// A persisted Table message's narration wav, e.g. one attached after
			// the fact via message:attachAudio (table-routes.ts). Anchored to
			// /table/audio/<messageId>/<file>, the exact string both the DB's
			// audio_url column and the relay's proxy route use - never shadows a
			// control endpoint, falls straight through for anything else.
			{
				const tableAudio = handleTableAudioHttp(url);
				if (tableAudio) return tableAudio;
			}

			// Health check endpoint
			if (url.pathname === "/health") {
				if (config.health) return Response.json(config.health());
				const telegram = telegramBridgeHealth();
				return Response.json({
					status: "ok",
					sessions: config.pool.size,
					uptime: process.uptime(),
					capabilities: [...DAEMON_CAPABILITIES],
					commands: daemonCommands(),
					...(telegram ? { telegram } : {}),
				});
			}

			// Per-channel pool status for the ops dashboard.
			if (url.pathname === "/ops/agent-pool/status") {
				return Response.json(config.pool.getStatus());
			}

			// Meta-harness surface (part of #2797): GET /harnesses,
			// POST /harness/run, GET /harness/tasks (SSE). Local-first:
			// the default backend is 8gent-local. Returns null for
			// non-harness paths so everything below stays untouched.
			const harnessResponse = handleHarnessRoute(req, url);
			if (harnessResponse) return harnessResponse;

			// Access audit log endpoint (DPIA G7). POST-only, metadata only.
			if (url.pathname === "/audit/access" && req.method === "POST") {
				return handleAuditAccess(req, config);
			}

			// On-demand Table message narration (2026-08-21 correction: real-time
			// synthesis + immediate playback only, NEVER persisted - see
			// message-speak.ts's header for why this replaced the earlier
			// per-message audio_url-for-everything direction). POST-only, matches
			// its own messageId inside the handler; falls through (null) for
			// everything else, same optional-handler contract as the huddle stage
			// and table-audio handlers above.
			if (req.method === "POST" && SPEAK_URL_RE.test(url.pathname)) {
				// handleTableSpeakHttp's null case (path/method mismatch) cannot occur
				// past this guard - both check the same SPEAK_URL_RE/"POST" - but its
				// signature stays Promise<Response | null> so it composes with the
				// other optional handlers above; map that impossible null to a 404
				// here so this branch's return type is the plain Promise<Response>
				// Bun.serve's fetch signature requires.
				return handleTableSpeakHttp(req, url, getTableStore()).then(
					(r) => r ?? Response.json({ error: "message not found" }, { status: 404 }),
				);
			}

			return new Response(`Eight Daemon - ws://localhost:${config.port}`, {
				status: 200,
			});
		},
		websocket: {
			open(ws) {
				const id = `c_${nextClientId++}`;
				const data = (ws as unknown as { data?: { route?: string } }).data;
				// The live page is a viewer, never a session client (#4190).
				if (data?.route === "live") return liveOpen(ws);
				const isComputer = data?.route === "computer";
				const isDispatch = data?.route === "dispatch";
				const isStore = data?.route === "store";
				const state: ClientState = {
					id,
					channel: isComputer ? "computer" : isDispatch ? "dispatch" : isStore ? "store" : "api",
					sessionId: null,
					authenticated: !config.authToken,
					isComputerRoute: isComputer,
					isDispatchRoute: isDispatch,
					isStoreRoute: isStore,
					subscribedChannels: new Set<string>(),
					// Captured for the Table per-frame loopback guard (F1). Empty when
					// unavailable, which isLoopbackAddress() treats as non-loopback.
					remoteAddress: (ws as unknown as { remoteAddress?: string }).remoteAddress,
				};
				clients.set(ws, state);
				const tag = isComputer
					? " (computer)"
					: isDispatch
						? " (dispatch)"
						: isStore
							? " (store)"
							: "";
				console.log(`[gateway] client ${id} connected${tag}`);
				if (isComputer) {
					handleComputerOpen(ws as unknown as ComputerWS, config.pool, state);
				} else if (isDispatch) {
					handleDispatchOpen(ws as unknown as DispatchWS);
				} else if (isStore) {
					handleStoreOpen(ws as unknown as StoreWS);
				}
			},
			message(ws, raw) {
				const state = clients.get(ws);
				const text = typeof raw === "string" ? raw : new TextDecoder().decode(raw);
				if ((ws as unknown as { data?: { route?: string } }).data?.route === "live") {
					return liveMessage(ws, text);
				}
				if (state?.isComputerRoute) {
					handleComputerMessage(ws as unknown as ComputerWS, config.pool, state, text);
					return;
				}
				if (state?.isDispatchRoute && config.dispatch) {
					handleDispatchMessage(
						ws as unknown as DispatchWS,
						{ pool: config.pool, ...config.dispatch },
						text,
					);
					return;
				}
				if (state?.isStoreRoute) {
					handleStoreMessage(ws as unknown as StoreWS, text).catch((err) => {
						console.warn("[store-route] handler error:", err);
					});
					return;
				}
				handleMessage(ws, config, text);
			},
			close(ws) {
				if ((ws as unknown as { data?: { route?: string } }).data?.route === "live") {
					return liveClose(ws);
				}
				const state = clients.get(ws);
				if (state) {
					console.log(`[gateway] client ${state.id} disconnected`);
					if (state.isComputerRoute) {
						handleComputerClose(config.pool, state);
					} else if (state.isDispatchRoute && config.dispatch) {
						handleDispatchClose(ws as unknown as DispatchWS, {
							pool: config.pool,
							...config.dispatch,
						});
					} else if (state.isStoreRoute) {
						handleStoreClose(ws as unknown as StoreWS);
					} else if (state.sessionId) {
						// A classroom session dies with the socket that made it (#3939).
						if (state.channel === CLASSROOM_CHANNEL) {
							config.pool.destroySession(state.sessionId);
							persistable.delete(state.sessionId);
							resumeSecrets.forget(state.sessionId);
						}
						if (state.approvalBridge) channelApprovals.endSession(state.sessionId);
						// A shared session goes on for the clients still on it (#3929):
						// only the last one leaving ends it for listeners.
						if (clientsOn(state.sessionId, ws) === 0) {
							bus.emit("session:end", {
								sessionId: state.sessionId,
								reason: "client-disconnect",
							});
						}
					}
				}
				clients.delete(ws);
			},
		},
	});

	console.log(
		`[gateway] bind=${hostname} port=${config.port} auth=${config.authToken ? "on" : "off"}${
			isLoopbackHost(hostname) ? "" : " (non-loopback, token required)"
		}`,
	);
	console.log(`[gateway] WebSocket server listening on ws://${hostname}:${config.port}`);
	console.log(`[gateway] computer channel: ws://${hostname}:${config.port}/computer`);
	if (config.dispatch) {
		console.log(`[gateway] dispatch protocol: ws://${hostname}:${config.port}/dispatch`);
	}
	console.log(`[gateway] store route: ws://${hostname}:${config.port}/store`);
	ownEndpoints.set(config, { port: server.port as number, host: hostname });
	return server;
}
