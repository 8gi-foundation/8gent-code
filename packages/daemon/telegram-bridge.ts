/**
 * Telegram Bridge - Connects Telegram to the daemon's WebSocket gateway.
 *
 * Polls Telegram for messages, routes them to the daemon as prompts,
 * streams events back as Telegram messages. Runs inside the Vessel container
 * alongside the daemon process.
 *
 * - Natural language prompts (routed to the agent through its normal gates)
 * - /status for daemon health
 * - Operator-only commands (see OPERATOR_COMMANDS) and a private-chat-only
 *   gate on /run and /deploy (see PRIVILEGED_COMMANDS). The bridge has no
 *   handler of its own for either: they are refused outside an operator DM
 *   and otherwise fall through as ordinary prompts.
 * - Startup notification: "I'm online. What do we work on next?"
 */

import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
	appendFileSync,
	chmodSync,
	existsSync,
	mkdirSync,
	readFileSync,
	statSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { resolveHome } from "../core/home";
import { buildJudgePrompt, createCaptureGate } from "../flow/flow-capture";
import {
	type FlowModeController,
	JUDGE_TIMEOUT_MS,
	createFlowModeController,
} from "../flow/flow-mode";
import { MEMORY_COMMANDS, TelegramMemory } from "../memory/telegram-memory";
import { withRedirectHint } from "../providers/redirect-hint";
import {
	DaemonClient,
	SessionStore,
	TelegramBridgeAdapter,
	traceVisibleFor,
} from "../telegram-bot";
import {
	BOARD_ROSTER,
	VOICE_BY_OFFICER,
	askOfficerViaClaude,
	askVerdictViaClaude,
	runBoardroom,
} from "../telegram-bot/boardroom";
import {
	type FlowLogRow,
	type FlowModeName,
	classifyVoice,
	controllerFor,
	createPendingStore,
	flowOperators,
	handleFlowTap,
	isFlowCallback,
	isFlowOperator,
	menuCard,
	proposalCard,
	restoreCard,
} from "../telegram-bot/flow-bot";
import { CB_PREFIX, parseCallbackData } from "../telegram-bot/keyboards";
import { stripReasoning } from "../telegram-bot/strip-reasoning";
import { TurnOrigins } from "../telegram-bot/turn-origins";
import {
	MAX_SPOKEN_CHARS,
	R10_GROUP_NOTICE,
	R10_TRANSIT_NOTICE,
	VOICE_NOT_SET_UP,
	asksForVoice,
	decideVoice,
	groupNoticeHash,
	readVoiceState,
	recordGroupNotice,
	sendVoiceNote,
	writeVoiceState,
} from "../telegram-bot/voice-mode";
import { missingWhisperModelMessage, resolveWhisperModel } from "../voice/model-manager";
import { type SpokenModel, capAtSentence, makeSpokenDraft } from "../voice/spoken-draft";
import { recordTelegramPoll, registerTelegramBridge } from "./bridge-health";
import { approvalTtlMs, bridgeSecret } from "./channel-approvals";
import { type BotTokenSpec, loadBotToken } from "./bot-token";
import { getDataDir } from "./data-dir";
import { classifyInput, gateInput } from "./input-gate";
import { NO_LINK_PREVIEW } from "./notifications";
import { greetingText, vesselIdentity } from "./telegram-greeting";
import { VOICE_ACK, ackForTranscript } from "./voice-ack";
import { OBSERVED_LOG, telegramOtherEvent, wakeRouter } from "./wake-wiring";

/** Where messages from chats the bridge does not answer are recorded (defined in wake-wiring). */
export { OBSERVED_LOG };

/** Stop the log growing without bound; ~5MB is weeks of a busy group. */
const OBSERVED_MAX_BYTES = 5 * 1024 * 1024;

/**
 * Record an update from a chat the bridge is not authorized to answer.
 *
 * Deliberately total: every failure path is swallowed. This runs inside the
 * poll loop, and an unhandled throw here would kill polling while leaving the
 * process alive - a bridge that looks healthy in `launchctl` and answers
 * nothing, which is a failure mode this project has already paid for once.
 * Losing an observation is acceptable; losing the poll loop is not.
 *
 * Stores the sender's numeric id, the time and a SHA-256 of the text, nothing
 * else (8SO ruling, gov #1156 section 3; #339). A stranger's words, name and
 * chat title are personal data we have no reason to hold, and untrusted input
 * in a file other tools read. The hash still lets a reader count and match
 * repeats without keeping the content.
 */
export function observeUnauthorized(update: unknown): void {
	try {
		const u = update as {
			update_id?: number;
			message?: {
				date?: number;
				text?: string;
				caption?: string;
				message_id?: number;
				chat?: { id?: number; title?: string; type?: string };
				from?: { id?: number };
			};
		};
		const m = u.message;
		if (!m) return;
		const text = m.text ?? m.caption;
		if (!text) return; // nothing readable (sticker, service message)

		try {
			if (statSync(OBSERVED_LOG).size > OBSERVED_MAX_BYTES) return;
		} catch {
			mkdirSync(dirname(OBSERVED_LOG), { recursive: true, mode: 0o700 });
		}

		// Private by construction: even ids and hashes are about other people.
		if (!existsSync(OBSERVED_LOG)) writeFileSync(OBSERVED_LOG, "", { mode: 0o600 });
		chmodSync(OBSERVED_LOG, 0o600);
		appendFileSync(
			OBSERVED_LOG,
			`${JSON.stringify({
				id: m.from?.id,
				ts: new Date((m.date ?? 0) * 1000).toISOString(),
				sha256: createHash("sha256").update(text, "utf8").digest("hex"),
			})}\n`,
			"utf8",
		);
		// Queued as data for the wake router (#4868): quiet by default, never an instruction.
		void wakeRouter()?.submit(telegramOtherEvent(m.chat?.id, OBSERVED_LOG));
	} catch {
		// Never let observation break the bridge.
	}
}

const TELEGRAM_API = "https://api.telegram.org/bot";
const MAX_MSG_LENGTH = 4000;

/** Multi-step mode is on by default. Set EIGHT_TG_LEGACY=1 to fall back. */
const MULTI_STEP_ENABLED = process.env.EIGHT_TG_LEGACY !== "1";
/** EIGHT_TG_SESSIONS wins; otherwise telegram-sessions.json under the data dir (#4111). */
export function sessionStorePath(): string {
	return process.env.EIGHT_TG_SESSIONS || join(getDataDir(), "telegram-sessions.json");
}

export interface MsgEntity {
	type: string;
	offset: number;
	length: number;
}

type BridgeMessage = NonNullable<TelegramUpdate["message"]>;

interface TelegramUpdate {
	update_id: number;
	message?: {
		message_id: number;
		from: { id: number; first_name: string; username?: string };
		chat: { id: number; type?: string };
		reply_to_message?: { from?: { id?: number } };
		entities?: MsgEntity[];
		forward_origin?: unknown;
		forward_from?: unknown;
		forward_from_chat?: unknown;
		forward_date?: unknown;
		forward_sender_name?: unknown;
		is_automatic_forward?: unknown;
		via_bot?: unknown;
		external_reply?: unknown;
		/** Set on anonymous-admin and channel posts: the "sender" is a chat, not a person. */
		sender_chat?: unknown;
		/** Forum topic the message was sent in. */
		message_thread_id?: number;
		text?: string;
		voice?: { file_id: string; duration: number; file_size?: number };
		audio?: { file_id: string; duration: number };
	};
	callback_query?: {
		id: string;
		from: { id: number };
		data?: string;
		message?: { message_id: number; chat: { id: number; type?: string } };
	};
}

interface BridgeConfig {
	/** Test seam: replaces https://api.telegram.org/bot for getUpdates only. */
	telegramApiBase?: string;
	/** Poll-loop tuning (#3708). Defaults are production values. */
	poll?: {
		/** getUpdates long-poll seconds. Default 30. */
		timeoutSec?: number;
		/** Extra ms above the long-poll before the client aborts. Default 5000. */
		abortGraceMs?: number;
		backoffBaseMs?: number; // default 1000
		backoffMaxMs?: number; // default 60000
		/** Restart the loop if no poll completed for this long. Default 5 min. */
		watchdogMs?: number;
		watchdogCheckMs?: number; // default 30000
	};
	telegramToken: string;
	chatId: string;
	daemonUrl: string; // ws://localhost:18789 (same container)
	authToken?: string;
	devGroupId?: string; // Optional dev group for verbose logs
	/**
	 * Optional explicit chat_id allowlist. Used in local mode so a stolen
	 * bot token can't be used to drive the local daemon from a chat that
	 * isn't James's. When set, ANY chat_id outside the list is rejected
	 * before reaching the agent loop.
	 */
	authorizedChatIds?: string[];
	/**
	 * Optional sender allowlist (Telegram user ids). The chat allowlist names
	 * WHERE the bridge listens; this names WHO may drive it. Required in
	 * practice for any group chat: without it a group fails closed, because a
	 * group is many people and the chat id no longer identifies the operator.
	 */
	authorizedUserIds?: string[];
	/**
	 * Who may press Approve on a tool-permission prompt. A strict subset of
	 * the sender allowlist, and the reason the two lists are separate:
	 * conversation and consent are different powers. Several agents can share
	 * a room and talk to this instance; only the person whose machine runs it
	 * gets to authorise a write on it. Defaults to the first authorised user.
	 */
	operatorUserIds?: string[];
	/**
	 * Flow-mode controller (L7). Default: one real controller per bridge, created
	 * only when TELEGRAM_OPERATOR_USER_IDS names someone. Test seam otherwise.
	 */
	flowController?: FlowModeController;
	/** Test seam for the environment the runtime is read from. Default: process.env. */
	env?: Record<string, string | undefined>;
	/** Test seam for the judge model. Default: loopback ollama, or none. */
	judgeModel?: SpokenModel | null;
	/** Test seam for the spoken post-draft model. Default: loopback ollama, or none. */
	spokenModel?: SpokenModel | null;
	/** Test seam for the voice-note sender. Default: the local KittenTTS bridge. */
	sendVoiceNote?: typeof sendVoiceNote;
	/** Test seam: where the voice toggle and group-notice record live. Default: the real state file. */
	voiceStatePath?: string;
	/** Test seam: where dropped group voice notes are recorded. Default: OBSERVED_LOG. */
	observeLogPath?: string;
}

/**
 * Forum topic of the group voice turn in flight, by chat id (C-G6). At most one entry:
 * the bridge serialises turns, and bindChatThread replaces any earlier binding. Every
 * outbound to a bound chat carries the topic; a chat with no binding, a DM above all,
 * never gets one.
 */
const chatThreads = new Map<string, number>();
export function bindChatThread(chatId: string, threadId: number | undefined): void {
	chatThreads.clear();
	if (threadId !== undefined) chatThreads.set(chatId, threadId);
}
const threadOf = (chatId: string): { message_thread_id?: number } => {
	const t = chatThreads.get(chatId);
	return t === undefined ? {} : { message_thread_id: t };
};

export async function tgSend(
	token: string,
	chatId: string,
	text: string,
	parseMode = "Markdown",
): Promise<void> {
	// Reasoning never reaches a chat. Strip before splitting; nothing is logged.
	text = stripReasoning(text);
	if (text.trim() === "") return;
	// Split long messages
	const chunks: string[] = [];
	let remaining = text;
	while (remaining.length > 0) {
		if (remaining.length <= MAX_MSG_LENGTH) {
			chunks.push(remaining);
			break;
		}
		let splitAt = remaining.lastIndexOf("\n", MAX_MSG_LENGTH);
		if (splitAt < 100) splitAt = MAX_MSG_LENGTH;
		chunks.push(remaining.slice(0, splitAt));
		remaining = remaining.slice(splitAt);
	}

	for (const chunk of chunks) {
		try {
			await fetch(`${TELEGRAM_API}${token}/sendMessage`, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					chat_id: chatId,
					text: chunk,
					...(parseMode ? { parse_mode: parseMode } : {}),
					...threadOf(chatId),
					...NO_LINK_PREVIEW,
				}),
			});
		} catch {
			// Retry without parse mode if markdown fails
			await fetch(`${TELEGRAM_API}${token}/sendMessage`, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					chat_id: chatId,
					text: chunk,
					...threadOf(chatId),
					...NO_LINK_PREVIEW,
				}),
			}).catch(() => {});
		}
	}
}

/**
 * Directories searched for a local whisper.cpp model. Which file is used is
 * decided by the shared resolver (largest installed first), the same one Ctrl+R
 * and /voice chat use, so no file name is hardcoded here.
 */
export function whisperModelDirs(): { modelsDir: string; extraDirs: string[] } {
	return {
		modelsDir: join(getDataDir(), "models", "whisper"),
		// Outside .8gent: the user's own ~/models folder, via the shared home resolver (#4111).
		extraDirs: [join(resolveHome(), "models")],
	};
}

/** Working directory for the bridge's delegation pool, under the data dir (was /app with no HOME; #4111). */
export function cosPoolWorkspace(): string {
	return join(getDataDir(), "workspace");
}

function localWhisperModel(): string | null {
	return resolveWhisperModel(whisperModelDirs())?.path ?? null;
}

/** Per-stream output cap for runAsync, in bytes. Output past it is dropped and flagged. */
export const RUN_ASYNC_MAX_BYTES = 1024 * 1024;

/**
 * Async child run with a hard timeout. Replaces spawnSync, which froze the event loop for
 * the whole of ffmpeg and whisper and so made every timer (the 1.5 s voice ack wait)
 * unable to fire. Status is null on timeout or spawn error. Each stream keeps at most
 * RUN_ASYNC_MAX_BYTES bytes and keeps draining; overflow sets `truncated` and the real
 * exit status is kept, so a caller that cannot accept partial output must check the flag.
 */
export function runAsync(
	cmd: string,
	args: string[],
	timeoutMs: number,
): Promise<{
	status: number | null;
	stdout: string;
	stderr: string;
	truncated: boolean;
	pid?: number;
}> {
	return new Promise((resolve) => {
		const out: Buffer[] = [];
		const err: Buffer[] = [];
		const size = { out: 0, err: 0 };
		let truncated = false;
		let done = false;
		const keep = (chunks: Buffer[], k: "out" | "err", d: Buffer) => {
			const room = RUN_ASYNC_MAX_BYTES - size[k];
			if (d.byteLength > room) truncated = true;
			if (room <= 0) return;
			const part = d.byteLength > room ? d.subarray(0, room) : d;
			chunks.push(part);
			size[k] += part.byteLength;
		};
		// A cut inside a multi-byte character decodes to U+FFFD; drop that tail so the
		// decoded text never exceeds the byte cap.
		const decode = (c: Buffer[]) => {
			const t = Buffer.concat(c).toString("utf8");
			return truncated ? t.replace(/\uFFFD+$/, "") : t;
		};
		const finish = (status: number | null) => {
			if (done) return;
			done = true;
			clearTimeout(timer);
			resolve({
				status,
				stdout: decode(out),
				stderr: decode(err),
				truncated,
				pid: child.pid,
			});
		};
		const child = spawn(cmd, args, { stdio: ["ignore", "pipe", "pipe"] });
		const timer = setTimeout(() => {
			child.kill("SIGKILL");
			finish(null);
		}, timeoutMs);
		child.stdout.on("data", (d: Buffer) => keep(out, "out", d));
		child.stderr.on("data", (d: Buffer) => keep(err, "err", d));
		child.on("error", () => finish(null));
		child.on("close", (code) => finish(code));
	});
}

/**
 * Log line for a failed ffmpeg/whisper run. Carries the exit status and the
 * size of stderr, never its text: whisper can echo decoded speech on stderr,
 * and voice transcripts must not reach any log.
 */
export function subprocessFailure(tool: string, status: number | null, stderr?: string): string {
	return `[telegram-bridge] ${tool} failed: status=${status} stderr_bytes=${stderr?.length ?? 0}`;
}

/** Log line for a finished transcription: length and duration only, never text. */
export function transcriptionLogLine(transcript: string, ms: number): string {
	return `[telegram-bridge] voice transcription: chars=${transcript.length} ms=${ms}`;
}

/** Returned when no whisper model is installed; the fix command goes to the log. */
export const VOICE_NO_MODEL = "[no local whisper model found - install one: see the bridge log]";

