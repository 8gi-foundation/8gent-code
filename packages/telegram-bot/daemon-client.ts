/**
 * @8gent/telegram-bot - Daemon Client
 *
 * Thin WebSocket wrapper around the daemon Gateway protocol. Handles auth,
 * session create/resume, prompt dispatch, and event subscription with
 * automatic reconnect.
 *
 * Used by the production telegram-bridge to drive multi-step tasks against
 * the AgentPool. Stand-alone tests can swap the underlying socket for a
 * fake implementation by passing `socketFactory`.
 */

import { TurnOrigins } from "./turn-origins";

export type DaemonEventName =
	| "tool:start"
	| "tool:result"
	| "agent:thinking"
	| "agent:stream"
	| "agent:error"
	| "memory:saved"
	| "approval:required"
	| "approval:closed"
	| "approval:resolved"
	| "session:start"
	| "session:end";

export interface DaemonEvent<P = unknown> {
	event: DaemonEventName;
	payload: P;
}

export interface DaemonClientConfig {
	url: string;
	authToken?: string;
	channel?: string;
	reconnectDelayMs?: number;
	/** How long one connection may take until the daemon has given it a session. Then it is dropped. */
	connectTimeoutMs?: number;
	pingIntervalMs?: number;
	socketFactory?: (url: string) => WebSocketLike;
	/** Register this socket as the approval bridge (#3621). Never logged. */
	approvalSecret?: string;
	/**
	 * This socket's session is where the Telegram conversation lives: tell the daemon so a TUI
	 * with the operator token can join it (#4834). Only honoured from the registered bridge.
	 */
	home?: boolean;
}

export interface WebSocketLike {
	readyState: number;
	send(data: string): void;
	close(): void;
	/** End it now, without waiting for the other side (not in every socket). */
	terminate?(): void;
	onopen: ((ev?: unknown) => void) | null;
	onclose: ((ev?: unknown) => void) | null;
	onerror: ((ev?: unknown) => void) | null;
	onmessage: ((ev: { data: string | ArrayBuffer }) => void) | null;
}

const OPEN = 1;
const CLOSED = 3;

type Listener<E extends DaemonEventName> = (payload: EventPayloads[E]) => void;

export interface EventPayloads {
	"tool:start": { sessionId: string; tool: string; input: unknown };
	"tool:result": { sessionId: string; tool: string; output: unknown; durationMs: number };
	"agent:thinking": { sessionId: string };
	"agent:stream": { sessionId: string; chunk: string; final?: boolean };
	"agent:error": { sessionId: string; error: string };
	"memory:saved": { sessionId: string; key: string };
	"approval:required": { sessionId: string; tool: string; input: unknown; requestId: string };
	"approval:closed": { sessionId: string; requestId: string; outcome: "expired" | "replaced" };
	/** The daemon's verdict on an answer this socket sent (not a bus event). */
	"approval:resolved": { requestId: string; ok: boolean; reason?: string };
	"session:start": { sessionId: string; channel: string };
	"session:end": { sessionId: string; reason: string };
}

/** How long an unanswered "which model?" waits before it counts as "could not check" (#202). */
const WHERE_TIMEOUT_MS = 1_500;
/** After silence, the next questions about the same voice note are answered at once. */
const WHERE_SILENT_MS = 5_000;

/** `here`: the model runs on this computer. `held`: the conversation stays here. Null: could not check. */
export type Where = { here: boolean; held: boolean } | null;

/**
 * Asks the daemon where the session on this socket really runs (#141). The daemon is the only one
 * that knows: its config file, its own environment and a model it picked at start all count.
 * No answer, a dropped socket or a daemon too old to know the question all mean "could not check",
 * and nobody sends a voice note on that.
 */
export class WhereAsk {
	private waiting: Array<(at: Where) => void> = [];
	private silentUntil = 0;

	ask(send: (frame: object) => boolean, timeoutMs: number = WHERE_TIMEOUT_MS): Promise<Where> {
		if (Date.now() < this.silentUntil) return Promise.resolve(null);
		return new Promise((resolve) => {
			const timer = setTimeout(() => {
				this.silentUntil = Date.now() + WHERE_SILENT_MS;
				this.settle(null);
			}, timeoutMs);
			this.waiting.push((at) => {
				clearTimeout(timer);
				resolve(at);
			});
			if (!send({ type: "session:where" })) this.settle(null);
		});
	}

	/** Every question in flight gets this answer: they were all about the one session. */
	settle(at: Where): void {
		for (const done of this.waiting.splice(0)) done(at);
	}

	/** Take a frame from the daemon. An older daemon answers with an error, which is its answer. */
	hear(msg: { type?: unknown; [k: string]: unknown }, sessionId: string | null): void {
		if (msg.type === "error" && msg.message === "unknown message type") this.settle(null);
		if (msg.type !== "session:where") return;
		this.silentUntil = 0;
		this.settle(
			sessionId && msg.sessionId === sessionId
				? { here: msg.onDevice === true, held: msg.held !== false }
				: null,
		);
	}
}