/**
 * Bridge-authored status strings returned in place of a transcript. Anything
 * else that starts with "[" is model output (whisper tags such as "[Music]"
 * can be followed by real speech) and is never sent back into a chat.
 */
const VOICE_SENTINELS = new Set([
	VOICE_NO_MODEL,
	"[could not download voice message]",
	"[voice message received - could not decode the audio]",
	"[voice message received - transcription failed, please send as text]",
]);
const VOICE_UNPROCESSED = "[voice message received - could not be processed, please send as text]";

/**
 * Download a Telegram voice note and transcribe it LOCALLY with whisper.cpp.
 *
 * This used to POST the audio to Groq or OpenAI and, with no key set, refuse
 * outright with "[set GROQ_API_KEY or OPENAI_API_KEY]" - on a machine that has
 * had whisper.cpp and its models installed the whole time. Two things were
 * wrong with that. It broke voice input for the one user, and it shipped his
 * voice to a third party to do work the laptop does in 0.6s.
 *
 * Local only, deliberately: there is no cloud fallback. A missing model is a
 * setup error worth surfacing, not a reason to start sending audio off-box.
 */
export async function transcribeVoice(token: string, fileId: string): Promise<string> {
	const model = localWhisperModel();
	if (!model) {
		console.error(`[telegram-bridge] ${missingWhisperModelMessage(whisperModelDirs().modelsDir)}`);
		return VOICE_NO_MODEL;
	}

	const fileRes = await fetch(`${TELEGRAM_API}${token}/getFile`, {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ file_id: fileId }),
	});
	const fileData = await fileRes.json();
	if (!fileData.ok || !fileData.result?.file_path) {
		return "[could not download voice message]";
	}

	const audioUrl = `https://api.telegram.org/file/bot${token}/${fileData.result.file_path}`;
	const audioRes = await fetch(audioUrl);
	const audioBuffer = await audioRes.arrayBuffer();

	const stem = join(tmpdir(), `tg-voice-${Date.now()}-${Math.floor(performance.now())}`);
	const ogg = `${stem}.ogg`;
	const wav = `${stem}.wav`;
	try {
		writeFileSync(ogg, Buffer.from(audioBuffer));
		// whisper.cpp wants 16 kHz mono PCM; Telegram sends OPUS in an OGG container.
		const conv = await runAsync(
			"ffmpeg",
			["-y", "-i", ogg, "-ar", "16000", "-ac", "1", wav],
			30_000,
		);
		if (conv.status !== 0 || !existsSync(wav)) {
			console.error(subprocessFailure("ffmpeg", conv.status, conv.stderr));
			return "[voice message received - could not decode the audio]";
		}
		// -nt drops timestamps, -np drops the progress banner, so stdout is the
		// transcript and nothing else.
		const out = await runAsync("whisper-cli", ["-m", model, "-f", wav, "-nt", "-np"], 120_000);
		const text = (out.stdout || "").trim();
		if (out.status !== 0 || out.truncated || !text) {
			console.error(subprocessFailure("whisper", out.status, out.stderr));
			return "[voice message received - transcription failed, please send as text]";
		}
		return text;
	} catch (err) {
		console.error("[telegram-bridge] transcription failed:", scrubErr(err, token));
		return "[voice message received - transcription failed, please send as text]";
	} finally {
		for (const f of [ogg, wav]) {
			try {
				if (existsSync(f)) unlinkSync(f);
			} catch {}
		}
	}
}

async function tgTyping(token: string, chatId: string): Promise<void> {
	await fetch(`${TELEGRAM_API}${token}/sendChatAction`, {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ chat_id: chatId, action: "typing", ...threadOf(chatId) }),
	}).catch(() => {});
}

/**
 * The chat-id allowlist. This is the bridge's authentication boundary and the
 * whole reason the `telegram` channel is trusted with full dispatch
 * capabilities in `packages/permissions/dispatch-policy.ts`. It is a pure
 * function so that boundary can be tested directly, without standing up a
 * bridge and a websocket to ask it one question.
 *
 * Fails closed in both directions: an explicit allowlist is authoritative,
 * and with no allowlist configured only the single configured chat id is
 * accepted. There is no "empty means allow all" branch, and there must never
 * be one.
 */
export function isChatAuthorized(
	chatId: number,
	config: { authorizedChatIds?: string[]; chatId: string },
): boolean {
	const incoming = String(chatId);
	const allowlist = config.authorizedChatIds;
	if (allowlist && allowlist.length > 0) {
		return allowlist.includes(incoming);
	}
	return incoming === config.chatId;
}

/**
 * The sender allowlist. Companion to `isChatAuthorized`, same contract: pure,
 * fails closed, no "empty means allow all" branch for groups.
 *
 * - With an allowlist, only listed user ids may drive the bridge, anywhere.
 * - Without one, a private chat keeps today's behaviour: one chat is one
 *   person, so the chat allowlist already names the sender.
 * - Without one, a group or supergroup rejects every sender. Putting a bot
 *   with full dispatch capability in a group and letting anyone in it press
 *   Approve is exactly the hole the dispatch policy assumes cannot exist.
 *
 * `chatType` undefined is treated as private for callers that predate
 * Telegram's `chat.type` being read; Telegram itself always sends it.
 */
export function isSenderAuthorized(
	input: { chatType?: string; fromId?: number },
	config: { authorizedUserIds?: string[] },
): boolean {
	const allowlist = config.authorizedUserIds;
	if (allowlist && allowlist.length > 0) {
		return typeof input.fromId === "number" && allowlist.includes(String(input.fromId));
	}
	const type = input.chatType ?? "private";
	return type === "private";
}

/**
 * Commands that run code or ship it. Direct shell and deploys are the one
 * power in this bridge that a group must never hold, whoever is in it: the
 * chat id of a group names a crowd, and a message in a group is data, not an
 * instruction to execute. Allowed only for an operator, in a private chat.
 */
export const PRIVILEGED_COMMANDS = ["/run", "/deploy"] as const;

/**
 * Commands that dispatch, kill or read the machine's logs. Operator only, but
 * unlike PRIVILEGED_COMMANDS they may be used in the operator's group, since
 * they act through the normal agent gates rather than as a raw shell.
 */
export const OPERATOR_COMMANDS = [
	"/delegate",
	"/kill",
	"/logs",
	"/goals",
	"/voice",
	"/mode",
	"/boardroom",
	"/cancel",
	"/unstick",
	"/plan",
	"/review",
	// Memory kill switch and erase (C-M24). The handler itself insists on a private chat.
	...MEMORY_COMMANDS,
] as const;

/** Commands anyone in the allowlist may use. Everything else starting with "/" is refused. */
export const OPEN_COMMANDS = ["/start", "/status", "/help"] as const;

/**
 * Strip zero-width and other format characters (ZWSP, ZWJ, BOM, bidi marks...)
 * so `/boardroom\u200Bx` cannot slip past a parser that sees two words while a
 * router sees one. Run before any command parsing.
 */
export function cleanText(text: string): string {
	return text.replace(/[\p{Cf}\u200B-\u200D\u2060\uFEFF]/gu, "").trim();
}

/** Entity types inside which an @mention is not an address. */
const NON_MENTION_CONTAINERS = new Set(["code", "pre", "url", "text_link"]);

export interface SenderCtx {
	chatType?: string;
	fromId?: number;
	/** The message replies to one of this bot's own messages (by bot id). */
	replyToBot?: boolean;
	/** Entities of the ORIGINAL text; offsets are UTF-16 code units. */
	entities?: MsgEntity[];
	/** Forwarded or sent via an inline bot: never an address. */
	forwarded?: boolean;
}

/**
 * Group addressing. In a group the bot acts only when spoken to:
 *   - a `mention` entity, leading the message, whose text equals @<username>
 *     (case-insensitive), sliced from the ORIGINAL text by its UTF-16 offsets
 *     and not inside a code, pre, url or text_link entity;
 *   - a reply to one of the bot's own messages (id match, decided by the caller);
 *   - a /command@<username> naming this bot;
 *   - a bare /command, only from an operator.
 * Everything else, the operator's own chat with people included, is ignored.
 * Forwarded and via-bot messages are never addressed. Private chats always are.
 * Fails closed: with no known username nothing mentions the bot.
 * Addressing never widens authority: the tier gate still runs afterwards.
 * Returns the cleaned text with the leading @mention removed.
 */
export function groupAddressing(
	rawText: string,
	input: SenderCtx,
	bot: { username?: string | null },
	_config: SenderConfig,
): { addressed: boolean; text: string } {
	const type = input.chatType ?? "private";
	if (type === "private") return { addressed: true, text: cleanText(rawText) };
	if (input.forwarded) return { addressed: false, text: cleanText(rawText) };
	const name = bot.username?.replace(/^@/, "").toLowerCase();
	const entities = input.entities ?? [];
	if (name) {
		for (const e of entities) {
			if (e.type !== "mention") continue;
			if (cleanText(rawText.slice(0, e.offset)) !== "") continue; // must lead
			if (rawText.slice(e.offset, e.offset + e.length).toLowerCase() !== `@${name}`) continue;
			const inside = entities.some(
				(c) =>
					NON_MENTION_CONTAINERS.has(c.type) &&
					e.offset >= c.offset &&
					e.offset < c.offset + c.length,
			);
			if (inside) continue;
			const rest = rawText.slice(0, e.offset) + rawText.slice(e.offset + e.length);
			return { addressed: true, text: cleanText(rest).replace(/^[:,]\s*/, "") };
		}
	}
	const text = cleanText(rawText);
	if (input.replyToBot) return { addressed: true, text };
	if (text.startsWith("/")) {
		const cmd = commandOf(text, name);
		if (!cmd) return { addressed: false, text }; // another bot's command, or unparseable
		// In a group a command counts only when it names this bot: /start@<bot>. A bare
		// /start or /status is for every bot in the room, so none of them answers (#5221).
		if (/^\/[A-Za-z0-9_]+@/.test(text)) return { addressed: true, text }; // names us
		return { addressed: false, text };
	}
	return { addressed: false, text };
}

/** Redact bot tokens from anything about to be logged: fetch errors embed the URL. */
export function scrubErr(err: unknown, token?: string): string {
	let m = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
	m = m.replace(/\/bot[^/\s"']+/g, "/bot<redacted>");
	if (token) m = m.split(token).join("<redacted>");
	return m;
}

export const COS_COMMANDS: string[] = [
	"/delegate",
	"/plan",
	"/review",
	"/goals",
	"/kill",
	"/status",
];

export type SenderTier = "full" | "prompt" | "observe";

interface SenderConfig {
	authorizedUserIds?: string[];
	operatorUserIds?: string[];
	/** This bot's own username from getMe; a /cmd@suffix must match it. */
	botUsername?: string | null;
}

/** The operators: explicit list, else the first authorised user. Never empty-means-all. */
function operatorsOf(config: SenderConfig): string[] {
	if (config.operatorUserIds && config.operatorUserIds.length > 0) return config.operatorUserIds;
	return config.authorizedUserIds?.slice(0, 1) ?? [];
}

/**
 * Three tiers by Telegram user id.
 *   full    - an operator: prompts and commands.
 *   prompt  - an authorised user who is not an operator: prompts only.
 *   observe - everyone else (and every group sender when no allowlist is set):
 *             recorded to OBSERVED_LOG, never answered.
 */
export function senderTier(
	input: { chatType?: string; fromId?: number },
	config: SenderConfig,
): SenderTier {
	if (!isSenderAuthorized(input, { authorizedUserIds: config.authorizedUserIds })) return "observe";
	const id = typeof input.fromId === "number" ? String(input.fromId) : null;
	if (id && operatorsOf(config).includes(id)) return "full";
	// Private chat with no allowlist is the single-operator case, as before.
	if (!config.authorizedUserIds || config.authorizedUserIds.length === 0) return "full";
	return "prompt";
}

/** `/Run@examplebot args` -> `/run`; null when not a slash command or the suffix names another bot. */
export function commandOf(text: string, botUsername?: string | null): string | null {
	const m = /^\s*(\/[A-Za-z0-9_]+)(?:@(\w+))?(?:\s|$)/.exec(text);
	if (!m) return null;
	// A suffix names a bot. It must be this one: /cmd@examplebot_two is not ours.
	if (m[2] && m[2].toLowerCase() !== botUsername?.replace(/^@/, "").toLowerCase()) return null;
	return m[1].toLowerCase();
}

/**
 * Gate for a message that has already passed the chat and sender checks.
 * Pure and fail-closed. Parses once, with commandOf, on cleaned text:
 *   - not a slash message: a prompt. Only a full-tier sender may prompt;
 *     everyone else shares no session with the operator (see below).
 *   - slash text that does not parse, or names an unknown command: refused.
 *   - /run and /deploy: operator, private chat only.
 *   - OPERATOR_COMMANDS: full tier only.
 *   - OPEN_COMMANDS: any authorised sender.
 *
 * Why prompts are full-tier only: the bridge's daemon session runs headless on
 * the `telegram` channel with write_full and admin, and run_command is
 * auto-approved there. A second person's prompt would land in the operator's
 * own session with the operator's powers. Until non-operator prompts get a
 * separate deny-by-default session, they are refused.
 */
export function isCommandAllowed(
	rawText: string,
	input: { chatType?: string; fromId?: number } | undefined,
	config: SenderConfig,
): boolean {
	const text = cleanText(rawText);
	const full = input !== undefined && senderTier(input, config) === "full";
	if (!text.startsWith("/")) return full;
	const cmd = commandOf(text, config.botUsername);
	if (!cmd) return false;
	if ((OPEN_COMMANDS as readonly string[]).includes(cmd)) return true;
	if ((PRIVILEGED_COMMANDS as readonly string[]).includes(cmd)) {
		const id = typeof input?.fromId === "number" ? String(input.fromId) : null;
		return !!id && operatorsOf(config).includes(id) && input?.chatType === "private";
	}
	if ((OPERATOR_COMMANDS as readonly string[]).includes(cmd)) return full;
	return false;
}

/**
 * The bridge's own agent pool defaults to the local provider. A cloud runtime
 * is used only when DEFAULT_RUNTIME names one; a stray DEFAULT_MODEL alone
 * never moves traffic off the machine.
 */
export const LOCAL_DEFAULT_RUNTIME = "ollama";
export const LOCAL_DEFAULT_MODEL = "eight-1.0-q3:14b";
export function isLocalRuntime(runtime: string): boolean {
	return runtime === "ollama" || runtime === "8gent" || runtime === "lmstudio";
}

/**
 * The transit notice says no audio or transcript goes to a rented model API. That holds
 * only while the agent runs locally, so voice notes are refused when it does not.
 */
export function voicePathIsLocal(env: Record<string, string | undefined>): boolean {
	return isLocalRuntime(resolveBridgeModel(env).runtime);
}
export const VOICE_NEEDS_LOCAL =
	"Voice notes are off while a cloud model is configured. Send text.";

// ── Group voice (C-G1 to C-G17, 8SO 2026-10-17) ──────────────────────

/**
 * The one operator whose voice notes are processed in a group, for this rollout (C-G2).
 * On top of TELEGRAM_OPERATOR_USER_IDS, never instead of it.
 */
export function groupVoiceOperatorId(
	env: Record<string, string | undefined> = process.env,
): string {
	return (env.TELEGRAM_GROUP_VOICE_OPERATOR_ID ?? "").trim();
}
export const GROUP_VOICE_MAX_SECONDS = 60;
export const GROUP_VOICE_MAX_BYTES = 1024 * 1024;
export const GROUP_VOICE_TOO_BIG =
	"That voice note is over the limit. Keep it under 60 seconds and 1 MB.";
export const GROUP_VOICE_BUSY =
	"Still working on the last voice note. Send it again after the reply.";
/** A group turn that never reached a terminal event stops blocking the next note after this. */
const GROUP_VOICE_INFLIGHT_MS = 5 * 60_000;

export { VOICE_ACK };

/** Telegram group and supergroup ids are negative; a private chat id is positive. */
export const isGroupChatId = (id: string | number | undefined): boolean =>
	String(id ?? "")
		.trim()
		.startsWith("-");

export const isGroupChatType = (type: string | undefined): boolean =>
	type === "group" || type === "supergroup";

/**
 * TELEGRAM_FLOW_VOICE_GROUP_IDS: comma list of group chat ids where operator voice is on.
 * Empty, missing or junk entries mean off. Exact ids only: no wildcard, no derivation
 * from the chat allowlist (C-G1).
 */
export function groupVoiceIds(env: Record<string, string | undefined>): string[] {
	return (env.TELEGRAM_FLOW_VOICE_GROUP_IDS ?? "")
		.split(",")
		.map((x) => x.trim())
		.filter((x) => /^-\d+$/.test(x));
}

/** Forwarded, relayed or quoted-from-elsewhere: never an operator's live voice (C-G4). */
export function isForwardedLike(m: object): boolean {
	const x = m as Record<string, unknown>;
	return [
		"forward_origin",
		"forward_from",
		"forward_from_chat",
		"forward_date",
		"forward_sender_name",
		"is_automatic_forward",
		"via_bot",
		"external_reply",
	].some((k) => x[k] !== undefined && x[k] !== null && x[k] !== false);
}

export function resolveBridgeModel(env: Record<string, string | undefined>): {
	runtime: string;
	model: string;
} {
	const runtime = env.DEFAULT_RUNTIME?.trim() || LOCAL_DEFAULT_RUNTIME;
	const local = isLocalRuntime(runtime);
	const model = env.DEFAULT_MODEL?.trim() || (local ? LOCAL_DEFAULT_MODEL : "auto:free");
	return { runtime, model };
}

/** A voice reply answers a voice note only if it follows soon after. */
const VOICE_TURN_WINDOW_MS = 10 * 60_000;

/**
 * Spoken post-draft model: the local ollama on loopback only. Any other host
 * means no model, so the deterministic text is spoken and no reply leaves the
 * machine for a rewrite.
 */
export function localSpokenModel(
	env: Record<string, string | undefined>,
	fetchImpl: typeof fetch = fetch,
	json = false,
): SpokenModel | null {
	const host = (env.OLLAMA_HOST?.trim() || "http://127.0.0.1:11434").replace(/\/$/, "");
	const url = /^https?:/.test(host) ? host : `http://${host}`;
	let hostname = "";
	try {
		hostname = new URL(url).hostname;
	} catch {
		return null;
	}
	if (!["127.0.0.1", "localhost", "[::1]", "::1"].includes(hostname)) return null;
	const { model } = resolveBridgeModel(env);
	return async (prompt, signal) => {
		const res = await fetchImpl(`${url}/api/generate`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ model, prompt, stream: false, ...(json ? { format: "json" } : {}) }),
			signal,
			redirect: "error",
		}).catch((err) => {
			throw withRedirectHint(err, url, "OLLAMA_HOST");
		});
		const data = (await res.json()) as { response?: string };
		return typeof data.response === "string" ? data.response : "";
	};
}

/**
 * Two pollers on one bot token share one getUpdates lease and silently drop
 * each other's messages. Refuse to start if this bridge's token hashes to the
 * operator bot's. The reference is a SHA-256 hex digest, from
 * OPERATOR_BOT_TOKEN_SHA256 or the file named by OPERATOR_BOT_TOKEN_SHA256_FILE
 * (default ~/.8gent/operator-bot-token.sha256), so no token is ever stored in
 * the check and none is ever printed. Returns false when no reference exists.
 */
export function assertNotOperatorToken(
	token: string,
	env: Record<string, string | undefined> = process.env,
	readRef: (path: string) => string | null = (p) => {
		try {
			return readFileSync(p, "utf8");
		} catch {
			return null;
		}
	},
	chatIds: string[] = [],
): boolean {
	const file =
		env.OPERATOR_BOT_TOKEN_SHA256_FILE || `${resolveHome()}/.8gent/operator-bot-token.sha256`;
	const ref = (env.OPERATOR_BOT_TOKEN_SHA256 || readRef(file) || "").trim().toLowerCase();
	if (!/^[0-9a-f]{64}$/.test(ref)) {
		// A check that silently skips is not a check. Group mode (any negative
		// chat id) refuses to start without a reference; DM-only warns.
		if (chatIds.some((id) => id.trim().startsWith("-"))) {
			throw new Error(
				"refusing to start in group mode: OPERATOR_BOT_TOKEN_SHA256 is not set (or OPERATOR_BOT_TOKEN_SHA256_FILE is unreadable), so the shared-token check cannot run. Set it to the SHA-256 hex digest of the AI James bot token.",
			);
		}
		console.warn(
			"[telegram-bridge] OPERATOR_BOT_TOKEN_SHA256 is not set: shared-token check skipped (DM-only mode)",
		);
		return false;
	}
	const mine = createHash("sha256").update(token.trim()).digest("hex");
	if (mine === ref) {
		throw new Error(
			"refusing to start: this bot token is the AI James bot token (shared getUpdates lease). Use the 8gent bot's own token.",
		);
	}
	return true;
}

// Import CoS router lazily to avoid circular deps
const CoSRouterClass: typeof import("./cos-router").CoSRouter | null = null;

interface PendingApproval {
	tool: string;
	input: unknown;
	chatId: string;
	sessionId: string;
	expiresAt: number;
	messageId?: number;
	/** The socket that owns the session: the answer must go back on it. */
	via: "ws" | "adapter";
}

/** A pressed card waiting for the daemon to confirm the answer counted. */
interface AwaitingAck {
	approval: PendingApproval;
	status: string;
	denied: boolean;
}

const NOT_LIVE =
	"That request is no longer live (expired, replaced or already answered). Nothing ran.";

/**
 * Make every character a reader could miss visible: controls (newline and tab
 * included), bidi overrides, zero-width and other format characters, and
 * unusual spaces become \u{..}. A card must show exactly what will run.
 */
export function visibleText(text: string): string {
	return text.replace(
		/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}   -   　᠎﻿]/gu,
		(ch) => `\\u{${(ch.codePointAt(0) as number).toString(16)}}`,
	);
}