/** What a person reads when the daemon could not start a session, so their message went nowhere. */
export const NO_SESSION_LINE =
	"I could not start a session just now. Please send that again in a minute.";

export class DaemonClient {
	private config: Required<
		Pick<
			DaemonClientConfig,
			"url" | "channel" | "reconnectDelayMs" | "connectTimeoutMs" | "pingIntervalMs"
		>
	> &
		DaemonClientConfig;
	private ws: WebSocketLike | null = null;
	private sessionId: string | null = null;
	/** Whose turn each reply belongs to: replies to a TUI turn never reach the adapter (#4834). */
	private origins = new TurnOrigins();
	private where = new WhereAsk();
	private pingTimer: ReturnType<typeof setInterval> | null = null;
	private listeners = new Map<DaemonEventName, Set<Listener<DaemonEventName>>>();
	private connectResolvers: Array<() => void> = [];
	private connectRejectors: Array<(err: Error) => void> = [];
	private connecting = false;
	private closed = false;
	private limitTimer: ReturnType<typeof setTimeout> | undefined;
	private redialTimer: ReturnType<typeof setTimeout> | undefined;

	constructor(config: DaemonClientConfig) {
		this.config = {
			url: config.url,
			authToken: config.authToken,
			channel: config.channel ?? "telegram",
			reconnectDelayMs: config.reconnectDelayMs ?? 5000,
			connectTimeoutMs: config.connectTimeoutMs ?? 20_000,
			pingIntervalMs: config.pingIntervalMs ?? 10 * 60 * 1000,
			socketFactory: config.socketFactory,
			approvalSecret: config.approvalSecret,
			home: config.home,
		};
	}

	/**
	 * Open the WebSocket and create (or resume) a session. Resolves once session:created or
	 * session:resumed arrives, also when that takes more than one connection. Rejects when the
	 * daemon says no, when a connection fails, and when close() is called first.
	 */
	connect(): Promise<void> {
		const open = this.ws?.readyState === OPEN;
		if (open && this.sessionId && !this.connecting) return Promise.resolve();
		return new Promise<void>((resolve, reject) => {
			this.connectResolvers.push(resolve);
			this.connectRejectors.push(reject);
			// An open socket with no session yet is waiting for the one resetSession() asked for.
			if (!this.connecting && !open) this.openSocket();
		});
	}

	private openSocket(): void {
		clearTimeout(this.redialTimer);
		this.drop(); // Never two connections: one that is still closing is let go here.
		this.connecting = true;
		const factory = this.config.socketFactory ?? defaultSocketFactory;
		const ws = factory(this.config.url);
		this.ws = ws;
		/** What a connection we let go still says is not heard. */
		const current = () => this.ws === ws;
		// A server may take the connection and then never answer: do not wait for it for ever.
		this.limitTimer = setTimeout(() => {
			if (!current()) return;
			console.warn(
				`[daemon-client] no session after ${this.config.connectTimeoutMs} ms, trying again on a new connection`,
			);
			this.redial();
		}, this.config.connectTimeoutMs);

		ws.onopen = () => {
			if (!current()) return;
			if (this.config.authToken) {
				this.send({ type: "auth", token: this.config.authToken });
			}
			if (this.config.approvalSecret) {
				this.send({ type: "approvals:register", secret: this.config.approvalSecret });
			}
			// Reconnect: resume the session we already own rather than leaking a
			// new never-evicted agent and dropping the conversation (#3538).
			if (this.sessionId) {
				this.send({
					type: "session:resume",
					sessionId: this.sessionId,
					channel: this.config.channel,
				});
			} else {
				this.send({ type: "session:create", channel: this.config.channel });
			}
		};

		ws.onmessage = (ev) => {
			if (!current()) return;
			const raw = typeof ev.data === "string" ? ev.data : new TextDecoder().decode(ev.data);
			let msg: { type: string; [k: string]: unknown };
			try {
				msg = JSON.parse(raw);
			} catch {
				return;
			}
			this.handleMessage(msg);
		};

		ws.onerror = () => {
			if (current()) this.failConnect(new Error("daemon-client: socket error"));
		};

		ws.onclose = () => {
			if (current()) this.redial();
		};
	}

	/** Let the present connection go. The session id stays, so the next one resumes it. */
	private drop(): void {
		clearTimeout(this.limitTimer);
		this.stopPing();
		this.where.settle(null);
		this.connecting = false;
		const ws = this.ws;
		this.ws = null;
		if (!ws || ws.readyState === CLOSED) return;
		try {
			if (ws.terminate) ws.terminate();
			else ws.close();
		} catch {
			// It was already going.
		}
	}

	/** Let it go, and try again after the usual wait. */
	private redial(): void {
		this.drop();
		clearTimeout(this.redialTimer);
		if (this.closed) return;
		this.redialTimer = setTimeout(() => this.openSocket(), this.config.reconnectDelayMs);
	}