function escapeHtml(text: string): string {
	return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/** What a card says. Never raw JSON, never shortened (the daemon refuses what will not fit). */
export function approvalParts(
	tool: string,
	input: unknown,
): { command: string; why: string; cwd: string | null; allowable: boolean } {
	const f = input && typeof input === "object" ? (input as Record<string, unknown>) : {};
	const command =
		typeof f.command === "string" ? f.command : typeof input === "string" ? input : tool;
	const why =
		typeof f.reason === "string" && f.reason ? f.reason : `The agent wants to use ${tool}.`;
	return {
		command: visibleText(command),
		why: visibleText(why),
		cwd: typeof f.cwd === "string" ? visibleText(f.cwd) : null,
		allowable: f.allowable === true,
	};
}

/** The card as Telegram HTML (escaped) and as plain text for the retry. */
export function approvalCardText(
	tool: string,
	input: unknown,
	ttlMs: number,
): { html: string; plain: string; length: number } {
	const { command, why, cwd } = approvalParts(tool, input);
	const head = "Permission required";
	const tail = `(buttons expire in ${Math.round(ttlMs / 60000) || 1} min)`;
	const where = cwd ?? "unknown";
	const plain = `${head} ${tail}\nCommand: ${command}\nIn: ${where}\nWhy: ${why}`;
	return {
		html: `<b>${head}</b> ${tail}\nCommand: <code>${escapeHtml(command)}</code>\nIn: <code>${escapeHtml(where)}</code>\nWhy: ${escapeHtml(why)}`,
		plain,
		length: plain.length,
	};
}

const FIRST_ATTEMPT_MS = 120_000;
const RETRY_TIMEOUTS_MS = [FIRST_ATTEMPT_MS, 90_000, 60_000, 30_000];

/**
 * Words that mean the message needs reading or looking things up, so tools must
 * stay on and the budget must not shrink. Deliberately broad: a shrunk retry on
 * a research question is the wrong answer, so when unsure keep tools.
 */
const TOOL_WORK_WORDS =
	/\b(research|review|check|compare|comparison|investigate|look\s?up|find|search|read|analy[sz]e|analysis|audit|summari[sz]e|inspect|verify|explore|study|report|latest|sources?|docs?|repo|files?|code|why)\b/i;

/** True when the original message needs tools. */
export function needsToolWork(text: string): boolean {
	return TOOL_WORK_WORDS.test(text);
}

/** Why the previous attempt ended without an answer. */
export interface AttemptEnd {
	reason: "timeout" | "empty";
	/** Time since the message arrived, measured, not assumed. */
	elapsedMs: number;
}

/** A measured duration in plain words. */
function spoken(ms: number): string {
	if (ms < 1000) return "less than a second";
	const s = Math.round(ms / 1000);
	return s === 1 ? "1 second" : `${s} seconds`;
}

/**
 * What one attempt does: the prompt, its timeout, an optional one-time notice,
 * or a final fallback line. `ended` says why the previous attempt ended; the
 * notice and the fallback state that reason and the measured time, nothing else.
 */
export function retryPlan(
	originalText: string,
	attempt: number,
	ended?: AttemptEnd,
): { prompt: string; timeout: number; notice?: string; final?: string } {
	const toolWork = needsToolWork(originalText);
	// Prompts sent: 2 for research, 3 otherwise. Never more than main's 3.
	const lastAttempt = toolWork ? 2 : 3;
	if (attempt > lastAttempt) {
		const tries = attempt - 1;
		const how =
			ended?.reason === "empty" ? "the last one came back empty" : "the last one ran out of time";
		const when = ended ? ` in ${spoken(ended.elapsedMs)}` : "";
		return {
			prompt: originalText,
			timeout: 0,
			final: `No answer was produced after ${tries} tries${when}; ${how}. Send it again or break it into a smaller task.`,
		};
	}
	let notice: string | undefined;
	if (attempt === 2 && ended) {
		notice =
			ended.reason === "empty"
				? `The first try came back empty after ${spoken(ended.elapsedMs)}. Trying again.`
				: `No answer yet after ${spoken(ended.elapsedMs)}. Still working.`;
	}
	if (toolWork) return { prompt: originalText, timeout: FIRST_ATTEMPT_MS, notice };
	let prompt = originalText;
	if (attempt === 2) {
		prompt = `Answer briefly and concisely. Limit tool use to 5 calls maximum. Original question: ${originalText}`;
	} else if (attempt === 3) {
		prompt = `Respond in one short paragraph. Do NOT use any tools. Just answer from what you know. Question: ${originalText}`;
	}
	return { prompt, timeout: RETRY_TIMEOUTS_MS[attempt - 1] ?? 30_000, notice };
}

class TelegramDaemonBridge {
	private config: BridgeConfig;
	private ws: WebSocket | null = null;
	private sessionId: string | null = null;
	private lastUpdateId = 0;
	private polling = false;
	/** Poll-loop generation; the watchdog bumps it to retire a wedged loop (#3708). */
	private pollGen = 0;
	private pollAbort: AbortController | null = null;
	private lastPollDoneAt = Date.now();
	private watchdogTimer: ReturnType<typeof setInterval> | null = null;
	private agentReady = false;
	private agentBusy = false;
	/** Live approval cards by daemon request id (#3621). The daemon re-checks every answer. */
	private pendingApprovals = new Map<string, PendingApproval>();
	private awaitingAck = new Map<string, AwaitingAck>();
	/** Who started the current turn and where, sent with each prompt. */
	private turn: { chatId: string; operator: boolean } | null = null;
	private cosRouter: InstanceType<typeof import("./cos-router").CoSRouter> | null = null;

	// Multi-step task runtime (issue #1906 / #1913).
	private multiStepEnabled: boolean = MULTI_STEP_ENABLED;
	private daemonClient: DaemonClient | null = null;
	/** Whose turn each daemon event belongs to: a TUI turn on this session is never posted (#4834). */
	private origins = new TurnOrigins();
	private adapter: TelegramBridgeAdapter | null = null;
	private sessionStore: SessionStore | null = null;

	/**
	 * Operator memory, Phase 1 (#4391). Inert unless TELEGRAM_MEMORY_CHAT_IDS lists the operator's
	 * DM: with the default (empty) list it never touches disk.
	 */
	private memoryStore: TelegramMemory | null = null;
	private get memory(): TelegramMemory {
		if (!this.memoryStore) {
			this.memoryStore = new TelegramMemory({
				dir: join(getDataDir(), "memory"),
				env: this.config.env ?? process.env,
				scrubSessions: (uid) => this.scrubSessionTurns(uid),
			});
		}
		return this.memoryStore;
	}

	/** Empty the operator's plaintext turn history in telegram-sessions.json (part of /memwipe). */
	private scrubSessionTurns(userId: string): number {
		const s = this.sessionStore?.get(userId);
		if (!s) return 0;
		const n = s.history.length;
		s.history.length = 0;
		s.messageCount = 0;
		this.sessionStore?.flush();
		return n;
	}

	/** Voice mode toggle, restored from disk at construction so it survives a restart. */
	private voiceEnabled: boolean = readVoiceState().enabled;
	/** One boardroom run at a time. */
	private boardroomRunning = false;
	/** Flow cards and echo memory: in memory only, gone on restart (C13, C23). */
	private flowStore = createPendingStore();
	private gate = createCaptureGate();
	private flowReal: FlowModeController | null = null;
	/** The next reply answers an operator voice note, so it is spoken too. Consumed once. */
	private voiceTurnAt = 0;
	/** The chat that armed the spoken reply; only a reply to that chat may use it (S1). */
	private voiceTurnChat: string | null = null;
	/** The person asked in words for this reply in voice; a failed note then says so in text. */
	private voiceAsked = false;
	/**
	 * The group voice turn in flight (C-G5): chat, topic and whether its spoken reply is used.
	 * Bound per turn at admission, dropped on the terminal event or when any other turn starts.
	 */
	private groupVoiceTurn: {
		chatId: string;
		threadId?: number;
		at: number;
		spoken: boolean;
	} | null = null;
	/** Group chats whose R10_GROUP_NOTICE is posted for the current wording (C-G12). */
	private groupVoiceReady = new Set<string>();

	constructor(config: BridgeConfig) {
		this.config = config;
	}

	/** Set from getMe at startup; group addressing cannot match without it. */
	private botUsername: string | null = null;
	private botId: number | null = null;
	/** One DM refusal per sender per hour. Groups get none. */
	private refusedDms = new Map<number, number>();

	async start(): Promise<void> {
		console.log("[telegram-bridge] starting...");
		await this.assertNotOperatorBot();

		// Connect to daemon WebSocket
		await this.connectDaemon();

		// Multi-step task adapter sits on top of the same connection. We open
		// a parallel DaemonClient so the adapter manages its own session;
		// legacy single-shot prompts continue to use `this.ws`.
		if (this.multiStepEnabled) {
			try {
				this.daemonClient = new DaemonClient({
					url: this.config.daemonUrl,
					authToken: this.config.authToken,
					channel: "telegram",
					approvalSecret: bridgeSecret(),
					// This socket's session carries the conversation: the one a TUI may join (#4834).
					home: true,
				});
				await this.daemonClient.connect();
				this.sessionStore = new SessionStore({ persistPath: sessionStorePath() });
				this.adapter = new TelegramBridgeAdapter({
					telegramToken: this.config.telegramToken,
					resolveChatId: () => this.replyChat(),
					resolveThreadId: () => this.boundThread(),
					showTrace: () => traceVisibleFor(this.replyChat()),
					onTurnEnd: () => this.endGroupVoiceTurn(),
					daemon: this.daemonClient,
					sessionStore: this.sessionStore,
					onFinalReply: (text) => this.maybeSpeak(text),
				});
				this.watchAdapterApprovals(this.daemonClient);
				console.log("[telegram-bridge] multi-step task adapter attached");
			} catch (err) {
				console.error("[telegram-bridge] multi-step adapter failed, falling back:", err);
				this.multiStepEnabled = false;
				this.daemonClient?.close();
				this.daemonClient = null;
			}
		}

		// Initialize CoS router for CEO command handling
		try {
			const { CoSRouter } = await import("./cos-router");
			const { NotificationDispatcher } = await import("./notifications");
			const { AgentPool } = await import("./agent-pool");

			// Get the pool from the daemon (create a separate one for delegations)
			const { sessionApiKey } = await import("../eight/failover-provider-config");
			const { runtime: cosRuntimeName, model: cosModel } = resolveBridgeModel(process.env);
			const cosRuntime = cosRuntimeName as any;
			const cosPool = new AgentPool({
				model: cosModel,
				runtime: cosRuntime,
				workingDirectory: cosPoolWorkspace(),
				// Only the runtime's own key (#3261).
				apiKey: sessionApiKey(cosRuntime),
			});
			await cosPool.verifyRuntimeModel().catch((err) => {
				console.error(`[telegram-bridge] ${err instanceof Error ? err.message : String(err)}`);
			});

			const notifications = new NotificationDispatcher(
				this.config.telegramToken,
				this.config.chatId,
				this.config.devGroupId,
			);

			this.cosRouter = new CoSRouter({ pool: cosPool, notifications });
			console.log("[telegram-bridge] CoS router initialized");
		} catch (err) {
			console.error("[telegram-bridge] CoS router failed to initialize:", err);
		}

		// Send startup message (direct to Telegram, not through agent)
		const mode = this.multiStepEnabled ? "multi-step" : "legacy";
		await this.announceStartup(mode);

		// Wait for agent to finish initializing (AST indexing takes ~5s)
		console.log("[telegram-bridge] waiting for agent initialization...");
		await new Promise((r) => setTimeout(r, 8000));
		this.agentReady = true;
		console.log("[telegram-bridge] agent ready, accepting messages");

		// Keep session alive with periodic pings (prevent 30min idle eviction)
		setInterval(
			() => {
				if (this.ws && this.ws.readyState === WebSocket.OPEN) {
					this.ws.send(JSON.stringify({ type: "ping" }));
				}
			},
			10 * 60 * 1000,
		); // Every 10 minutes

		await this.ensureGroupVoiceNotices();

		// Start Telegram polling
		this.startPolling();

		console.log("[telegram-bridge] ready - polling Telegram, connected to daemon");
	}

	/**
	 * Replace the bridge's daemon session: destroy the old agent, then create a
	 * new one. Telegram sessions are never evicted, so a create without the
	 * destroy leaks an agent until the daemon restarts (#3538).
	 */
	private freshSession(): void {
		const open = this.ws?.readyState === WebSocket.OPEN;
		if (open && this.sessionId) {
			this.ws?.send(JSON.stringify({ type: "session:destroy", sessionId: this.sessionId }));
		}
		// Cleared even when offline, so the next connect creates rather than resumes.
		this.sessionId = null;
		this.origins.reset();
		// A new session is Act with nothing remembered, and every old card goes dead (C13, C23).
		this.flowReal?.resetSession();
		this.flowStore.clear();
		if (open) this.ws?.send(JSON.stringify({ type: "session:create", channel: "telegram" }));
	}

	private async connectDaemon(): Promise<void> {
		return new Promise((resolve, reject) => {
			const url = this.config.daemonUrl;
			console.log(`[telegram-bridge] connecting to daemon at ${url}`);

			this.ws = new WebSocket(url);

			this.ws.onopen = () => {
				console.log("[telegram-bridge] daemon connected");

				// Auth if needed
				if (this.config.authToken) {
					this.ws?.send(JSON.stringify({ type: "auth", token: this.config.authToken }));
				}
				// Prove this socket is the approval bridge (#3621); only it may answer.
				this.ws?.send(JSON.stringify({ type: "approvals:register", secret: bridgeSecret() }));

				// Resume the session we already own on reconnect; a fresh create
				// would leak a never-evicted telegram agent (#3538).
				this.ws?.send(
					JSON.stringify(
						this.sessionId
							? { type: "session:resume", sessionId: this.sessionId, channel: "telegram" }
							: { type: "session:create", channel: "telegram" },
					),
				);
			};

			this.ws.onmessage = (event: MessageEvent) => {
				const msg = JSON.parse(
					typeof event.data === "string"
						? event.data
						: new TextDecoder().decode(event.data as ArrayBuffer),
				);
				this.handleDaemonMessage(msg);

				// Resolve on session creation or resume
				if (msg.type === "session:created" || msg.type === "session:resumed") {
					this.sessionId = msg.sessionId;
					this.origins.reset();
					this.origins.setCapabilities(msg.capabilities);
					// With the adapter running its own session, that one is home; this socket's is
					// only home in legacy mode (#4834).
					if (!this.daemonClient) this.ws?.send(JSON.stringify({ type: "home:declare" }));
					console.log(`[telegram-bridge] session ${this.sessionId}`);
					resolve();
				}
			};

			this.ws.onerror = (err) => {
				console.error("[telegram-bridge] daemon connection error:", err);
				reject(err);
			};

			this.ws.onclose = () => {
				console.log("[telegram-bridge] daemon disconnected, reconnecting in 5s...");
				setTimeout(() => this.connectDaemon().catch(console.error), 5000);
			};
		});
	}

	private handleDaemonMessage(msg: any): void {
		if (msg.type === "approval:resolved") {
			this.onApprovalResolved(msg);
			return;
		}
		if (msg.type !== "event") return;

		const { event, payload } = msg;

		// Drop events addressed to a session this bridge no longer owns. Destroying
		// the old session in freshSession() echoes its session:end back on this
		// socket after sessionId was cleared; acting on it would mark the bridge
		// idle and cancel the retry timer armed for the replacement session.
		if (payload?.sessionId && payload.sessionId !== this.sessionId) return;
		// A turn another surface (the TUI) started on this session is not posted to Telegram (#4834).
		if (!this.origins.deliver(event, payload)) return;

		switch (event) {
			case "agent:stream":
				// An empty or whitespace-only final reply is a failed attempt, never an
				// answer: go straight to the next retry step instead of waiting out the
				// timer or posting a blank message.
				if (
					payload.final &&
					this.agentBusy &&
					this._retryTimer &&
					stripReasoning(String(payload.chunk ?? "")).trim() === ""
				) {
					this.failAttempt();
					break;
				}
				if (payload.final && payload.chunk) {
					this.agentBusy = false;
					if (this._retryTimer) {
						clearTimeout(this._retryTimer);
						this._retryTimer = null;
					}
					const answer = stripReasoning(payload.chunk);
					if (answer.trim() === "") break;
					tgSend(this.config.telegramToken, this.replyChat(), answer);
					this.maybeSpeak(answer)
						.catch(() => {})
						.finally(() => this.endGroupVoiceTurn());
				}
				break;

			case "agent:error":
				this.agentBusy = false;
				if (this._retryTimer) {
					clearTimeout(this._retryTimer);
					this._retryTimer = null;
				}
				// If session was evicted, recreate it silently
				if (payload.error === "session not found") {
					console.log("[telegram-bridge] session evicted, recreating...");
					this.ws?.send(JSON.stringify({ type: "session:create", channel: "telegram" }));
					return;
				}
				tgSend(this.config.telegramToken, this.replyChat(), `Error: ${payload.error}`);
				this.endGroupVoiceTurn();
				break;

			case "session:end":
				this.endGroupVoiceTurn();
				this.agentBusy = false;
				if (this._retryTimer) {
					clearTimeout(this._retryTimer);
					this._retryTimer = null;
				}
				break;

			case "approval:required":
				// NemoClaw-style operator approval via Telegram
				this.sendApprovalRequest(payload, "ws");
				break;

			case "approval:closed":
				this.onApprovalClosed(payload);
				break;

			case "tool:start":
				tgTyping(this.config.telegramToken, this.replyChat());
				break;
		}
	}

	/**
	 * Start the poll loop and its watchdog (#3708). Public so a test can drive
	 * the loop without the daemon and agent start-up in start().
	 */
	startPolling(): void {
		this.polling = true;
		registerTelegramBridge();
		this.lastPollDoneAt = Date.now();
		this.launchPollLoop();
		const checkMs = this.config.poll?.watchdogCheckMs ?? 30_000;
		if (this.watchdogTimer) clearInterval(this.watchdogTimer);
		this.watchdogTimer = setInterval(() => this.watchdogTick(), checkMs);
		this.watchdogTimer.unref?.();
	}

	private launchPollLoop(): void {
		const gen = ++this.pollGen;
		// The loop catches everything itself; the .catch is the last line of
		// defence so an unhandled rejection can never end polling silently.
		this.poll(gen).catch((err) => {
			console.error(
				"[telegram-bridge] poll loop crashed:",
				scrubErr(err, this.config.telegramToken),
			);
			if (this.polling && gen === this.pollGen) setTimeout(() => this.launchPollLoop(), 1000);
		});
	}

	private watchdogTick(): void {
		if (!this.polling) return;
		const limit = this.config.poll?.watchdogMs ?? 5 * 60_000;
		const idle = Date.now() - this.lastPollDoneAt;
		if (idle < limit) return;
		console.warn(
			`[telegram-bridge] watchdog: no poll completed for ${Math.round(idle / 1000)}s, restarting poll loop`,
		);
		this.pollAbort?.abort();
		this.lastPollDoneAt = Date.now();
		this.launchPollLoop();
	}

	private async poll(gen: number): Promise<void> {
		const cfg = this.config.poll ?? {};
		const timeoutSec = cfg.timeoutSec ?? 30;
		const graceMs = cfg.abortGraceMs ?? 5000;
		const base = cfg.backoffBaseMs ?? 1000;
		const max = cfg.backoffMaxMs ?? 60_000;
		const apiBase = this.config.telegramApiBase ?? TELEGRAM_API;
		let failures = 0;
		// gen !== pollGen means the watchdog replaced this loop; it must exit
		// without touching shared state again.
		while (this.polling && gen === this.pollGen) {
			// Each getUpdates owns its AbortController: a stuck socket cannot
			// outlive timeout + grace, and the watchdog can cancel it.
			const ac = new AbortController();
			this.pollAbort = ac;
			const timer = setTimeout(
				() => ac.abort(new Error("getUpdates timed out")),
				timeoutSec * 1000 + graceMs,
			);
			try {
				const res = await fetch(
					`${apiBase}${this.config.telegramToken}/getUpdates?offset=${this.lastUpdateId + 1}&timeout=${timeoutSec}`,
					{ signal: ac.signal },
				);
				const data = await res.json();
				clearTimeout(timer);
				if (gen !== this.pollGen) return;
				if (failures > 0) {
					console.log(`[telegram-bridge] poll recovered after ${failures} failed attempt(s)`);
					failures = 0;
				}
				recordTelegramPoll();
				this.lastPollDoneAt = Date.now();

				if (data.ok && data.result) {
					for (const update of data.result as TelegramUpdate[]) {
						// A loop the watchdog replaced stops here: it must not handle
						// more of its batch (the new loop refetches from lastUpdateId)
						// and must never write lastUpdateId.
						if (gen !== this.pollGen) return;
						// Handler progress counts as liveness, so the watchdog only
						// fires on a handler that is genuinely stuck.
						this.lastPollDoneAt = Date.now();
						this.lastUpdateId = update.update_id;
						// Drop messages from unauthorized chats before any side effect
						// (transcription, typing indicators, agent dispatch).
						// Note this only covers `update.message`. Callback queries carry
						// no message and are checked in handleCallbackQuery instead.
						const incomingChatId = update.message?.chat?.id;
						if (typeof incomingChatId === "number" && !this.isAuthorizedChat(incomingChatId)) {
							// Record before dropping: the bot is an administrator of groups
							// it does not answer in, so it receives every message there.
							// Only sender id, time and a text hash are kept (8SO, gov #1156
							// s3, #339): the words themselves are not ours to hold.
							//
							// Capture only. The allowlist keeps its exact meaning: this chat
							// still gets no reply, no agent dispatch and no side effect.
							observeUnauthorized(update);
							console.warn(
								`[telegram-bridge] observed and dropped update from unauthorized chat ${incomingChatId}`,
							);
							continue;
						}
						// Second gate, same shape as the first: WHO sent it. Callback
						// queries carry no update.message and are checked inside
						// handleCallbackQuery, like the chat check.
						if (
							update.message &&
							!this.isAuthorizedSender(update.message.chat?.type, update.message.from?.id)
						) {
							this.observeSender(update);
							continue;
						}
						if (update.callback_query) {
							await this.handleCallbackQuery(update.callback_query);
						} else if (update.message?.voice || update.message?.audio) {
							// A group voice note never reaches the DM path below.
							if (update.message.chat && isGroupChatType(update.message.chat.type)) {
								await this.handleGroupVoice(update.message);
								continue;
							}
							// Voice/audio message. Order: sender (above), addressing, tier,
							// and only then download, transcription and origin chat.
							const fileId = update.message.voice?.file_id || update.message.audio?.file_id;
							if (fileId && update.message.chat) {
								if (!(await this.admitVoice(update.message))) continue;
								// Transcription starts now and is shared with the ack and the turn.
								// A busy or cloud-runtime note is not pre-transcribed: it refuses first.
								const tpStartedAt = Date.now();
								const tp =
									voicePathIsLocal(this.config.env ?? process.env) && !this.agentBusy
										? this.transcribe(this.config.telegramToken, fileId)
										: undefined;
								tp?.catch(() => {});
								await this.ackDmVoice(update.message.chat.id, tp);
								await tgTyping(this.config.telegramToken, this.replyChat());
								await this.handleVoiceMessage(update.message, fileId, tp, tpStartedAt);
							}
						} else if (update.message?.text) {
							await this.handleTelegramMessage(
								update.message.text,
								update.message.chat.id,
								this.senderCtx(update.message),
							);
						}
					}
				}
				if (gen !== this.pollGen) return;
				this.lastPollDoneAt = Date.now();
			} catch (err) {
				clearTimeout(timer);
				if (gen !== this.pollGen) return;
				failures++;
				const delay = Math.min(max, base * 2 ** Math.min(failures - 1, 16));
				console.error(
					`[telegram-bridge] poll error (attempt ${failures}, retry in ${Math.round(delay)}ms):`,
					scrubErr(err, this.config.telegramToken),
				);
				// A failed poll is not a stalled loop: keep the watchdog quiet
				// while backoff is doing its job.
				this.lastPollDoneAt = Date.now();
				await new Promise((r) => setTimeout(r, delay));
			}
		}
	}

	/**
	 * The chat of the turn currently in flight, or null when idle.
	 *
	 * The daemon wire format carries no chat id: the prompt goes out as
	 * `{type:"prompt",text}` and the reply comes back as `{sessionId,chunk}`,
	 * so by the time an answer arrives there is nothing in it that says where
	 * it came from. Before this field every outbound used `config.chatId`, the
	 * first allowlisted chat, which is correct only while the bridge serves
	 * exactly one chat. With a group and a private chat allowlisted together,
	 * a message sent in one was answered in the other.
	 *
	 * A single field is sound rather than racy because the bridge already
	 * serialises turns: `agentBusy` (set before dispatch, cleared on the
	 * terminal daemon event) admits one prompt at a time, so there is only
	 * ever one origin to remember.
	 */
	private originChatId: string | null = null;

	/** Who may approve a tool call: the explicit operators, else the first sender. */
	private isOperator(fromId: number | undefined): boolean {
		const ops =
			this.config.operatorUserIds && this.config.operatorUserIds.length > 0
				? this.config.operatorUserIds
				: this.config.authorizedUserIds?.slice(0, 1);
		if (!ops || ops.length === 0) return true; // single-operator private chat, as before
		return typeof fromId === "number" && ops.includes(String(fromId));
	}

	/** Where this turn's output belongs: the originating chat, else the primary. */
	private replyChat(): string {
		return this.originChatId ?? this.config.chatId;
	}

	/** A voice transcript is group text like any other: same sender context, same gate. */
	private async dispatchTranscript(transcript: string, message: BridgeMessage): Promise<void> {
		await this.handleTelegramMessage(
			transcript,
			message.chat.id,
			this.senderCtx({ ...message, entities: undefined }),
		);
	}

	/**
	 * Transcribe an admitted voice note and route it. Logs length and duration
	 * only. The "Heard:" echo goes to private chats only; a "[" transcript is
	 * sent back only if it is one of our own status strings.
	 */
	async handleVoiceMessage(
		message: BridgeMessage,
		fileId: string,
		started?: Promise<string>,
		startedAt: number = Date.now(),
	): Promise<void> {
		if (!voicePathIsLocal(this.config.env ?? process.env)) {
			await tgSend(this.config.telegramToken, String(message.chat.id), VOICE_NEEDS_LOCAL, "");
			return;
		}
		const transcript = await (started ?? this.transcribe(this.config.telegramToken, fileId));
		console.log(transcriptionLogLine(transcript, Date.now() - startedAt));
		if (!transcript.startsWith("[")) {
			this.noteVoiceTurn(message);
			if (message.chat.type === "private") {
				await tgSend(this.config.telegramToken, String(message.chat.id), `Heard: "${transcript}"`);
			}
			// A mode command is consumed here; everything else is a normal turn.
			if (await this.flowVoice(message, transcript)) {
				this.voiceTurnAt = 0; // a mode command has no reply to speak
				this.voiceTurnChat = null;
				return;
			}
			await this.dispatchTranscript(transcript, message);
			return;
		}
		const reply = VOICE_SENTINELS.has(transcript) ? transcript : VOICE_UNPROCESSED;
		await tgSend(this.config.telegramToken, String(message.chat.id), reply);
	}

	// ── Group voice (C-G1 to C-G17) ──────────────────────────────────

	private groupEnv(): Record<string, string | undefined> {
		return this.config.env ?? process.env;
	}

	/** Is voice live in this chat: listed by id, a group type, and its notice is posted (C-G1, C-G12). */
	private groupVoiceListed(chat: { id: number; type?: string }): boolean {
		const id = String(chat.id);
		return (
			isGroupChatType(chat.type) &&
			groupVoiceIds(this.groupEnv()).includes(id) &&
			this.groupVoiceReady.has(id)
		);
	}

	/**
	 * Post R10_GROUP_NOTICE once per chat per wording, before group voice turns on there
	 * (C-G12). Recorded in the voice state file by hash: a restart repeats nothing, a
	 * changed wording posts again. A failed post leaves that chat's group voice off.
	 */
	async ensureGroupVoiceNotices(): Promise<void> {
		const ids = groupVoiceIds(this.groupEnv());
		if (ids.length === 0) return;
		const hash = groupNoticeHash();
		const path = this.config.voiceStatePath;
		for (const id of ids) {
			if (!this.isAuthorizedChat(Number(id))) continue; // a second list, never a widening
			if (readVoiceState(path).groupNotices?.[id] === hash) {
				this.groupVoiceReady.add(id);
				continue;
			}
			const sent = await this.tgPost("sendMessage", {
				chat_id: id,
				text: R10_GROUP_NOTICE,
				...NO_LINK_PREVIEW,
			});
			if (sent.ok) {
				recordGroupNotice(id, path);
				this.groupVoiceReady.add(id);
			} else {
				console.warn(
					`[telegram-bridge] group voice notice not posted in ${id}: group voice stays off`,
				);
			}
		}
	}

	/** A dropped group voice note leaves sender id, chat id and duration only (C-G2). */
	private observeVoiceDrop(message: BridgeMessage): void {
		try {
			const path = this.config.observeLogPath ?? OBSERVED_LOG;
			mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
			if (!existsSync(path)) writeFileSync(path, "", { mode: 0o600 });
			chmodSync(path, 0o600);
			appendFileSync(
				path,
				`${JSON.stringify({
					at: new Date().toISOString(),
					kind: "voice-dropped",
					chat_id: message.chat?.id,
					from_id: message.from?.id,
					duration_s: message.voice?.duration ?? message.audio?.duration,
				})}\n`,
				"utf8",
			);
		} catch {
			// Observation never breaks the loop.
		}
	}

	/**
	 * Instant acknowledgement of an accepted operator voice note: a fixed phrase, spoken by
	 * local TTS to the chat (and topic) the note came from, else the same words as text.
	 * Called once per accepted note, only after admission, so an ignored note is never
	 * confirmed. In a group it follows the /voice toggle; in a DM a voice note is its own ask.
	 */
	private async ackVoice(
		chatId: string,
		threadId?: number,
		group = false,
		transcript?: Promise<string>,
	): Promise<void> {
		// Relevant phrase if the local transcript lands within the wait budget, else generic.
		const phrase = await ackForTranscript(transcript);
		let sent = false;
		if (!group || this.voiceEnabled) {
			try {
				this.gate.ttsStarted(phrase);
				const r = await (this.config.sendVoiceNote ?? sendVoiceNote)({
					text: phrase,
					voice: VOICE_BY_OFFICER.James,
					expectedChatId: chatId,
					...(group ? { explicitChat: chatId, threadId } : {}),
				});
				sent = r.sent;
			} catch {
				sent = false;
			} finally {
				this.gate.ttsEnded();
			}
		}
		if (sent) return;
		const prev = this.groupVoiceTurn;
		bindChatThread(chatId, threadId);
		try {
			await tgSend(this.config.telegramToken, chatId, phrase, "");
		} finally {
			bindChatThread(prev?.chatId ?? chatId, prev?.threadId);
		}
	}

	/**
	 * DM ack, after every refusal that can happen before the turn starts: a cloud runtime
	 * (voice refused) and a busy bot ("Still working", note not processed) get no ack.
	 */
	async ackDmVoice(chatId: number, transcript?: Promise<string>): Promise<void> {
		if (!voicePathIsLocal(this.config.env ?? process.env)) return;
		if (this.agentBusy) return;
		await this.ackVoice(String(chatId), undefined, false, transcript);
	}

	/** The topic of the group voice turn in flight, for the adapter and the spoken note. */
	private boundThread(): number | undefined {
		const gv = this.groupVoiceTurn;
		return gv && gv.chatId === this.replyChat() ? gv.threadId : undefined;
	}

	/** Terminal event for a group voice turn: drop the binding and the sticky origin (C-G5). */
	private endGroupVoiceTurn(): void {
		const gv = this.groupVoiceTurn;
		if (!gv) return;
		if (this.originChatId === gv.chatId) this.originChatId = null;
		if (this.voiceTurnChat === gv.chatId) {
			this.voiceTurnAt = 0;
			this.voiceTurnChat = null;
		}
		this.groupVoiceTurn = null;
		bindChatThread(gv.chatId, undefined);
	}

	/**
	 * The whole group voice path. Every drop happens before getFile: nothing is downloaded,
	 * transcribed or answered for anyone but the operator, in a listed group, replying to
	 * the bot, with a live voice note (C-G1 to C-G4, C-G13). No echo, no card, no mode, no
	 * judge, no slash command: the transcript is a plain prompt (C-G7 to C-G9).
	 */
	async handleGroupVoice(message: BridgeMessage): Promise<void> {
		const chat = message.chat;
		const token = this.config.telegramToken;
		const sender = this.senderCtx(message);
		const gate = this.gateConfig();
		const fromId = typeof message.from?.id === "number" ? String(message.from.id) : "";
		const voiceOperator = groupVoiceOperatorId();
		const dropped =
			!this.groupVoiceListed(chat) ||
			message.sender_chat !== undefined ||
			!voiceOperator ||
			fromId !== voiceOperator ||
			!isFlowOperator(this.flowOps(), message.from?.id) ||
			senderTier(sender, gate) !== "full" ||
			isForwardedLike(message) ||
			!message.voice ||
			!sender.replyToBot ||
			!groupAddressing("", sender, { username: this.botUsername }, gate).addressed;
		if (dropped) {
			this.observeVoiceDrop(message);
			return;
		}
		const voice = message.voice as NonNullable<BridgeMessage["voice"]>;
		const chatId = String(chat.id);
		const threadId =
			typeof message.message_thread_id === "number" ? message.message_thread_id : undefined;
		const row = (outcome: string) =>
			console.log(
				`[telegram-bridge] group voice turn ${JSON.stringify({
					at: new Date().toISOString(),
					chat: chatId,
					thread: threadId ?? null,
					from: fromId,
					duration_s: voice.duration,
					outcome,
				})}`,
			);
		// The refusals below go to the admitted operator only, with fixed text and the topic.
		const refuse = async (text: string) => {
			const open = this.groupVoiceTurn; // a turn in flight keeps its own binding
			bindChatThread(chatId, threadId);
			try {
				await tgSend(token, chatId, text, "");
			} finally {
				bindChatThread(open?.chatId ?? chatId, open?.threadId);
			}
		};
		if (
			typeof voice.duration !== "number" ||
			voice.duration > GROUP_VOICE_MAX_SECONDS ||
			typeof voice.file_size !== "number" ||
			voice.file_size > GROUP_VOICE_MAX_BYTES
		) {
			row("too-big");
			await refuse(GROUP_VOICE_TOO_BIG);
			return;
		}
		if (!voicePathIsLocal(this.groupEnv())) {
			row("needs-local");
			await refuse(VOICE_NEEDS_LOCAL);
			return;
		}
		const now = Date.now();
		const open = this.groupVoiceTurn;
		if ((open && now - open.at < GROUP_VOICE_INFLIGHT_MS) || this.agentBusy) {
			row("busy");
			await refuse(GROUP_VOICE_BUSY);
			return;
		}

		// Admitted. Bind this turn to its own chat and topic, never to a sticky field.
		this.groupVoiceTurn = { chatId, threadId, at: now, spoken: false };
		this.originChatId = chatId;
		bindChatThread(chatId, threadId);
		try {
			const startedAt = Date.now();
			const pending = this.transcribe(token, voice.file_id);
			await this.ackVoice(chatId, threadId, true, pending);
			await tgTyping(token, chatId);
			const transcript = await pending;
			console.log(transcriptionLogLine(transcript, Date.now() - startedAt));
			if (transcript.startsWith("[") || transcript.trim() === "") {
				const status = VOICE_SENTINELS.has(transcript) ? transcript : VOICE_UNPROCESSED;
				await tgSend(token, chatId, status, "");
				row("unprocessed");
				this.endGroupVoiceTurn();
				return;
			}
			this.voiceTurnAt = Date.now();
			this.voiceTurnChat = chatId;
			row("dispatched");
			await this.handleTelegramMessage(
				transcript,
				chat.id,
				this.senderCtx({ ...message, entities: undefined }),
				{
					plain: true,
					groupVoice: true,
				},
			);
		} catch (err) {
			row("error");
			console.error("[telegram-bridge] group voice turn failed:", scrubErr(err, token));
			this.endGroupVoiceTurn();
		}
	}

	/** Explicit operator ids for flow. Empty means flow is off (C2). */
	private flowOps(): string[] {
		return flowOperators(this.config.operatorUserIds);
	}

	/** The one controller for this bridge, or null when flow is off. */
	private realFlow(): FlowModeController | null {
		if (this.flowOps().length === 0) return null;
		this.flowReal ??= this.config.flowController ?? createFlowModeController();
		return this.flowReal;
	}

	/** An operator voice note in their own DM arms a spoken reply, once. */
	private noteVoiceTurn(message: BridgeMessage): void {
		// The same gate as flow: explicit operator, own private DM, live (not forwarded) note.
		if (classifyVoice(message, this.flowOps()) === "user-voice") {
			this.voiceTurnAt = Date.now();
			this.voiceTurnChat = String(message.chat.id);
		}
	}

	/**
	 * A live, unforwarded operator DM voice note goes through the capture gate (echo
	 * of our own speech is dropped) and then to the controller. Voice never raises:
	 * a spoken raise gets a pointer to /mode, never a confirm. Returns true when the
	 * note was a mode command and should not also become an agent turn.
	 */
	private async flowVoice(message: BridgeMessage, transcript: string): Promise<boolean> {
		const real = this.realFlow();
		if (!real || classifyVoice(message, this.flowOps()) !== "user-voice") return false;
		const now = Date.now();
		const u = this.gate.admit({ text: transcript, pttActive: true, startedAt: now, endedAt: now });
		if (!u) return false;
		const chat = { id: message.chat.id, type: message.chat.type };
		const to = String(chat.id);
		const o = real.hear(u);
		if (o.changed) {
			await tgSend(this.config.telegramToken, to, [o.say, o.screen].filter(Boolean).join(" "), "");
			return true;
		}
		if (o.asking && o.screen) {
			await tgSend(this.config.telegramToken, to, "Use /mode to switch.", "");
			return true;
		}
		if (o.asking) {
			await this.postProposal(chat);
			return true;
		}
		if (o.say) {
			await tgSend(this.config.telegramToken, to, o.say, "");
			return true;
		}
		// Not a phrase: the judge may propose a lowering, off the turn's critical path.
		void this.flowJudge(u, chat).catch(() => {});
		return false;
	}

	private async flowJudge(
		u: Parameters<FlowModeController["beginJudge"]>[0],
		chat: { id: number; type?: string },
	): Promise<void> {
		const real = this.realFlow();
		const model =
			this.config.judgeModel !== undefined
				? this.config.judgeModel
				: localSpokenModel(process.env, fetch, true);
		if (!real || !model) return;
		// The transcript reaches the judge model, so it passes the input gate first (#4530).
		if (
			(
				await gateInput(
					u.text,
					{ sessionId: `tg-${chat.id}`, channel: "telegram" },
					{ classifyOnly: true },
				)
			).handled
		)
			return;
		const ticket = real.beginJudge(u);
		if (!ticket) return;
		const ac = new AbortController();
		const timer = setTimeout(() => ac.abort(), JUDGE_TIMEOUT_MS);
		let raw: unknown = "timeout";
		try {
			raw = await model(buildJudgePrompt([u]), ac.signal);
		} catch {
			raw = "timeout";
		} finally {
			clearTimeout(timer);
		}
		const o = real.judgeResult(ticket, raw);
		if (o.asking) await this.postProposal(chat);
		else if (o.say) await tgSend(this.config.telegramToken, String(chat.id), o.say, "");
	}

	/** Send a card and bind its message id; a card that did not send leaves no token behind. */
	private async postCard(
		chatId: number,
		card: { text: string; keyboard: object; tokens: string[] } | null,
	): Promise<void> {
		if (!card) return;
		const sent = await this.tgPost("sendMessage", {
			chat_id: chatId,
			text: card.text,
			reply_markup: card.keyboard,
		});
		if (sent.ok && sent.messageId !== undefined) this.flowStore.bind(card.tokens, sent.messageId);
		else this.flowStore.drop(card.tokens);
	}

	private async postProposal(chat: { id: number; type?: string }): Promise<void> {
		const real = this.realFlow();
		if (!real || real.pendingProposal === null) return;
		const ctl = controllerFor(real);
		await this.postCard(chat.id, proposalCard(this.flowStore, chat, ctl, real.pendingProposal));
	}

	/** Seam for tests; production uses the local whisper pipeline. */
	transcribe: (token: string, fileId: string) => Promise<string> = transcribeVoice;

	/**
	 * Admission for a voice note, before anything is downloaded or transcribed:
	 * addressing, then tier. Sets the origin chat only once both pass.
	 */
	async admitVoice(message: BridgeMessage): Promise<boolean> {
		// A group never takes this path: handleGroupVoice has its own, narrower gate (C-G1).
		if (isGroupChatType(message.chat.type)) return false;
		const ctx = this.senderCtx(message);
		const cfg = this.gateConfig();
		if (!groupAddressing("", ctx, { username: this.botUsername }, cfg).addressed) return false;
		if (senderTier(ctx, cfg) !== "full") {
			await this.refuseDm(ctx, message.chat.id);
			return false;
		}
		this.originChatId = String(message.chat.id);
		return true;
	}

	/** Gate config: the allowlists plus our own username for /cmd@suffix checks. */
	private gateConfig(): SenderConfig {
		return { ...this.config, botUsername: this.botUsername };
	}

	/** Sender context from a raw message. Reply counts only on the bot's own id. */
	private senderCtx(message: BridgeMessage): SenderCtx {
		return {
			chatType: message.chat.type,
			fromId: message.from?.id,
			replyToBot: this.botId !== null && message.reply_to_message?.from?.id === this.botId,
			entities: message.entities,
			forwarded: isForwardedLike(message),
		};
	}

	/**
	 * One refusal per sender per hour, DM only, never echoing what was said.
	 * Keyed by user id and bounded; a failed send stays silent.
	 */
	private async refuseDm(sender: SenderCtx | undefined, chatId: number): Promise<void> {
		if (sender?.chatType !== "private" || typeof sender.fromId !== "number") return;
		const now = Date.now();
		const last = this.refusedDms.get(sender.fromId) ?? 0;
		if (now - last < 60 * 60 * 1000) return;
		this.refusedDms.delete(sender.fromId);
		this.refusedDms.set(sender.fromId, now);
		while (this.refusedDms.size > 256) {
			const oldest = this.refusedDms.keys().next().value;
			if (oldest === undefined) break;
			this.refusedDms.delete(oldest);
		}
		await tgSend(
			this.config.telegramToken,
			String(chatId),
			"Operator only for now. Ask James for access.",
			"",
		).catch(() => {});
	}

	/**
	 * Second, independent same-token check: ask Telegram who this token is.
	 * Refuses on any username listed in TELEGRAM_REFUSED_BOT_USERNAMES
	 * (comma separated, case-insensitive). If Telegram cannot be reached, group
	 * mode refuses (a check that skips is not a check); DM-only mode warns.
	 */
	private async assertNotOperatorBot(): Promise<void> {
		const group = (this.config.authorizedChatIds ?? [this.config.chatId]).some((id) =>
			id.startsWith("-"),
		);
		try {
			const res = await fetch(`${TELEGRAM_API}${this.config.telegramToken.trim()}/getMe`, {
				signal: AbortSignal.timeout(10000),
			});
			const me = (await res.json()) as {
				ok?: boolean;
				result?: { username?: string; id?: number };
			};
			this.botUsername = me.result?.username ?? null;
			this.botId = me.result?.id ?? null;
			const name = me.result?.username?.toLowerCase();
			const refused = (process.env.TELEGRAM_REFUSED_BOT_USERNAMES ?? "")
				.split(",")
				.map((u) => u.trim().replace(/^@/, "").toLowerCase())
				.filter(Boolean);
			if (me.ok && name && refused.includes(name)) {
				throw new Error(
					`refusing to start: getMe says this token belongs to @${name} (shared getUpdates lease).`,
				);
			}
			if (!me.ok) throw new Error("getMe not ok");
		} catch (err) {
			if (String(err).includes("refusing to start")) throw err;
			if (group) {
				throw new Error(
					"refusing to start in group mode: getMe could not verify the bot identity.",
				);
			}
			console.warn(
				"[telegram-bridge] getMe could not verify bot identity (DM-only mode, continuing)",
			);
		}
	}

	private isAuthorizedSender(chatType: string | undefined, fromId: number | undefined): boolean {
		return isSenderAuthorized(
			{ chatType, fromId },
			{ authorizedUserIds: this.config.authorizedUserIds },
		);
	}

	/**
	 * A sender outside the allowlist is observed, never answered: recorded to
	 * OBSERVED_LOG, no reply, no dispatch. Replying would let a group use the
	 * bot as an echo and tell strangers the bot is listening.
	 */
	private observeSender(update: TelegramUpdate): void {
		observeUnauthorized(update);
		console.warn(
			`[telegram-bridge] observed and dropped message from unauthorized sender ${update.message?.from?.id ?? "unknown"} in chat ${update.message?.chat?.id}`,
		);
	}

	private isAuthorizedChat(chatId: number): boolean {
		// The CONFIGURED chat, never replyChat(): this is the authorization
		// boundary, and an in-flight origin must never be able to authorize
		// itself. With no allowlist, the single configured chat is the rule.
		return isChatAuthorized(chatId, {
			authorizedChatIds: this.config.authorizedChatIds,
			chatId: this.config.chatId,
		});
	}

	private async handleTelegramMessage(
		text: string,
		chatId: number,
		sender?: SenderCtx,
		opts?: { plain?: boolean; groupVoice?: boolean },
	): Promise<void> {
		// Only respond to authorized chats. In local mode this is the
		// hard boundary that prevents a leaked token from driving the
		// daemon from a chat that isn't James's.
		if (!this.isAuthorizedChat(chatId)) {
			console.warn(`[telegram-bridge] rejected message from unauthorized chat ${chatId}`);
			return;
		}

		// Order: sender (poll loop), addressing, tier. Only after all three:
		// transcription, origin chat, typing, routing.
		const gate = this.gateConfig();
		if (sender) {
			const addr = groupAddressing(text, sender, { username: this.botUsername }, gate);
			if (!addr.addressed) return;
			text = addr.text;
		}

		// Group text is data. Parse once: the gate and every router below work
		// from the same cleaned text and the same commandOf() result.
		// A group voice transcript is data, never a command (C-G9): it skips the slash
		// parser entirely and needs only a full-tier sender.
		const plain = opts?.plain === true;

		// Input gate (#4530): a slash line that is not one of the bridge's own commands never
		// reaches the model, and is not mistaken for one the bridge refuses. A registry command
		// runs here and replies to the chat; an unknown name is answered "Unknown command".
		// A group voice transcript is data (C-G9), so it is only classified, never run.
		// Non-operator senders keep the refusal below; /cmd@examplebot_two is not ours to answer.
		const bridgeCmds: readonly string[] = [
			...OPEN_COMMANDS,
			...PRIVILEGED_COMMANDS,
			...OPERATOR_COMMANDS,
		];
		const slashCmd = commandOf(cleanText(text), this.botUsername);
		const notOurs = slashCmd === null && /^\s*\/\w+@/.test(cleanText(text));
		if (
			sender &&
			senderTier(sender, gate) === "full" &&
			(plain || (!notOurs && !(slashCmd && bridgeCmds.includes(slashCmd)))) &&
			classifyInput(cleanText(text), { sessionId: `tg-${chatId}`, channel: "telegram" }).kind ===
				"slash"
		) {
			const gated = await gateInput(
				cleanText(text),
				{ sessionId: `tg-${chatId}`, channel: "telegram" },
				{ classifyOnly: plain },
			);
			if (gated.handled) {
				await tgSend(this.config.telegramToken, String(chatId), gated.text ?? "", "").catch(
					() => {},
				);
				return;
			}
		}
		if (
			plain ? !sender || senderTier(sender, gate) !== "full" : !isCommandAllowed(text, sender, gate)
		) {
			console.warn(
				`[telegram-bridge] refused ${commandOf(cleanText(text), this.botUsername) ?? "prompt"} from ${sender?.fromId ?? "unknown"} in ${sender?.chatType ?? "unknown"} chat`,
			);
			// Silent in groups. In a DM, one reply per sender per hour.
			await this.refuseDm(sender, chatId);
			return;
		}
		text = cleanText(text);
		const cmd = plain ? null : commandOf(text, this.botUsername);
		// /cmd@<this bot> is ours (commandOf checked); the handlers below take the bare form.
		if (cmd) text = text.replace(/^(\s*\/[A-Za-z0-9_]+)@\w+/, "$1");
		const fullTier = !!sender && senderTier(sender, gate) === "full";

		// An authorised non-operator (prompt tier) may only reach /start, /status
		// and /help, and /start lists only those. They are answered straight to the chat they came from and never
		// touch originChatId, or they could redirect the operator's in-flight turn.
		if (sender && !fullTier) {
			let reply = "Operator only for now. Ask James for access.";
			if (cmd === "/start") {
				reply = greetingText({
					identity: vesselIdentity(),
					mode: this.multiStepEnabled ? "multi-step" : "legacy",
					commands: OPEN_COMMANDS,
				});
			} else if (cmd === "/status") {
				try {
					const res = await fetch(
						`${this.config.daemonUrl
							.replace("ws", "http")
							.replace("wss", "https")
							.replace(/:\d+/, ":18789")}/health`,
					);
					const health = await res.json();
					reply = `Status: ${health.status === "ok" ? "up" : "down"}`;
				} catch {
					reply = "Could not reach daemon health endpoint.";
				}
			} else if (cmd === "/help") {
				reply = "/status - up or down\n/help - this message";
				if (this.groupVoiceListed({ id: chatId, type: sender?.chatType })) {
					reply += `\n\n${R10_GROUP_NOTICE}`;
				}
			}
			await tgSend(this.config.telegramToken, String(chatId), reply, "").catch(() => {});
			return;
		}

		// Memory kill switch and erase. Operator only, private chat only, answered in place.
		if (cmd && (MEMORY_COMMANDS as readonly string[]).includes(cmd)) {
			const arg = text.replace(/^\S+\s*/, "");
			const reply = this.memory.command(cmd, arg, {
				chatId,
				chatType: sender?.chatType,
				fromId: sender?.fromId,
			});
			await tgSend(this.config.telegramToken, String(chatId), reply, "").catch(() => {});
			return;
		}

		// From here until the daemon's terminal event, this turn's output
		// belongs to this chat. Set before the first typing indicator so even
		// that lands in the right room.
		// Any other turn ends a group voice binding: its topic and spoken reply are not ours.
		if (!opts?.groupVoice) this.endGroupVoiceTurn();
		this.originChatId = String(chatId);
		this.turn = { chatId: String(chatId), operator: fullTier };
		if (this.daemonClient) this.daemonClient.turn = this.turn;

		// Show typing
		await tgTyping(this.config.telegramToken, this.replyChat());

		// CEO commands via CoS router (delegate, plan, review, goals, kill)
		if (this.cosRouter && cmd && COS_COMMANDS.includes(cmd) && (cmd !== "/status" || fullTier)) {
			const handled = await this.cosRouter.handleCommand(text, chatId);
			if (handled) return;
		}

		// Handle built-in commands
		if (cmd === "/start") {
			await tgSend(this.config.telegramToken, this.replyChat(), this.greeting(), "");
			return;
		}

		if (cmd === "/logs") {
			try {
				const { execSync } = await import("node:child_process");
				const logs = execSync(
					"tail -30 /root/.8gent/daemon.log 2>/dev/null || echo 'No log file'",
					{ encoding: "utf-8", timeout: 5000 },
				);
				await tgSend(
					this.config.telegramToken,
					this.replyChat(),
					`*Recent Logs*\n\`\`\`\n${logs.slice(-3000)}\n\`\`\``,
				);
			} catch {
				await tgSend(this.config.telegramToken, this.replyChat(), "Could not read logs.");
			}
			return;
		}

		if (cmd === "/unstick") {
			this.agentBusy = false;
			if (this.adapter) {
				await this.adapter.cancelCurrent("Reset by /unstick").catch(() => {});
			}
			await tgSend(
				this.config.telegramToken,
				this.replyChat(),
				"Cleared busy state. Ready for new messages.",
			);
			return;
		}

		if (cmd === "/cancel") {
			if (this.adapter) {
				const cancelled = await this.adapter.cancelCurrent();
				await tgSend(
					this.config.telegramToken,
					this.replyChat(),
					cancelled ? "Task cancelled." : "Nothing to cancel.",
				);
			} else {
				this.agentBusy = false;
				await tgSend(this.config.telegramToken, this.replyChat(), "Reset (legacy mode).");
			}
			return;
		}

		if (cmd === "/status") {
			try {
				const res = await fetch(
					`${this.config.daemonUrl
						.replace("ws", "http")
						.replace("wss", "https")
						.replace(/:\d+/, ":18789")}/health`,
				);
				const health = await res.json();
				if (!fullTier) {
					await tgSend(
						this.config.telegramToken,
						this.replyChat(),
						`Status: ${health.status === "ok" ? "up" : "down"}`,
					);
					return;
				}
				await tgSend(
					this.config.telegramToken,
					this.replyChat(),
					`*Eight Status*\nSessions: ${health.sessions}\nUptime: ${Math.round(health.uptime)}s\nStatus: ${health.status}`,
				);
			} catch {
				await tgSend(
					this.config.telegramToken,
					this.replyChat(),
					"Could not reach daemon health endpoint.",
				);
			}
			return;
		}

		if (cmd === "/mode") {
			await this.handleModeCommand(
				text
					.replace(/^\/mode(@\w+)?/i, "")
					.trim()
					.toLowerCase(),
				chatId,
				sender,
			);
			return;
		}

		if (cmd === "/voice") {
			await this.handleVoiceCommand(
				text
					.replace(/^\/voice(@\w+)?/i, "")
					.trim()
					.toLowerCase(),
			);
			return;
		}

		if (cmd === "/boardroom") {
			await this.handleBoardroom(text.replace(/^\/boardroom(@\w+)?/i, "").trim());
			return;
		}

		if (cmd === "/help") {
			await tgSend(
				this.config.telegramToken,
				this.replyChat(),
				[
					"*Eight - Telegram Bridge*",
					"",
					"Send any message, or a voice note, to start a multi-step task.",
					"",
					"/boardroom <topic> - all 8 officers deliberate, one message, one verdict",
					"/voice on|off - replies also arrive as a voice note",
					"/voice - show the current voice setting",
					"/mode - pick how I work (operator DM only)",
					"/status - Daemon health",
					"/cancel - Stop the current task",
					"/unstick - Reset busy state",
					"/delegate, /plan, /review, /goals, /kill - chief-of-staff commands",
					"/logs - Tail daemon logs",
					"/memoff, /memon, /memwipe - memory kill switch and erase (operator DM only)",
					"/help - This message",
					"",
					// In a group the private-chat transit sentence is false (C-G11).
					isGroupChatType(sender?.chatType)
						? this.groupVoiceListed({ id: chatId, type: sender?.chatType })
							? R10_GROUP_NOTICE
							: "Voice notes are off in this group."
						: R10_TRANSIT_NOTICE,
					"",
					"Your standing rules from ~/.claude/CLAUDE.md load on every turn. You do not have to ask for them.",
				].join("\n"),
			);
			return;
		}

		// A slash line the bridge's own handlers did not consume (a /delegate the router declined)
		// is classified here, on the raw user line, before any memory prefix can hide the slash.
		if (classifyInput(text, { sessionId: `tg-${chatId}`, channel: "telegram" }).kind === "slash") {
			const gated = await gateInput(
				text,
				{ sessionId: `tg-${chatId}`, channel: "telegram" },
				{ classifyOnly: plain },
			);
			if (gated.handled) {
				await tgSend(this.config.telegramToken, this.replyChat(), gated.text ?? "", "").catch(
					() => {},
				);
				return;
			}
		}

		// "in voice", "voice note", "say it": this reply goes out as a voice note (#5221).
		if (!plain && fullTier && asksForVoice(text)) {
			this.voiceTurnAt = Date.now();
			this.voiceTurnChat = String(chatId);
			this.voiceAsked = true;
		}

		// Operator memory: recall first (so a turn never recalls itself), then remember. Recalled
		// text rides only in the prompt prefix, never in session history or the task card.
		let memoryPrefix = "";
		if (!plain && !opts?.groupVoice && sender) {
			const mctx = {
				text,
				chatId,
				chatType: sender.chatType,
				fromId: sender.fromId,
				forwarded: sender.forwarded,
			};
			try {
				memoryPrefix = this.memory.recall(mctx);
				this.memory.record(mctx);
			} catch (err) {
				console.error(`[telegram-bridge] memory error: ${(err as Error).name}`);
			}
		}

		// Multi-step path: TaskRunner adapter owns the response message, edits
		// it as steps complete, and sends final files automatically.
		if (this.multiStepEnabled && this.adapter) {
			try {
				// The sender is the run's starter: only they may press its Cancel and Show steps.
				const starter = { fromId: sender?.fromId, chatType: sender?.chatType };
				await this.adapter.handleUserMessage(text, memoryPrefix || undefined, starter);
			} catch (err) {
				console.error(
					"[telegram-bridge] adapter error, falling back to legacy:",
					scrubErr(err, this.config.telegramToken),
				);
				await tgSend(
					this.config.telegramToken,
					this.replyChat(),
					`Adapter error: ${err instanceof Error ? err.message : String(err)}`,
				);
			}
			return;
		}

		// Legacy single-shot path (EIGHT_TG_LEGACY=1).
		if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
			await tgSend(
				this.config.telegramToken,
				this.replyChat(),
				"Daemon not connected. Reconnecting...",
			);
			await this.connectDaemon().catch(() => {});
			return;
		}

		if (this.agentBusy) {
			await tgSend(
				this.config.telegramToken,
				this.replyChat(),
				"Still working on the previous request. I'll get to this next.",
			);
			return;
		}

		this.agentBusy = true;
		this.origins.own();
		this.retryPrompt(text, 1);
	}

	// ── Voice mode ───────────────────────────────────────────────────

	/** `/voice`, `/voice on`, `/voice off`. Anything else prints the usage. */
	private async handleVoiceCommand(arg: string): Promise<void> {
		const send = (msg: string) => tgSend(this.config.telegramToken, this.replyChat(), msg);
		if (arg === "on" || arg === "off") {
			const state = writeVoiceState(arg === "on");
			this.voiceEnabled = state.enabled;
			await send(
				state.enabled
					? "Voice mode on. Replies come back as a voice note too, unless it is quiet hours or the answer is too long to be worth hearing."
					: "Voice mode off. Text only.",
			);
			return;
		}
		if (arg.length === 0) {
			const state = readVoiceState();
			this.voiceEnabled = state.enabled;
			await send(`Voice mode is ${state.enabled ? "on" : "off"}. Use /voice on or /voice off.`);
			return;
		}
		await send("Usage: /voice on, /voice off, or /voice to see the current setting.");
	}

	/**
	 * Speak a reply if voice mode says so. The text has already been sent, so
	 * every path here is best-effort and silent on failure: a broken audio
	 * stack must never cost him the answer.
	 */
	private async maybeSpeak(text: string, voice = this.cellVoice()): Promise<void> {
		// Only the chat that armed the arm may use or consume it: an overlapping group
		// reply neither speaks in the DM's place nor wastes its arm.
		// A group turn is judged against its own per-turn binding, not the sticky origin (C-G10).
		const gv = this.groupVoiceTurn;
		const mine = gv
			? !gv.spoken && this.voiceTurnChat === gv.chatId && gv.chatId === this.replyChat()
			: this.voiceTurnChat === this.replyChat();
		const answersVoice = mine && Date.now() - this.voiceTurnAt < VOICE_TURN_WINDOW_MS;
		const asked = mine && this.voiceAsked;
		if (mine) {
			this.voiceTurnAt = 0;
			this.voiceTurnChat = null;
			this.voiceAsked = false;
			if (gv) gv.spoken = true;
		}
		if (!this.voiceEnabled && !answersVoice) return;
		// /voice off silences the group, which the DM's arm-by-voice-note does not (C-G10).
		if (gv && !this.voiceEnabled) return;
		if (gv && !mine) return;
		// The full text is already on screen; what is spoken is a draft written for the ear.
		const draft = capAtSentence(
			await makeSpokenDraft(
				text,
				this.config.spokenModel !== undefined
					? this.config.spokenModel
					: localSpokenModel(process.env),
			),
			MAX_SPOKEN_CHARS,
		);
		const decision = decideVoice(draft, { enabled: true });
		if (!decision.speak) {
			console.log(`[telegram-bridge] not speaking (${decision.reason})`);
			return;
		}
		this.gate.ttsStarted(decision.text);
		const chat = this.replyChat();
		// A group is addressed explicitly: the TTS env file's chat id is the operator's DM.
		const thread = this.boundThread();
		const dest = gv
			? { explicitChat: gv.chatId, threadId: gv.threadId }
			: isGroupChatId(chat)
				? { explicitChat: chat, ...(thread !== undefined ? { threadId: thread } : {}) }
				: {};
		const result = await (this.config.sendVoiceNote ?? sendVoiceNote)({
			text: decision.text,
			voice,
			expectedChatId: chat,
			...dest,
		});
		this.gate.ttsEnded();
		if (!result.sent) {
			console.error(`[telegram-bridge] voice note failed: ${result.reason}`);
			// Asked for voice and could not give it: say so once, in plain words, text only.
			if (asked) await tgSend(this.config.telegramToken, chat, VOICE_NOT_SET_UP, "");
		}
	}

	/** This cell's own local voice, from its configured identity. Never a hosted voice. */
	private cellVoice(): string {
		const who = vesselIdentity()?.name;
		return (who && VOICE_BY_OFFICER[who]) || VOICE_BY_OFFICER.James;
	}

	// ── Boardroom ────────────────────────────────────────────────────

	/**
	 * `/boardroom <topic>` - the full eight-officer fan-out.
	 *
	 * One message for the whole run, edited in place. He can lock the phone.
	 * Only one run at a time: eight concurrent officer processes is already the
	 * machine's ceiling, and two overlapping runs would fight over the same
	 * message shape with no way to tell them apart in the chat.
	 */
	/**
	 * The online card. Plain text: the vessel name and role come from env and must not be parsed
	 * as Markdown. A group never gets it: eight cells restarting would post eight (#5221). In a
	 * group it goes to the log; a private chat still gets it.
	 */
	private async announceStartup(mode: string): Promise<void> {
		if (isGroupChatId(this.config.chatId)) {
			console.log(`[telegram-bridge] ${this.greeting(mode).split("\n")[0]}`);
			return;
		}
		await tgSend(this.config.telegramToken, this.config.chatId, this.greeting(mode), "");
	}

	/** Greeting by the vessel's own identity, listing the commands this bridge handles. */
	private greeting(mode?: string): string {
		return greetingText({
			identity: vesselIdentity(),
			mode: mode ?? (this.multiStepEnabled ? "multi-step" : "legacy"),
			commands: [...OPEN_COMMANDS, ...OPERATOR_COMMANDS],
		});
	}

	private async handleBoardroom(topic: string): Promise<void> {
		const send = (msg: string) => tgSend(this.config.telegramToken, this.replyChat(), msg);
		if (!topic) {
			await send("Usage: /boardroom <topic>. All 8 officers report, then one verdict.");
			return;
		}
		if (this.boardroomRunning) {
			await send("A boardroom run is already in flight. Wait for the verdict.");
			return;
		}
		this.boardroomRunning = true;
		const cwd = process.cwd();
		let messageId: number | null = null;

		try {
			const result = await runBoardroom(topic, {
				askOfficer: askOfficerViaClaude(cwd),
				askVerdict: askVerdictViaClaude(cwd),
				sendMessage: async (body) => {
					messageId = await this.sendTracked(body);
				},
				editMessage: async (body) => {
					if (messageId !== null) await this.editTracked(messageId, body);
				},
			});
			console.log(
				`[telegram-bridge] boardroom done: ${result.rows.filter((r) => r.status === "done").length}/${BOARD_ROSTER.length} in ${Math.round(result.elapsedMs / 1000)}s, ${result.edits} edits`,
			);
			if (result.verdict) await this.maybeSpeak(`Boardroom verdict. ${result.verdict}`);
		} catch (err) {
			console.error(
				"[telegram-bridge] boardroom failed:",
				scrubErr(err, this.config.telegramToken),
			);
			await send(`Boardroom failed: ${err instanceof Error ? err.message : String(err)}`);
		} finally {
			this.boardroomRunning = false;
		}
	}

	/** Send one message and return its id, so it can be edited in place. */
	private async sendTracked(text: string): Promise<number | null> {
		try {
			const res = await fetch(`${TELEGRAM_API}${this.config.telegramToken}/sendMessage`, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					chat_id: this.replyChat(),
					text,
					parse_mode: "Markdown",
					...NO_LINK_PREVIEW,
				}),
			});
			const data = await res.json();
			return data?.result?.message_id ?? null;
		} catch (err) {
			console.error(
				"[telegram-bridge] sendTracked failed:",
				scrubErr(err, this.config.telegramToken),
			);
			return null;
		}
	}

	/** Edit that one message. "not modified" is expected and not an error. */
	private async editTracked(messageId: number, text: string): Promise<void> {
		await fetch(`${TELEGRAM_API}${this.config.telegramToken}/editMessageText`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				chat_id: this.replyChat(),
				message_id: messageId,
				text,
				parse_mode: "Markdown",
				...NO_LINK_PREVIEW,
			}),
		}).catch(() => {});
	}

	/**
	 * Retry loop. Attempt 1 sends the prompt as is (2 min). If it ends without
	 * an answer (timed out, or came back empty) the chat is told once, plainly,
	 * which of the two happened and after how long.
	 *
	 * - Work that needs reading (research, review, check, comparison): one
	 *   retry of the SAME prompt with the full timeout, then stop. Tools and
	 *   budget are never cut. The retry resends the full prompt to a fresh
	 *   session; approvals still gate any step it repeats.
	 * - Anything else: a brief retry, then a no-tools retry, without further
	 *   notices.
	 *
	 * The last fallback says plainly that no answer was produced and why.
	 */
	private retryPrompt(originalText: string, attempt: number, ended?: AttemptEnd): void {
		const startedAt = attempt === 1 || !this._retryState ? Date.now() : this._retryState.startedAt;
		this._retryState = { text: originalText, attempt, startedAt };
		const plan = retryPlan(originalText, attempt, ended);

		if (plan.final) {
			this.agentBusy = false;
			tgSend(this.config.telegramToken, this.replyChat(), plan.final);
			return;
		}
		if (plan.notice) tgSend(this.config.telegramToken, this.replyChat(), plan.notice);

		// Send the prompt
		if (this.ws && this.ws.readyState === WebSocket.OPEN) {
			this.ws.send(
				JSON.stringify({
					type: "prompt",
					text: plan.prompt,
					...(this.turn ? { turn: this.turn } : {}),
				}),
			);
		}

		// Set timeout for this attempt
		const timer = setTimeout(() => {
			if (this.agentBusy) {
				// Create a new session to clear any stuck state
				this.freshSession();
				this.retryPrompt(originalText, attempt + 1, {
					reason: "timeout",
					elapsedMs: Date.now() - startedAt,
				});
			}
		}, plan.timeout);

		// Clear the timer if we get a response (handled by agentBusy being set to false)
		this._retryTimer = timer;
	}

	private _retryTimer: ReturnType<typeof setTimeout> | null = null;
	private _retryState: { text: string; attempt: number; startedAt: number } | null = null;

	/** The current attempt came back empty: drop its timer and move to the next retry step. */
	private failAttempt(): void {
		const state = this._retryState;
		if (this._retryTimer) {
			clearTimeout(this._retryTimer);
			this._retryTimer = null;
		}
		if (!state) return;
		this.freshSession();
		this.retryPrompt(state.text, state.attempt + 1, {
			reason: "empty",
			elapsedMs: Date.now() - state.startedAt,
		});
	}

	/** The operator's private chat with the bot (a DM chat id is the user id). */
	private operatorDm(): string | null {
		const ops =
			this.config.operatorUserIds && this.config.operatorUserIds.length > 0
				? this.config.operatorUserIds
				: this.config.authorizedUserIds?.slice(0, 1);
		return ops?.[0] ?? null;
	}

	private async sendApprovalRequest(payload: any, via: PendingApproval["via"]): Promise<void> {
		const { requestId, tool, input, sessionId } = payload;
		const now = Date.now();
		for (const [id, p] of this.pendingApprovals)
			if (p.expiresAt <= now) this.pendingApprovals.delete(id);
		// A card raised by a group turn goes to the operator's DM; the group
		// only hears that one is waiting.
		const turnChat =
			input && typeof input.chatId === "string" ? (input.chatId as string) : this.replyChat();
		const inGroup = turnChat.startsWith("-");
		const target = inGroup ? this.operatorDm() : turnChat;
		// Expire a little before the daemon does, so a press the card accepts is one the daemon still holds.
		const ttl = approvalTtlMs();
		const entry: PendingApproval = {
			tool,
			input,
			chatId: target ?? turnChat,
			sessionId,
			expiresAt: now + ttl - Math.min(5000, ttl / 10),
			via,
		};
		this.pendingApprovals.set(requestId, entry);

		// HTML with everything escaped, then plain text: a command full of
		// `_`, `*` or `<` must still reach the operator, or the turn waits in silence.
		const card = approvalCardText(tool, input, ttl);
		const rows = [
			[
				{ text: "Approve", callback_data: `approve:${requestId}` },
				{ text: "Deny", callback_data: `deny:${requestId}` },
			],
		];
		if (approvalParts(tool, input).allowable) {
			rows.push([
				{ text: "Allow this command in this chat", callback_data: `allowchat:${requestId}` },
			]);
		}
		const keyboard = { inline_keyboard: rows };
		let sent: { ok: boolean; messageId?: number } = { ok: false };
		// Never cut a command to fit: a card that cannot show it whole is not sent.
		if (target && card.length <= MAX_MSG_LENGTH) {
			sent = await this.tgPost("sendMessage", {
				chat_id: target,
				text: card.html,
				parse_mode: "HTML",
				...NO_LINK_PREVIEW,
				reply_markup: keyboard,
			});
			if (!sent.ok) {
				sent = await this.tgPost("sendMessage", {
					chat_id: target,
					text: card.plain,
					...NO_LINK_PREVIEW,
					reply_markup: keyboard,
				});
			}
		}
		if (sent.ok) {
			entry.messageId = sent.messageId;
			if (inGroup) {
				await tgSend(this.config.telegramToken, turnChat, "Approval needed, check your DM.", "");
			}
			return;
		}
		// Nobody can see it, so nobody can answer it: close it now, not after the TTL.
		this.pendingApprovals.delete(requestId);
		this.answerApproval(requestId, entry, false, { undelivered: true });
		await tgSend(
			this.config.telegramToken,
			turnChat,
			"Could not show an approval card, so the command was not run.",
			"",
		);
	}

	/** One Bot API call; ok only when Telegram accepted it. */
	private async tgPost(
		method: string,
		body: Record<string, unknown>,
	): Promise<{ ok: boolean; messageId?: number }> {
		try {
			const res = await fetch(`${TELEGRAM_API}${this.config.telegramToken}/${method}`, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify(body),
			});
			const data = (await res.json().catch(() => null)) as {
				ok?: boolean;
				result?: { message_id?: number };
			} | null;
			return { ok: res.ok && data?.ok !== false, messageId: data?.result?.message_id };
		} catch (err) {
			console.error(
				`[telegram-bridge] ${method} failed:`,
				scrubErr(err, this.config.telegramToken),
			);
			return { ok: false };
		}
	}

	/** Send a decision on the socket that owns the session; the daemon re-checks it. */
	private answerApproval(
		requestId: string,
		approval: PendingApproval,
		approved: boolean,
		opts: { scope?: "chat"; undelivered?: boolean; approver?: string } = {},
	): void {
		if (approval.via === "adapter" && this.daemonClient) {
			this.daemonClient.respondApproval(requestId, approved, opts);
		} else if (this.ws && this.ws.readyState === WebSocket.OPEN) {
			this.ws.send(JSON.stringify({ type: "approval:response", requestId, approved, ...opts }));
		}
	}

	/** The daemon closed a prompt with no answer: take the buttons away and say so. */
	private onApprovalClosed(payload: { requestId: string; outcome: string }): void {
		const approval = this.pendingApprovals.get(payload.requestId);
		if (!approval) return;
		this.pendingApprovals.delete(payload.requestId);
		void this.closeApprovalCard(
			approval,
			payload.outcome === "replaced"
				? "Replaced by a newer request. Nothing ran"
				: "Expired. Nothing ran",
		);
	}

	/**
	 * The daemon's verdict on an answer. The card changes only now, so it never
	 * claims "Approved" for an answer the daemon refused.
	 */
	private onApprovalResolved(r: { requestId?: string; ok?: boolean }): void {
		const waiting = r.requestId ? this.awaitingAck.get(r.requestId) : undefined;
		if (r.requestId) this.awaitingAck.delete(r.requestId);
		const chat = waiting?.approval.chatId ?? this.replyChat();
		if (r.ok && waiting) {
			void this.closeApprovalCard(waiting.approval, waiting.status);
			if (waiting.denied) tgSend(this.config.telegramToken, chat, "Denied. Nothing ran.", "");
			return;
		}
		if (r.ok) return;
		if (waiting) void this.closeApprovalCard(waiting.approval, "No longer live. Nothing ran");
		tgSend(this.config.telegramToken, chat, NOT_LIVE, "");
	}

	/**
	 * Default-mode prompts run on the adapter's own session, so its approval
	 * cards, closures and verdicts arrive on that socket, never on this.ws.
	 */
	private watchAdapterApprovals(client: DaemonClient): void {
		client.on("approval:required", (p) => {
			this.sendApprovalRequest(p, "adapter");
		});
		client.on("approval:closed", (p) => this.onApprovalClosed(p));
		client.on("approval:resolved", (r) => this.onApprovalResolved(r));
	}

	/** Replace a card's buttons with how it ended, keeping the command as the record. */
	private async closeApprovalCard(p: PendingApproval, status: string): Promise<void> {
		if (!p.messageId) return;
		await this.tgPost("editMessageText", {
			chat_id: p.chatId,
			message_id: p.messageId,
			text: `${status}: ${approvalParts(p.tool, p.input).command}`,
			...NO_LINK_PREVIEW,
		});
	}

	/** `/mode` and `/mode <name>`: operator DM only, and only with an explicit operator list. */
	private async handleModeCommand(arg: string, chatId: number, sender?: SenderCtx): Promise<void> {
		const real = this.realFlow();
		const inDm =
			sender?.chatType === "private" &&
			chatId === sender.fromId &&
			isFlowOperator(this.flowOps(), sender.fromId);
		if (!inDm || !real) {
			if (sender?.chatType === "private") {
				await tgSend(this.config.telegramToken, String(chatId), "Flow modes are off.", "");
			}
			return;
		}
		const named = (["act", "think", "quiet"] as FlowModeName[]).find((m) => m === arg);
		if (named) {
			const o = real.userSwitch(named, "user-slash");
			const line = [o.say, o.screen].filter(Boolean).join(" ") || `Mode is ${o.mode}.`;
			await tgSend(this.config.telegramToken, String(chatId), line, "");
			return;
		}
		const chat = { id: chatId, type: "private" };
		const ctl = controllerFor(real);
		await this.postCard(chatId, menuCard(this.flowStore, chat, ctl));
		// A restore card only because the operator asked for /mode, never because the judge did.
		if (real.snapshotMode !== null)
			await this.postCard(chatId, restoreCard(this.flowStore, chat, ctl));
	}

	/** One tap on a flow card. The tap, the token and the controller decide; nothing here reads the data as meaning. */
	private async handleFlowCallback(
		query: NonNullable<TelegramUpdate["callback_query"]>,
	): Promise<void> {
		const real = this.realFlow();
		const result = handleFlowTap(query, {
			store: this.flowStore,
			ctl: real ? controllerFor(real) : undefined,
			ops: this.flowOps(),
			log: (row: FlowLogRow) => console.log(`[flow] ${JSON.stringify(row)}`),
			// Decision answers become a user turn tagged "user-button" once the decision
			// source exists; until then they are dropped rather than invented.
			recordDecision: () => {},
		});
		await this.tgPost("answerCallbackQuery", {
			callback_query_id: query.id,
			text: result.say.slice(0, 190),
		});
		const msg = query.message;
		if (result.editTo && msg) {
			await this.tgPost("editMessageText", {
				chat_id: msg.chat.id,
				message_id: msg.message_id,
				text: result.editTo,
				reply_markup: { inline_keyboard: [] },
			});
		}
	}

	/**
	 * Strip the inline keyboard off a message once its choice has been made.
	 * Without this a resolved choice point keeps its buttons, which reads as
	 * "nothing happened" and invites the same tap again.
	 */
	private async clearKeyboard(messageId?: number): Promise<void> {
		if (!messageId) return;
		await fetch(`${TELEGRAM_API}${this.config.telegramToken}/editMessageReplyMarkup`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				chat_id: this.replyChat(),
				message_id: messageId,
				reply_markup: { inline_keyboard: [] },
			}),
		}).catch(() => {});
	}

	private async handleCallbackQuery(
		query: NonNullable<TelegramUpdate["callback_query"]>,
	): Promise<void> {
		// Inline-keyboard buttons are a control surface: approve or deny a
		// permission prompt, cancel a running task, drop conversation context.
		// They arrive as `callback_query` updates, which carry no
		// `update.message`, so the poll loop's allowlist check reads
		// `update.message?.chat?.id` as undefined and waves them through, and
		// `handleTelegramMessage` never sees them at all. That made buttons the
		// one inbound path with no chat-id check on it.
		//
		// Reaching it required the bot to have posted a keyboard into the
		// attacker's chat, which it does not do, so this was a latent hole
		// rather than a live one. It is closed here because the dispatch policy
		// now cites this handler as one of the three checks that justify
		// trusting the channel, and a cited control has to actually exist.
		//
		// Fails closed: a callback with no originating chat is rejected.
		// Flow cards use their own narrow gate (C9.1) and never reach the shared one below.
		if (isFlowCallback(query.data)) {
			await this.handleFlowCallback(query);
			return;
		}
		const originChatId = query.message?.chat?.id;
		// Approval cards for group turns live in the operator's DM, which need
		// not be on the chat allowlist: accept a tap there only from the operator.
		const approvalTap = /^(approve|deny|allowchat):/.test(query.data ?? "");
		const operatorDm =
			approvalTap &&
			query.message?.chat?.type === "private" &&
			originChatId === query.from?.id &&
			this.isOperator(query.from?.id);
		if (typeof originChatId !== "number" || (!this.isAuthorizedChat(originChatId) && !operatorDm)) {
			console.warn(
				`[telegram-bridge] rejected callback query from unauthorized chat ${originChatId ?? "unknown"}`,
			);
			return;
		}

		if (!this.isAuthorizedSender(query.message?.chat?.type, query.from?.id)) {
			console.warn(
				`[telegram-bridge] rejected callback query from unauthorized sender ${query.from?.id ?? "unknown"} in chat ${originChatId}`,
			);
			return;
		}

		const data = query.data || "";
		// Run status buttons (Cancel, Show steps) belong to whoever started the run, not to the
		// operator role: the adapter checks the presser and answers anyone else privately.
		if (this.adapter) {
			const parsed = parseCallbackData(data);
			if (parsed.prefix === CB_PREFIX.runCancel || parsed.prefix === CB_PREFIX.runSteps) {
				const result = await this.adapter.handleRunCallback(parsed.prefix, parsed.payload, {
					fromId: query.from?.id,
					chatType: query.message?.chat?.type,
					// Explicit operators only: the "no operators configured" fallback of isOperator is not a role.
					operator:
						typeof query.from?.id === "number" &&
						(this.config.operatorUserIds ?? []).includes(String(query.from.id)),
				});
				await fetch(`${TELEGRAM_API}${this.config.telegramToken}/answerCallbackQuery`, {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({
						callback_query_id: query.id,
						...(result.text ? { text: result.text, show_alert: result.alert === true } : {}),
					}),
				}).catch(() => {});
				return;
			}
		}
		// Consent is narrower than conversation: an allowlisted agent may be
		// mid-exchange in this room and still have no business approving a
		// tool call on the operator's machine.
		if (!this.isOperator(query.from?.id)) {
			console.warn(
				`[telegram-bridge] rejected button press from non-operator ${query.from?.id ?? "unknown"}`,
			);
			await fetch(`${TELEGRAM_API}${this.config.telegramToken}/answerCallbackQuery`, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					callback_query_id: query.id,
					text: "Only the operator can use these buttons.",
					show_alert: true,
				}),
			}).catch(() => {});
			return;
		}
		// A tap is a turn of its own: everything it triggers belongs here. Set
		// only now, after the chat, sender and operator checks have all passed,
		// so a stranger's tap cannot move where the operator's replies go.
		// An approval tap answers a card; it does not move the turn's chat.
		if (!approvalTap) this.originChatId = String(originChatId);
		const { prefix, payload } = parseCallbackData(data);
		const requestId = payload || data.split(":")[1] || "";

		// Answer the callback to remove the loading spinner
		await fetch(`${TELEGRAM_API}${this.config.telegramToken}/answerCallbackQuery`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ callback_query_id: query.id }),
		}).catch(() => {});

		// Multi-step task action callbacks (cancel / retry / continue / new / files).
		if (this.adapter) {
			if (prefix === CB_PREFIX.taskCancel) {
				await this.adapter.cancelCurrent();
				return;
			}
			if (prefix === CB_PREFIX.taskRetry) {
				await this.adapter.retryCurrent();
				return;
			}
			if (prefix === CB_PREFIX.taskContinue || prefix === CB_PREFIX.taskNew) {
				// Both buttons used to do the same nothing: reply with a line of
				// text and leave the keyboard on screen. Tapping changed no state,
				// so the choice point never resolved and there was no way past it.
				// Now the keyboard is cleared on tap, and the two buttons actually
				// differ - "New task" drops the conversation context.
				await this.clearKeyboard(query.message?.message_id);
				if (prefix === CB_PREFIX.taskNew) {
					this.freshSession();
					await tgSend(
						this.config.telegramToken,
						this.replyChat(),
						"Fresh start. Previous context dropped. What do you need?",
					);
				} else {
					await tgSend(
						this.config.telegramToken,
						this.replyChat(),
						"Still here, context kept. Go on.",
					);
				}
				return;
			}
		}

		const action = prefix;
		if (action !== "approve" && action !== "deny" && action !== "allowchat") return;
		const approval = this.pendingApprovals.get(requestId);
		if (!approval) {
			// A second press, or a press on a card that was replaced or expired.
			await tgSend(this.config.telegramToken, String(originChatId), NOT_LIVE, "");
			return;
		}
		// An approval belongs to the chat that was asked. With several chats
		// allowlisted, being in ANY of them is not permission to answer a
		// prompt raised in another one.
		if (approval.chatId !== String(originChatId)) {
			console.warn(
				`[telegram-bridge] rejected callback for a prompt raised in another chat (${approval.chatId})`,
			);
			return;
		}
		this.pendingApprovals.delete(requestId);
		if (Date.now() >= approval.expiresAt) {
			await this.closeApprovalCard(approval, "Expired. Nothing ran");
			await tgSend(this.config.telegramToken, String(originChatId), NOT_LIVE, "");
			return;
		}

		const approved = action !== "deny";
		const scope = action === "allowchat" ? "chat" : undefined;
		// The card changes when the daemon confirms (onApprovalResolved).
		this.awaitingAck.set(requestId, {
			approval: { ...approval, messageId: approval.messageId ?? query.message?.message_id },
			status: scope
				? "Allowed this command in this chat"
				: approved
					? "Approved"
					: "Denied. Nothing ran",
			denied: !approved,
		});
		this.answerApproval(requestId, approval, approved, {
			...(scope ? { scope } : {}),
			approver: String(query.from?.id ?? ""),
		});
	}

	stop(): void {
		this.polling = false;
		this.pollAbort?.abort();
		if (this.watchdogTimer) clearInterval(this.watchdogTimer);
		this.watchdogTimer = null;
		this.adapter?.close();
		this.adapter = null;
		this.daemonClient?.close();
		this.daemonClient = null;
		this.sessionStore?.flush();
		if (this.ws) {
			this.ws.close();
			this.ws = null;
		}
	}
}

/** Comma-separated env list to trimmed, non-empty strings. */
function splitIds(raw: string | undefined): string[] {
	return (raw || "")
		.split(",")
		.map((s) => s.trim())
		.filter((s) => s.length > 0);
}

// ── Local-mode programmatic launcher ─────────────────────────────────

const TELEGRAM_TOKEN_SPEC: BotTokenSpec = {
	envVar: "TELEGRAM_BOT_TOKEN",
	credentialName: "telegram-bot-token",
};
const EIGHT_TOKEN_SPEC: BotTokenSpec = {
	envVar: "EIGHT_BOT_TOKEN",
	credentialName: "eight-bot-token",
};

/**
 * Start the Telegram bridge wired against the local-mode daemon.
 *
 * Reads:
 *   - telegram-bot-token              required: credential file or TELEGRAM_BOT_TOKEN (see bot-token.ts)
 *   - TELEGRAM_AUTHORIZED_CHAT_IDS    required, comma-separated allowlist
 *
 * Always connects to ws://127.0.0.1:<port> regardless of DAEMON_URL, so a
 * stale Fly URL in the env can't accidentally redirect a local bridge to
 * a remote vessel.
 *
 * Throws on missing env so the daemon launcher can surface the failure
 * loudly rather than silently running an unauthenticated bridge.
 */