	private handleMessage(msg: { type: string; [k: string]: unknown }): void {
		switch (msg.type) {
			case "session:created":
			case "session:resumed":
				this.sessionId = String(msg.sessionId);
				this.origins.reset();
				this.origins.setCapabilities(msg.capabilities);
				if (this.config.home) this.send({ type: "home:declare" });
				this.connecting = false;
				clearTimeout(this.limitTimer);
				this.startPing();
				this.resolveConnect();
				break;
			case "auth:ok":
				break;
			case "auth:fail":
				this.failConnect(new Error("daemon-client: auth failed"));
				break;
			case "event": {
				const event = msg.event as DaemonEventName;
				const payload = msg.payload as EventPayloads[DaemonEventName];
				if (!this.origins.deliver(event, payload, this.config.channel ?? "telegram")) break;
				this.dispatch(event, payload);
				break;
			}
			case "approval:resolved":
				this.dispatch("approval:resolved", msg as unknown as EventPayloads["approval:resolved"]);
				break;
			case "session:where":
			case "error":
				this.where.hear(msg, this.sessionId);
				// Said while it connects, it is the daemon's no to the session we asked for. Pass it on;
				// the limit then ends this connection. (An older daemon does not know every frame.)
				if (this.connecting && msg.type === "error" && msg.message !== "unknown message type")
					this.failConnect(new Error(`daemon-client: ${msg.message}`));
				// The last create was refused, so this message went nowhere: say so, and ask again.
				else if (msg.type === "error" && msg.message === "no active session") {
					this.dispatch("agent:error", { sessionId: "", error: NO_SESSION_LINE });
					this.send({ type: "session:create", channel: this.config.channel });
				}
				break;
			case "pong":
				break;
		}
	}

	/** Where this session's next turn really runs, asked of the daemon (#141). */
	whereNow(): Promise<Where> {
		return this.where.ask((frame) => this.send(frame));
	}

	/** Who started the next turn and where; the daemon trusts it only from the bridge. */
	turn: { chatId: string; operator: boolean } | null = null;

	/** Send a prompt to the current session. `stayLocal`: to a model on this computer or nowhere (#141). */
	sendPrompt(text: string, stayLocal = false): void {
		this.origins.own();
		this.send({
			type: "prompt",
			text,
			...(this.turn ? { turn: this.turn } : {}),
			...(stayLocal ? { stayLocal: true } : {}),
		});
	}

	/** Force a fresh session (e.g. on cancel / new task). */
	resetSession(): void {
		// Destroy the old agent first: telegram sessions are never evicted, so
		// an abandoned one would live until the daemon restarts (#3538).
		if (this.sessionId) this.send({ type: "session:destroy", sessionId: this.sessionId });
		this.sessionId = null;
		this.send({ type: "session:create", channel: this.config.channel });
	}

	/** Send an approval response back to the daemon. */
	respondApproval(
		requestId: string,
		approved: boolean,
		opts: { scope?: "chat"; undelivered?: boolean; approver?: string } = {},
	): void {
		this.send({ type: "approval:response", requestId, approved, ...opts });
	}

	/** Subscribe to a daemon event. Returns an unsubscribe function. */
	on<E extends DaemonEventName>(event: E, handler: Listener<E>): () => void {
		let set = this.listeners.get(event);
		if (!set) {
			set = new Set();
			this.listeners.set(event, set);
		}
		set.add(handler as Listener<DaemonEventName>);
		return () => set?.delete(handler as Listener<DaemonEventName>);
	}

	getSessionId(): string | null {
		return this.sessionId;
	}

	isOpen(): boolean {
		return this.ws?.readyState === OPEN;
	}

	close(): void {
		this.closed = true;
		clearTimeout(this.redialTimer);
		this.drop();
		this.failConnect(new Error("daemon-client: closed"));
	}

	private send(payload: object): boolean {
		if (this.ws && this.ws.readyState === OPEN) {
			try {
				this.ws.send(JSON.stringify(payload));
				return true;
			} catch {
				// Connection dropped between readyState check and send.
			}
		}
		return false;
	}

	private dispatch<E extends DaemonEventName>(event: E, payload: EventPayloads[E]): void {
		const set = this.listeners.get(event);
		if (!set) return;
		set.forEach((handler) => {
			try {
				(handler as Listener<E>)(payload);
			} catch {
				// One bad listener should not break the others.
			}
		});
	}

	private startPing(): void {
		this.stopPing();
		this.pingTimer = setInterval(() => {
			this.send({ type: "ping" });
		}, this.config.pingIntervalMs);
	}

	private stopPing(): void {
		if (this.pingTimer) {
			clearInterval(this.pingTimer);
			this.pingTimer = null;
		}
	}

	private resolveConnect(): void {
		const resolvers = this.connectResolvers.splice(0);
		this.connectRejectors.length = 0;
		for (const r of resolvers) r();
	}

	private failConnect(err: Error): void {
		const rejectors = this.connectRejectors.splice(0);
		this.connectResolvers.length = 0;
		for (const r of rejectors) r(err);
	}
}

function defaultSocketFactory(url: string): WebSocketLike {
	return new WebSocket(url) as unknown as WebSocketLike;
}