export async function startLocalTelegramBridge(opts: {
	port: number;
}): Promise<TelegramDaemonBridge> {
	const token = loadBotToken(TELEGRAM_TOKEN_SPEC);
	if (!token) {
		throw new Error("TELEGRAM_BOT_TOKEN is required to start the local Telegram bridge");
	}
	const allowlistRaw = process.env.TELEGRAM_AUTHORIZED_CHAT_IDS || "";
	const authorizedChatIds = allowlistRaw
		.split(",")
		.map((s) => s.trim())
		.filter((s) => s.length > 0);
	if (authorizedChatIds.length === 0) {
		throw new Error("TELEGRAM_AUTHORIZED_CHAT_IDS must list at least one chat_id for local mode");
	}
	assertNotOperatorToken(token, process.env, undefined, authorizedChatIds);
	// The first allowlisted chat is the default destination for outbound
	// messages. Inbound messages from any chat in the allowlist are
	// accepted; everything else is dropped in handleTelegramMessage.
	const primaryChatId = authorizedChatIds[0];

	const bridge = new TelegramDaemonBridge({
		telegramToken: token,
		chatId: primaryChatId,
		daemonUrl: `ws://127.0.0.1:${opts.port}`,
		authToken: process.env.DAEMON_AUTH_TOKEN,
		devGroupId: process.env.TELEGRAM_DEV_GROUP_ID,
		authorizedChatIds,
		authorizedUserIds: splitIds(process.env.TELEGRAM_AUTHORIZED_USER_IDS),
		operatorUserIds: splitIds(process.env.TELEGRAM_OPERATOR_USER_IDS),
	});
	await bridge.start();
	return bridge;
}

export { TelegramDaemonBridge };

// ── Entry point ──────────────────────────────────────────────────────

if (import.meta.main) {
	// BOT_NAME selects which env-var pair holds this bridge's credentials.
	// the default reads TELEGRAM_BOT_TOKEN / TELEGRAM_CHAT_ID — existing
	// behaviour. "eightgent" reads EIGHT_BOT_TOKEN / EIGHT_CHAT_ID, matching the
	// 8gi-governance webhook convention so a single secrets file can drive both
	// bridges without per-service variable mapping.
	const botName = (process.env.BOT_NAME || "").toLowerCase();
	const tokenVar = botName === "eightgent" ? "EIGHT_BOT_TOKEN" : "TELEGRAM_BOT_TOKEN";
	const chatVar = botName === "eightgent" ? "EIGHT_CHAT_ID" : "TELEGRAM_CHAT_ID";
	const token = loadBotToken(
		botName === "eightgent" ? EIGHT_TOKEN_SPEC : TELEGRAM_TOKEN_SPEC,
	);
	const chatId = process.env[chatVar];

	if (!token || !chatId) {
		console.error(`[telegram-bridge] ${tokenVar} and ${chatVar} required`);
		process.exit(1);
	}
	console.log(`[telegram-bridge] BOT_NAME=${botName || "default"} (reading ${tokenVar})`);
	// The 8gent bot must never share the operator bot token (one getUpdates lease).

	const authorizedChatIds = splitIds(process.env.TELEGRAM_AUTHORIZED_CHAT_IDS);
	const authorizedUserIds = splitIds(process.env.TELEGRAM_AUTHORIZED_USER_IDS);
	const operatorUserIds = splitIds(process.env.TELEGRAM_OPERATOR_USER_IDS);
	const chatsToWatch = authorizedChatIds.length > 0 ? authorizedChatIds : [chatId];
	// Any bridge with a group allowlisted, and the eightgent bridge always.
	if (botName === "eightgent" || chatsToWatch.some((id) => id.startsWith("-"))) {
		assertNotOperatorToken(token, process.env, undefined, chatsToWatch);
	}
	if (authorizedUserIds.length === 0 && chatsToWatch.some((id) => id.startsWith("-"))) {
		console.warn(
			"[telegram-bridge] a group chat is allowlisted but TELEGRAM_AUTHORIZED_USER_IDS is empty: every sender in that group will be refused",
		);
	}
	const bridge = new TelegramDaemonBridge({
		telegramToken: token,
		chatId,
		daemonUrl: process.env.DAEMON_URL || "ws://localhost:18789",
		authToken: process.env.DAEMON_AUTH_TOKEN,
		devGroupId: process.env.TELEGRAM_DEV_GROUP_ID,
		authorizedChatIds: authorizedChatIds.length > 0 ? authorizedChatIds : undefined,
		authorizedUserIds: authorizedUserIds.length > 0 ? authorizedUserIds : undefined,
		operatorUserIds: operatorUserIds.length > 0 ? operatorUserIds : undefined,
	});

	bridge.start().catch((err) => {
		console.error("[telegram-bridge] fatal:", err);
		process.exit(1);
	});

	process.on("SIGTERM", () => bridge.stop());
	process.on("SIGINT", () => bridge.stop());
}
