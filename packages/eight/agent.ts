/**
 * 8gent Code - Agent Core
 *
 * The main agent orchestrator. Powered by the Vercel AI SDK via packages/ai.
 * Uses ToolLoopAgent for the agentic loop instead of a manual while loop.
 *
 * v2: Emits step_start/step_end/assistant_content session entries with
 * full AI SDK data (finishReason, reasoning, detailed token usage, etc.)
 */

import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { type ModelMessage, asSchema, jsonSchema, tool as sdkTool } from "ai";
import type { FormattingStop } from "../ai/draft-constraints";
import {
	type HarnessProfile,
	harnessNoThink,
	harnessProfileLine,
	resolveHarnessProfile,
} from "../ai/harness-profile";
import { notePlanTask } from "../ai/plan-file";
import { postMessageAvailable } from "../ai/post-message";
import {
	firstReplyLog,
	modelSupportsVision,
	prefixMeterSink,
	shouldDeclareTools,
} from "../ai/text-tool-endpoint";
import {
	emptyReplyNote,
	emptyReplyStall,
	isEmptyReplyNote,
	splitToolImageAttachment,
	stripDoneMarker,
} from "../ai/text-tool-loop";
import { type ToolSpec, buildToolSystemPrompt } from "../ai/text-tools";
import { agentTools } from "../ai/tools";
import { createBudgetDrain, resolveTurnBudgetMs } from "../ai/turn-budget";
import { ensureIndexed as astEnsureIndexed } from "../ast-index";
import { loggableToolArgs } from "../computer/desktop-approval";
import { newModelId } from "../core/model-id";
import { unattended } from "../core/one-yes";
import {
	ExtensionHost,
	type ExtensionLoadResult,
	defaultExtensionsDir,
	getExtensionManager,
} from "../extensions";
import { screenLocateOffered } from "../eyes/ground/screen-locate";
import { type HookManager, getHookManager } from "../hooks";
import { type InfiniteRunner, type InfiniteState, createInfiniteRunner } from "../infinite";
import type { HedgeCandidate } from "../kernel/hedge-executor";
import { KernelManager } from "../kernel/manager";
import { getLSPManager } from "../lsp";
import { extractAutoMemories, getMemoryManager } from "../memory";
import { meBlockForTurn } from "../memory/me.js";
import {
	generateSessionSummary,
	recallGlobalMemoriesSync,
	recallPriorSessionsSync,
	writeSessionToKG,
} from "../memory/session-kg.js";
import { couldHaveReadSyncedNotes } from "../memory/synced-notes-state";
import {
	AgentDepthError,
	currentAgentDepth,
	currentNotesGate,
	processAgentDepthRefusal,
	runAsParentSession,
} from "../orchestration/index";
import {
	CONTEXT_WINDOW_FLOOR,
	capabilityToolMode,
	knownContextWindow,
	ollamaContextWindowLookup,
	publishedContextWindow,
} from "../orchestration/local-model-detect";
import { type OrchestratorBus, getOrchestratorBus } from "../orchestration/orchestrator-bus";
import { pinFromConfig, runWithProviderPin } from "../orchestration/provider-pin";
import { shownName } from "../core/shown-name";
import { askHeldCall, heldCallText, staysOnThisComputer } from "../permissions/held-call";
import { runAsHeldReader } from "../permissions/held-files";
import { getPermissionManager, isInfiniteMode } from "../permissions/index";
import {
	effectivePermissionMode,
	runWithPermissionHolder,
	systemOneEnvFor,
} from "../permissions/permission-mode";
import { ImportedNotesGate } from "../permissions/imported-notes";
import { auditPrivacyRefusal, forceLocalModel, privacyGate } from "../permissions/privacy-router";
import {
	ReadScope,
	addReadAllowDir,
	allowReadsFromPrompt,
	readCardsShown,
	runInReadScope,
	takeBoundaryStop,
} from "../permissions/read-allow";
import { desktopLeavesGate, newSendTurn, rentedGate } from "../permissions/send-gate";
import { startSystemOneWarmup } from "../permissions/system-one-gate";
import { hasTuiApprovalHandler, requestTuiApproval } from "../permissions/tui-approval-channel";
import { type ProactivePlanner, getProactivePlanner } from "../planning/proactive-planner";
import { type ProviderName as ProviderRegistryName, getProviderManager } from "../providers";
import {
	type FailoverChannel,
	type FailoverEntry,
	ModelFailover,
	NoAllowedProviderError,
	NoCredentialedProviderError,
} from "../providers/failover";
import { localProviderEndpoint, modelOnDevice } from "../providers/local-providers";
import { decideRoute, readPolicyState, recordCall } from "../providers/locality";
import { callLocalModelWithReroute, resolveToolCapableModel } from "../providers/model-reroute";
import { extractBranchName, extractCommitHash } from "../reporting";
import { type RunLogEntry, appendRun } from "../reporting/runlog";
import { getVaultOrNull } from "../secrets";
import { type HeartbeatAgents, getHeartbeatAgents } from "../self-autonomy/heartbeat";
import { OnboardingManager } from "../self-autonomy/onboarding";
import type {
	AgentInfo,
	ContentPart,
	DetailedTokenUsage,
	Environment,
} from "../specifications/session/index.js";
import { SessionWriter } from "../specifications/session/writer.js";
import { getActiveTelegramBot, startTelegramBot } from "../telegram";
import {
	LOCAL_BROWSER_PROFILE,
	browserProfileWarning,
	browserWithheldNote,
	localBrowserTools,
	setDefaultLocalProfile,
} from "../tools/eight-browser";
import { type Evidence, EvidenceCollector, summarizeEvidence } from "../validation/evidence";
import { reviewTurn, turnReviewEnabled } from "../verify/turn-review";
import { isNoToolScope, isVerbatimScope } from "./agent-scopes";
import { type Settings, computeAutoTune } from "./auto-tune";
import { createClient } from "./clients";
import {
	CompactionRecorder,
	CompactionUndo,
	type CompressionStage,
	DEFAULT_PROACTIVE_CONFIG,
	ProactiveCompression,
	type ProactiveResult,
	compactHistory,
	compactHistoryNow,
	estimateMessageTokens,
} from "./compaction";
import { fixCompletedLine } from "./completed-line";
import { asksForCommit, completionSelfCheckNudge, gitSnapshot } from "./completion-selfcheck";
import { recordRanCommand } from "./done-gate";
import { continueEmptyTurn } from "./empty-turn-continue";
import { Friction, withFriction } from "./friction";
import { readGitBranch } from "./git-branch";
import {
	type RepoSnapshot,
	type ToolLedgerEntry,
	denialIsCause,
	enforceAgenticHonesty,
	isErrorToolResult,
	readRepoSnapshot,
} from "./honesty";
import { projectInstructionsSection } from "./instruction-loader";
import { getModeManager } from "./modes";
import { needsPlanningGate as promptNeedsPlanningGate } from "./planning-gate";
import { isLocalProvider } from "./registry";
import {
	HOME_CHAT_NOTE,
	isHarnessSource,
	isHomeChat,
	isSelfQuestion,
	loadSlashFacts,
	selfQuestionNote,
} from "./self-questions";
import { SMALL_TALK_NOTE, isGreeting, isSmallTalk } from "./small-talk";
import { replyIsTextToolCall } from "./text-call-fallback";
import { verifyNudgeFor } from "./verify-gate";
import { buildWelcome, gatherWelcomeFacts } from "./welcome";

import type { ThinkingSetting } from "../providers/thinking-request";
import {
	mayMoveToProvider,
	pinnedProviderError,
	providerConfigForStep,
} from "./failover-provider-config";
import {
	localCatalogOmissions,
	localDelegationTools,
	localPlanTools,
	planningGateInstruction,
} from "./local-tool-scope";
import {
	type TurnFailureReason,
	describeLocalTurnFailure,
	failedTurnRunEntry,
} from "./local-turn-error";
import { OutputGate, isOutputGateEnabled } from "./output-gate";
import { PreToolRouter, type RouterDecision, formatPreFetchedContext } from "./pre-tool-router";
import { DEFAULT_SYSTEM_PROMPT } from "./prompt";
import { ORCHESTRATOR_SEGMENT, buildOrchestratorContext } from "./prompts/orchestrator-prompt";
import {
	FOLDER_NOTE,
	LOCAL_LOGIN_NOTE,
	LOCAL_SERVER_CURL_SHORT,
	NARRATION_NOTE,
	SCRATCH_DIR_NOTE,
	SLIDES_TO_VIDEO_NOTE,
	TICKET_FILE_NOTE,
	buildToolCatalogSegment,
	environmentNote,
	isPlainHome,
	workingProjectNote,
} from "./prompts/system-prompt";
import {
	classifyPrompt,
	installedModelsFor,
	pickQuickModel,
	quickLaneEnabled,
	quickMessages,
	runQuickAnswer,
} from "./quick-answer";
import { createSessionScratch, removeSessionScratch, sessionScratchNote } from "./session-scratch";
import { SessionStore } from "./session-store";
import { SessionSyncManager } from "./session-sync";
import {
	DONE_GATE_FIELD,
	TEST_CLAIM_NUDGE,
	isDoneGateEnabled,
	testClaimViolation,
} from "./test-claim-gate";
import {
	type ThinkingDecision,
	decideThinking,
	filesNamedIn,
	readOwnerThinkingSetting,
} from "./thinking-decider";
import {
	type CheckpointMeta,
	type RestoredCheckpoint,
	TimeTravelStore,
	checkpointEveryFromEnv,
	checkpointReadNotes,
} from "./timetravel/checkpoint-store";
import { ToolLoopDetector, isQuietSuccess } from "./tool-loop-detector";
import { keepToolOutput } from "./tool-output";
import { ToolRegistry, getDeferredToolSegment } from "./tool-registry";
import { ToolExecutor, messageBoardroomOn } from "./tools";
import { TurnJournal } from "./turn-journal";
import {
	type ProgressWatch,
	resolveRequestTimeoutMs,
	resolveStallMs,
	resolveStepCeilingMs,
	resolveStreamIdleMs,
	resolveTurnTimeoutMs,
	withProgressTimeout,
	withTurnTimeout,
} from "./turn-timeout";
import type {
	AgentConfig,
	AgentEventCallbacks,
	AgentGuardEvent,
	AgentRetryEvent,
	ReadyCheck,
	TurnThinking,
} from "./types";
import { VisionInterpreter, oneLineError } from "./vision-interpreter";
import { isKnownVisionModel } from "./vision-router";

// Proactive questioning — asks clarifying questions before executing vague tasks
import {
	type ProactiveGatherer,
	createGatherer,
	formatQuestion,
	needsClarification,
} from "../proactive";

import { resolveHome } from "../core/home";
import { BRAND } from "../personality/brand.js";
// Personality voice — the infinite gentleman
import {
	COMPLETION_PHRASES,
	ERROR_PHRASES,
	GREETINGS,
	PERSONALITY,
	flavorResponse,
	wantsBareReply,
	voice as personalityVoice,
} from "../personality/voice.js";
import {
	CONTEXT_NOTE_HEADER,
	type SentSections,
	contextNote,
	harnessNote,
	withStyleReminder,
} from "./context-note";
import { downscaleNote } from "./image-fit";
import { layoutMeasureLine } from "./layout-measure";
import {
	ObservationPacker,
	ObservationStore,
	observationPackEnabled,
	readOutputTool,
} from "./observation-pack";

// Workflow validation — BMAD plan-validate loop + Kanban tracking
// (PlanValidateLoop import removed in v0.11.1 — was never used at runtime.)
import {
	type Mad8Task,
	PROACTIVE_SYSTEM_ADDITION,
	type Step,
	classifyTaskSize,
	decomposeTask,
	formatPlan,
	generateAcceptanceCriteria,
	getKanbanBoard,
	parsePlanFromResponse,
} from "../workflow";

// AI SDK imports
import {
	type EightAgentConfig,
	type ProviderConfig,
	type ProviderName,
	type StepFinishEvent,
	createEightAgent,
	createModel,
	createRuntimeParams,
	getRuntimeParams,
} from "../ai";
import {
	type TextTool,
	type TextToolUsage,
	buildTextToolCall,
	needsTextTools,
	resolveTextToolEndpoint,
	runTextToolAgent,
	toOpenAiV1Base,
	toolDefsToSpecs,
} from "../ai";
import { isChatOnly } from "../ai/chat-only";
import { CARRY_ON_SILENT_CALLS, resolveSilentCalls } from "../ai/silent-calls";
import { type TurnLimits, resolveTurnLimits, resolveTurnTokens } from "../ai/turn-guards";
import { resolveUselessStreak } from "../ai/useless-streak";
import { cdPrefixShape } from "../permissions/cd-prefix";
import { sanitizeShellCommand } from "../permissions/shell-sanitizer";
import { isShellToolName } from "../permissions/shell-tools";
import { scrub } from "./secret-scanner";
import { UsageLedger } from "./usage-ledger";
import { minimalPrompt } from "./prompts/minimal-prompt";

/** One warning per process for a bad EIGHT_BROWSER_PROFILE (#3622). */
let browserProfileWarned = false;

/** At most this many steers wait at once (D1); more are refused. */
export const MAX_STEERS = 8;
/** Largest steer accepted, in UTF-8 bytes. */
export const MAX_STEER_BYTES = 16 * 1024;

/**
 * Did the harness refuse this call before it ran (#3409)? Decided from the
 * call itself, never from the tool's output: a command that ran can print
 * "[BLOCKED] x" and an MCP server can return any text, so an output marker
 * would let executed calls slip out of the circuit breaker's budget. Only
 * run_command has a refusal decidable from its input: the shell sanitizer is
 * a pure function of the command string, and both tool paths run it before
 * executing anything (ToolExecutor.runCommand, packages/ai/tools.ts
 * runCommand). Every other refusal still counts as a call, as before #3409.
 */
export function refusedBeforeRun(toolName: string, args: Record<string, unknown>): boolean {
	if (!isShellToolName(toolName)) return false;
	const command = args.command;
	if (typeof command !== "string") return false;
	const kind = toolName === "powershell" ? "powershell" : undefined;
	// A leading `cd <folder> &&` runs the rest (#3199); judged by shape alone, so a folder
	// the executor later refuses still counts as a call, never the other way round.
	const runs = kind ? undefined : cdPrefixShape(command)?.rest;
	return !sanitizeShellCommand(runs ?? command, process.platform, kind).safe;
}

/**
 * The notes from the tool catalog a headless run keeps: internet, narration
 * through `speak`, scratch dir, slides to video. Same wording as the catalog.
 */
const HEADLESS_WEB_NOTE =
	"**When asked to do anything involving external info, current events, documentation, or URLs: call `web_search` or `web_fetch`. Do not claim you have no internet access: you do.**";
const HEADLESS_TOOL_NOTES = [
	HEADLESS_WEB_NOTE,
	NARRATION_NOTE,
	FOLDER_NOTE,
	TICKET_FILE_NOTE,
	SCRATCH_DIR_NOTE,
	SLIDES_TO_VIDEO_NOTE,
	LOCAL_SERVER_CURL_SHORT,
	LOCAL_LOGIN_NOTE,
].join("\n");
const headlessToolNotes = (): string => `${HEADLESS_TOOL_NOTES}\n${environmentNote()}`;

/**
 * Can a model on the native AI SDK path see the image attached to the prompt
 * (#4287)? A provider declared in providers.json with supportsVision says so
 * for whatever it serves; otherwise the model name decides, through the same
 * family list the vision router uses. A built-in provider's flag alone is not
 * enough: OpenRouter is marked vision-capable but serves text-only models too.
 */
export function nativePromptSeesImage(
	provider: { declared?: boolean; supportsVision?: boolean } | undefined,
	model: string,
): boolean {
	if (provider?.declared === true && provider.supportsVision === true) return true;
	return isKnownVisionModel(model);
}

/**
 * Put the prompt's image (a data URL) on the user message that carries the
 * prompt text, as an AI SDK image part, for this request only (#4287). The
 * prompt is matched by its text because harness notes follow it as user
 * messages; with no match the last user message takes it. History is untouched.
 */
export function withPromptImage(
	messages: Array<{ role: "user" | "assistant"; content: string }>,
	promptText: string,
	image: string | null,
): ModelMessage[] {
	const parsed = image ? /^data:([^;,]+);base64,(.+)$/s.exec(image) : null;
	if (!parsed) return messages;
	let target = -1;
	for (let i = messages.length - 1; i >= 0; i--) {
		if (messages[i].role !== "user") continue;
		if (target < 0) target = i;
		if (messages[i].content === promptText) {
			target = i;
			break;
		}
	}
	if (target < 0) return messages;
	const out: ModelMessage[] = [...messages];
	out[target] = {
		role: "user",
		content: [
			{ type: "text", text: messages[target].content },
			{ type: "image", image: parsed[2], mediaType: parsed[1] },
		],
	};
	return out;
}

/**
 * Decide whether Agent.chat() should drive tools through the harness-side text
 * protocol instead of the AI SDK native tool loop. Mirrors bin/8gent.ts
 * chatCommand: lmstudio/ollama are the tool-incapable local providers whose
 * served chat templates 400 on a native `tools` payload. EIGHT_TEXT_TOOLS is an
 * explicit override: "1"/"true" forces text tools on for any provider, "0"/
 * "false" forces it off. Built on the pure needsTextTools gate so the single
 * source of truth for the native-vs-text decision stays in packages/ai.
 */
/**
 * The base URL createModel should receive, for the shape this provider actually speaks.
 *
 * An /anthropic endpoint is not an OpenAI base: the OpenAI path appends /chat/completions to it and
 * gets a 404. Rather than silently rewriting someone's endpoint into a different shape, this returns
 * the base that belongs to the resolved shape and refuses when the two disagree - a named error at
 * construction beats a 404 three layers down.
 */
function openAiBaseForShape(baseUrl: string, providerName: string): string {
	type WireShape = typeof import("../ai/wire-shape");
	const { wireShapeFor, mismatchMessage } = require("../ai/wire-shape") as WireShape;
	const shape = wireShapeFor({ name: providerName, baseUrl });
	const problem = mismatchMessage({ name: providerName, baseUrl }, shape);
	if (problem) throw new Error(problem);
	// createModel speaks the OpenAI-compatible shape only, and Ollama serves that shape at /v1, so
	// an ollama base gets the /v1 root as an openai one does. Without it every native request with
	// a session base went to <host>/chat/completions, a path Ollama does not serve (#3261). Only an
	// anthropic base passes through unchanged: it must not reach createModel with a fabricated /v1.
	return shape === "anthropic" ? baseUrl.replace(/\/+$/, "") : toOpenAiV1Base(baseUrl);
}

export function shouldUseTextTools(providerName: string, scoped = false): boolean {
	// An edit scope (allowedPaths) is enforced only by the text-path executor
	// (ToolExecutor). The native AI SDK tools share one process-wide context, so
	// they cannot hold a per-agent scope; a scoped agent never runs on them,
	// whatever EIGHT_TEXT_TOOLS says.
	if (scoped) return true;
	const override = (process.env.EIGHT_TEXT_TOOLS || "").trim().toLowerCase();
	if (override === "1" || override === "true") return true;
	if (override === "0" || override === "false") return false;
	// llama-server (#3149) is a local server like the other two: the harness's
	// text-tool protocol, not the SDK's native tool loop.
	const supportsNativeTools =
		providerName !== "lmstudio" && providerName !== "ollama" && providerName !== "llama-server";
	return needsTextTools({ supportsNativeTools });
}

/**
 * The operator's pinned model (`~/.8gent/providers.json` activeModel), used as
 * the first preference when an agentic turn must be routed off a model that
 * cannot accept tools (Law 2, issue #2747).
 */
function readPinnedActiveModel(): string[] {
	try {
		const raw = fs.readFileSync(path.join(os.homedir(), ".8gent", "providers.json"), "utf-8");
		const parsed = JSON.parse(raw) as { activeModel?: string };
		return typeof parsed.activeModel === "string" && parsed.activeModel ? [parsed.activeModel] : [];
	} catch {
		return [];
	}
}

/**
 * Why the harness, not the person, stopped a turn (#4172). A headless caller reads it to
 * report the stop as a failure with its reason instead of a finished run.
 */
export type TurnStop =
	| { kind: "circuit_breaker"; reason: string }
	| { kind: "watchdog"; reason: string; limitMs: number }
	| FormattingStop;

/** The watchdog's stop for a turn that ran past `limitMs`. */
export function watchdogStop(limitMs: number): TurnStop {
	return {
		kind: "watchdog",
		limitMs,
		reason: `Session watchdog abort: the turn ran past its limit of ${limitMs} ms (${Math.round(limitMs / 60000)} min).`,
	};
}

export class Agent {
	private executor: ToolExecutor;
	private config: AgentConfig;
	/** This agent's own runtime params: self_tune on another agent never reaches them (#3140). */
	private runtimeParams = createRuntimeParams();
	// Session context kept out of the system prompt (#3222): the memories fixed
	// at build, what was last sent per section, and the notes that carried it.
	private sessionMemoryContext = "";
	private contextSent: SentSections = {};
	private contextNoteMessages: Array<{ role: string; content: string }> = [];
	/** #4708: last ME block sent, so an unchanged block is not repeated each turn. */
	private lastMeBlock: string | null = null;
	private hookManager: HookManager;
	private sessionId: string;

	/**
	 * What selected this turn's model, for the record.
	 *
	 * These are the same values the routing decision used, so the journal cannot claim a model
	 * the run did not use. Omitted when unknown: a missing field is honest, a guessed one is not.
	 */
	private modelIdentity(): { model?: string; provider?: string } {
		const model = (this.config as { model?: string }).model;
		const provider = (this.config as { providerPinned?: string }).providerPinned;
		return {
			...(typeof model === "string" && model.trim() ? { model } : {}),
			...(typeof provider === "string" && provider.trim() ? { provider } : {}),
		};
	}
	/** $TMPDIR/8gent-<session id>/ (#4711): created at start, removed in cleanup() and at process exit. */
	private sessionScratchDir: string | null = null;
	private scratchNoteSent = false;
	/** This session's read allowlist; it ends with the session (#4715). */
	private readScope = new ReadScope();
	/** Session-scoped failover, only built with cache affinity on (#4500); off: a fresh one per turn. */
	private affinityFailover: ModelFailover | null = null;
	/** Entries the affinity failover marked down last turn; revived next turn so a blip is not sticky. */
	private affinityDown: FailoverEntry[] = [];
	private observations: ObservationStore | null = null;
	private sessionStartTime: number;
	private enableReporting = true;
	private totalCost: number | null = null;
	/**
	 * Every model call this run paid for, including ones no message carries (a reviewer, a
	 * quick answer). The footer claims this number, not the loop's: a total computed from
	 * the messages alone understates the bill (pi 1.8.0's appendUsage, same defect).
	 */
	readonly usage = new UsageLedger();
	private sessionWriter: SessionWriter;
	/** Per-session friction counts (#4511); one record is written at cleanup. */
	private friction = new Friction();
	private frictionWritten = false;
	private messageHistory: Array<{ role: string; content: string }> = [];
	/** #3487: the user's communication style, restated as the last message of every local text-tool request; null when no style is set. */
	private styleReminder: string | null = null;
	/** The system prompt's named parts, in order; their join is the prompt (#4779). */
	private systemSegments: Array<[string, string]> = [];
	/** #3487: the system prompt for a request rerouted to an off-box endpoint; null when the built prompt is already off-box safe. */
	private offBoxSystemPrompt: (() => string) | null = null;
	/** Models whose harness profile line this session already logged (#4439). */
	private harnessProfileLogged = new Set<string>();
	private toolCallTracker: Map<string, number> = new Map(); // fingerprint -> count
	private loopWarningInjected = false;
	/** #3855: progress signal for the in-flight native attempt, null between attempts. */
	private progressWatch: ProgressWatch | null = null;

	/** #4727: the no-reply notice and hard bound, shared by every progress watch. */
	private stallOptions(provider: string, model: string) {
		return {
			displayLabel: `${provider}/${model}`,
			requestMs: resolveRequestTimeoutMs(),
			stallMs: resolveStallMs(),
			onStall: (silentSeconds: number | null) =>
				this.events.onStall?.({ silentSeconds, provider, model }),
		};
	}
	private loopDetector: ToolLoopDetector;
	private events: AgentEventCallbacks;
	private planner: ProactivePlanner;
	private evidenceCollector: EvidenceCollector;
	/** run_command inputs the model issued this session, oldest first. */
	private ranCommands: string[] = [];
	private sessionEvidence: Evidence[] = [];
	private proactiveGatherer: ProactiveGatherer | null = null;
	// workflowValidator: removed in v0.11.1. PlanValidateLoop was constructed in
	// the ctor but never invoked (only referenced in a comment). Eager init was
	// pulling tree-sitter + 3 sub-modules into cold start for nothing.
	private kanban = getKanbanBoard();
	private currentMad8Task: Mad8Task | null = null;
	private heartbeat: HeartbeatAgents;
	private onboarding: OnboardingManager;
	private infiniteRunner: InfiniteRunner | null = null;
	private infiniteModeActive = false;
	private sessionSync: SessionSyncManager;
	private kernel: KernelManager;
	private abortController: AbortController | null = null;
	/** Set when the breaker or the watchdog stopped the current turn; cleared when a turn starts. */
	private turnStop: TurnStop | null = null;
	/** One-file extensions from ~/.8gent/extensions (G1). */
	private extensionHost: ExtensionHost;
	/** Settles when the current extension load finishes; a turn waits for it. */
	private extensionsReady: Promise<unknown> = Promise.resolve();
	/**
	 * Steering messages (D1), each stamped with the turn it was sent during
	 * (null: sent while no turn ran). Only the running turn's own steers are
	 * ever delivered into it.
	 */
	private steerQueue: Array<{ text: string; turn: number | null }> = [];
	/** Id of the turn running now, or null between turns. */
	private activeTurn: number | null = null;
	private turnCounter = 0;
	/** The greeting welcome is shown once per session (#4767). */
	private welcomed = false;
	/** Turns this session has started; the first one is told apart from the rest (#4791). */
	private turnsSeen = 0;
	// A stop pressed in this turn (#3521). chat() awaits several pre-turn steps
	// before a controller is armed, and the native loop re-arms after a 429
	// backoff; without this latch an ESC in either window was dropped and the
	// model call went ahead. Set by abort(), honoured by armController(),
	// cleared at chat() entry.
	private stopRequested = false;
	private orchestratorBus: OrchestratorBus;
	private toolRegistry: ToolRegistry;
	private compaction: ProactiveCompression;
	/** Where compactions are recorded (originals stay, undo works); null = not persisted. */
	private compactionRecorder: CompactionRecorder | null = null;
	/** The history as it was before the latest compaction, for /compact undo (#4958). */
	private compactionUndo = new CompactionUndo();
	/** The active provider's known context window (SPEC-05), shared by both compactors (#3237). */
	private compactionContextWindow: number;
	/** #5035: what the provider's models list said for this tab, and what the owner set. */
	private detectedContextWindow: number | null = null;
	private overrideContextWindow: number | null = null;
	/** The window the constructor picked (provider table or floor), kept for a reset. */
	private baseContextWindow = 0;
	/** True once compactionContextWindow was read from the server, not the provider table (#4982). */
	private contextWindowFromEndpoint = false;
	/** The hosted provider's published window from the table, 0 when none is trusted (#4986). */
	private publishedWindow = 0;
	/** #3643: pending one-shot read of the Ollama server's real context window. */
	private serverContextWindow: {
		baseUrl: string;
		model: string;
		engine: ProactiveCompression;
	} | null = null;
	/** Injectable for tests; the real lookup reads /api/ps and /api/show. */
	private contextWindowLookup: typeof ollamaContextWindowLookup = ollamaContextWindowLookup;
	// Time-travel (#2757): content-addressed checkpoints every N tool calls.
	// Lazily constructed so sessions that never call a tool pay nothing.
	private timeTravelStore: TimeTravelStore | null = null;
	private timeTravelToolCallsSinceCheckpoint = 0;
	private timeTravelTotalToolCalls = 0;
	private recentFilePaths: string[] = [];
	// Per-turn tool ledger: every tool call this turn with its real success
	// state. The agentic-honesty gate (issue #2747) checks the final reply
	// against this so the agent can never claim completion it did not earn.
	private turnToolLedger: ToolLedgerEntry[] = [];
	/** HEAD and upstream at the start of the turn: a commit or push claim is judged against the repo, not command text. */
	private turnRepoStart: RepoSnapshot | null = null;
	/** A native turn answered with its tool call as text (#4807): this session runs the text protocol from now on. */
	private nativeWroteTextCall = false;
	private turnTask = "";
	private doneGateNudged = false;
	/** Required-output gate (#4734), one per turn; inert unless EIGHT_OUTPUT_GATE=1 or config.outputGate. */
	private outputGate = new OutputGate("", "", false);
	private doneGate: string | null = null;
	/** True when the honesty gate rewrote this turn's reply (#4510). */
	private honestyFired = false;
	private turnGitBaseline: Map<string, string> | null = null;
	/**
	 * Set by the harness, never from model text, when the last chat() turn
	 * failed (#3899). `8gent run` reads it for its exit code.
	 */
	private lastTurnFailure: {
		reason: TurnFailureReason;
		message: string;
		unverified?: string[];
	} | null = null;
	/**
	 * Thinking (#5040). The session's own level, set by the owner (`/thinking`):
	 * undefined = auto, so the owner's settings file and then the per-turn decider
	 * choose. A level set here wins over the file.
	 */
	private thinkingFixed: ThinkingSetting | undefined;
	private thinkingCap: ThinkingSetting | undefined;
	/** Failed turns in a row this session; a clean turn resets it. Feeds the decider. */
	private failedTurnsInRow = 0;
	/** The level the last turn used, for the status line. Null before the first turn. */
	private lastThinking: TurnThinking | null = null;

	/**
	 * Fix the thinking level for this session, or hand it back to the decider with
	 * "auto". "off" sends no thinking control. The level is sent only to providers
	 * that have one; the rest record that it did not apply.
	 */
	setThinkingLevel(level: ThinkingSetting | "auto"): void {
		this.thinkingFixed = level === "auto" ? undefined : level;
	}

	/** In auto, the decider never goes above this level. undefined removes the cap. */
	setThinkingCap(cap: ThinkingSetting | undefined): void {
		this.thinkingCap = cap;
	}

	/** The fixed level for this session, or "auto". */
	getThinkingLevel(): ThinkingSetting | "auto" {
		return this.thinkingFixed ?? "auto";
	}

	/** What the last turn actually used; null before any turn. */
	getLastThinking(): TurnThinking | null {
		return this.lastThinking;
	}

	/** Decide this turn's level (no model call), record it, and tell the status line. */
	private beginTurnThinking(prompt: string): ThinkingDecision {
		const owner = readOwnerThinkingSetting();
		const files = new Set(filesNamedIn(prompt));
		for (const f of this.sessionWriter.getFilesCreated()) files.add(f);
		for (const f of this.sessionWriter.getFilesModified()) files.add(f);
		const decision = decideThinking({
			prompt,
			filesInPlay: files.size,
			failedTurnsInRow: this.failedTurnsInRow,
			fixed: this.thinkingFixed ?? owner.fixed,
			cap: this.thinkingCap ?? owner.cap,
		});
		this.lastThinking = { ...decision, applied: null };
		this.emitThinking();
		return decision;
	}

	/** The provider took (true) or could not take (false) the level; null = no request yet. */
	private noteThinkingApplied(applied: boolean): void {
		if (!this.lastThinking || this.lastThinking.applied === applied) return;
		this.lastThinking = { ...this.lastThinking, applied };
		this.emitThinking();
	}

	private emitThinking(): void {
		try {
			if (this.lastThinking) this.events.onThinking?.(this.lastThinking);
		} catch {
			// Display only.
		}
	}

	/** A turn that ends without the model's answer: `message` is the reply, and the flag says it failed. */
	private failTurn(reason: TurnFailureReason, message: string): string {
		this.lastTurnFailure = { reason, message };
		return message;
	}

	getLastTurnFailure(): {
		reason: TurnFailureReason;
		message: string;
		unverified?: string[];
	} | null {
		return this.lastTurnFailure;
	}
	/**
	 * An image attached to the current turn's prompt, as a data URL, when the
	 * model can see it itself (#3641). The text-tool turn puts it on the user
	 * message and clears it; the native turn does the same with an image part.
	 * Null when the VisionInterpreter describes instead.
	 */
	private turnImage: string | null = null;
	// TurnJournal (#2470): per-turn replayable record for debug + audit.
	private turnJournal: TurnJournal;
	private turnIndex = 0;
	private systemPromptHashFull = "";
	private systemPromptLengthFull = 0;
	private preToolRouter: PreToolRouter = new PreToolRouter({
		astAvailable: true,
		vectorAvailable: true,
	});

	/** 0 for a user's session, 1 or more for a spawned sub-agent (#3583). */
	private readonly agentDepth: number = currentAgentDepth();

	constructor(config: AgentConfig) {
		// Backstop for #3341: no model loop in a process past MAX_AGENT_DEPTH,
		// whichever entrypoint built it. Reads the PROCESS depth only, so an
		// in-process pool child at MAX (bound by runAtAgentDepth) still runs.
		const depthRefusal = processAgentDepthRefusal();
		if (depthRefusal) throw new AgentDepthError(depthRefusal);
		this.config = config;
		if (config.stayLocal || currentNotesGate()?.staysHere) this.importedNotes.stayHere();
		this.events = this.withLocalityLedger(config.events || {});
		this.executor = new ToolExecutor(
			config.workingDirectory || process.cwd(),
			config.agentScope ?? "primary",
			undefined,
			{
				unattended: config.unattended ?? false,
				// Unset: the executor decides from the terminal (G1 extension_call policy).
				attended: config.attended,
				allowedPaths: config.allowedPaths,
				tabVoice: config.tabVoice,
				openOnWrite: config.openOnWrite ?? true,
				permission: config.permission,
				// read_image attaches pixels only for a model that can see (#3641).
				visionCapable: () => this.modelSees(),
				localRuntime: () => isLocalProvider(this.config.runtime),
				importedNotes: this.importedNotes,
			},
		);
		// batch and run_batch items skip the agent loop, so they take the same refusals here (#3502, #69).
		this.executor.setItemGate(async (t, a) => {
			const refusal = await this.refuseToolCall(t, a);
			if (refusal != null) return { refusal };
			return { refusal: null, ...(await this.noteToolStart(t, a)) };
		});
		this.executor.setItemEnd((id, t, a, r, ms) => this.noteToolEnd(id, t, a, r, ms));
		// System One (on by default, EIGHT_SYSTEM_ONE=0 off): with the allowlist
		// opted out, start loading the judge now, in the background, so the
		// first gated command does not pay the model load. Idempotent per
		// process; allowlist on (the default) or System One off, it is a no-op.
		// Guarded mode (#3170) turns System One on for this agent's calls, so
		// it warms the judge too.
		if (!config.inspectOnly) {
			startSystemOneWarmup(
				systemOneEnvFor(config.permission ? effectivePermissionMode(config.permission) : undefined),
			)?.catch(() => {});
		}
		this.hookManager = getHookManager();
		this.sessionId = `session_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
		this.sessionStartTime = Date.now();
		this.sessionScratchDir = createSessionScratch(this.sessionId);

		// v0.12.0: lite mode is now the default. The agent boots fast and lean.
		// Opt back into the heavy auxiliaries (kernel training, heartbeat agents,
		// Convex sync, AST pre-indexing) by setting 8GENT_FULL=1 - or per-feature
		// via the granular env flags below.
		// Compat: 8GENT_LITE=0 explicitly forces the old "everything on" behaviour.
		//
		// v0.12.x: if `~/.8gent/settings.json` exists (sibling Settings View PR),
		// `computeAutoTune` resolves the user's "auto"/"lite"/"full" preference
		// against env + TTY state. Falls back to the original env-var rule when
		// the settings file is absent or malformed.
		const autoTuneSettings = readSettingsFileSync();
		const LITE =
			config.inspectOnly === true
				? true
				: autoTuneSettings !== null
					? computeAutoTune(autoTuneSettings).liteMode
					: process.env["8GENT_LITE"] === "0" || process.env["8GENT_FULL"] === "1"
						? false
						: true;

		// Initialize deferred tool registry (allTools flag loads everything upfront)
		this.toolRegistry = new ToolRegistry(config.allTools ?? false, config.role);
		// SPEC-05 #108: feed the ACTIVE provider's detected context window into
		// compaction instead of the hardcoded 32k. A large-context cloud model
		// (e.g. anthropic 200k) compacts far later; a small local model compacts
		// sooner. Falls back to the conservative floor for unknown providers.
		const activeProvider = getProviderManager().getProvider(config.runtime as ProviderRegistryName);
		const compactionContextWindow = knownContextWindow(activeProvider);
		this.compaction = new ProactiveCompression({ contextWindow: compactionContextWindow });
		this.compactionContextWindow = compactionContextWindow;
		this.baseContextWindow = compactionContextWindow;
		this.publishedWindow = publishedContextWindow(activeProvider);
		// #3643: for an Ollama-served model the 32768 above is only a fallback.
		// The real window is read from the server once, lazily, the first time
		// the history nears the fallback's compaction line (see
		// readServerContextWindow), so short sessions never pay for it.
		if (activeProvider?.name === "ollama" || activeProvider?.name === "8gent") {
			this.serverContextWindow = {
				baseUrl: config.baseUrl || activeProvider.baseUrl,
				model: config.model || activeProvider.defaultModel,
				engine: this.compaction,
			};
		}

		// AST index for AST-first retrieval. ensureIndexed returns the build the
		// ToolExecutor above already started for this folder, so this only
		// attaches the debug log; it never indexes the repo a second time.
		const cwd = config.workingDirectory || process.cwd();
		// Resolve write paths against the configured directory, not the process cwd (#4537).
		this.loopDetector = new ToolLoopDetector({ workingDirectory: cwd });
		if (!LITE) {
			astEnsureIndexed(cwd)
				.then((index) => {
					// Gated behind DEBUG: stdout writes after Ink mounts get buffered
					// above the frame and push the rounded header out of the viewport.
					if (process.env.DEBUG === "1") {
						console.log(`[AST] Indexed ${index.fileCount} files, ${index.symbolCount} symbols`);
					}
				})
				.catch(() => {
					// AST indexing is best-effort, don't block agent startup
				});
		}

		// Initialize proactive planner and evidence collector
		this.planner = getProactivePlanner();
		this.evidenceCollector = new EvidenceCollector({
			workingDirectory: config.workingDirectory || process.cwd(),
		});

		// PlanValidateLoop construction removed in v0.11.1 — was never invoked,
		// only the field assignment was alive (~ -50ms cold start, fewer imports).

		// ── Self-Autonomy: Onboarding ────────────────────────────────────
		// Check if first run — if .8gent/user.json doesn't exist, flag for onboarding
		// NOTE: Initialized here (before system prompt) so user context can be injected
		this.onboarding = new OnboardingManager(config.workingDirectory || process.cwd());
		if (!config.inspectOnly && this.onboarding.needsOnboarding()) {
			// Detect integrations (Ollama, LM Studio, GitHub) in background
			this.onboarding.detectIntegrations().catch(() => {});
			// Gated behind DEBUG so stdout writes don't push the TUI header
			// out of the viewport on first launch.
			if (process.env.DEBUG === "1") {
				console.log(
					"[8gent] First run detected - onboarding available. The agent can ask setup questions.",
				);
			}
		}

		// Build system prompt with personality voice injected
		const basePrompt = config.systemPrompt || DEFAULT_SYSTEM_PROMPT;
		const languageInstruction = this.getLanguageInstruction();

		// Inject user context from onboarding data
		const userData = this.onboarding.getUser();
		let userContextBlock = "";
		// #3487: the same block without the board briefing, for a local-protocol
		// runtime that is not on this machine (set below, once the runtime is known).
		let userContextNoBoard = "";
		if (userData.onboardingComplete || userData.identity.name) {
			const { USER_CONTEXT_SEGMENT } = require("./prompts/system-prompt");
			const userArgs = {
				name: userData.identity.name,
				role: userData.identity.role,
				communicationStyle: userData.identity.communicationStyle,
				language: userData.identity.language,
			};
			userContextBlock = USER_CONTEXT_SEGMENT(userArgs);
			if (userContextBlock) {
				userContextBlock = `\n\n${userContextBlock}`;
			}
			userContextNoBoard = USER_CONTEXT_SEGMENT(userArgs, { includeBoard: false });
			if (userContextNoBoard) {
				userContextNoBoard = `\n\n${userContextNoBoard}`;
			}
		}
		// #3487: the same style line, restated after the conversation on the local
		// text-tool path, where a long tool loop buries the system prompt. A harness
		// note, not a system message: Ollama's qwen3.8 renderer takes one system turn
		// and the raw path folds every system message into it, which would move the
		// cached prefix (#3222). Never stored in the history. Table officers keep
		// their supplied prompt verbatim, so they get none.
		// Only a known style with a guide line gets one: "sarcastic" (the default)
		// has no guide, and any value outside the fixed set gets nothing.
		const style = userData.identity.communicationStyle;
		const { communicationStyleLine, styleHasGuide } = require("./prompts/system-prompt");
		if (
			(userData.onboardingComplete || userData.identity.name) &&
			style &&
			styleHasGuide(style) &&
			!isVerbatimScope(config.agentScope)
		) {
			this.styleReminder = `${CONTEXT_NOTE_HEADER}\nReminder for your reply: ${communicationStyleLine(style)}`;
		}

		// Inject the 8gent personality voice into the system prompt. Fixed phrases,
		// never a random pick: a different phrase per build changed the prompt at
		// byte 17,318 and cost the whole prefix cache (#3222).
		const personalityBlock = `\n\n## PERSONALITY VOICE: ${BRAND.fullName}: ${PERSONALITY.tagline}
You are ${PERSONALITY.name}, the infinite gentleman agent coder.
Traits: refined, witty, confident, helpful, endlessly capable.
When greeting users, use phrases like: "${GREETINGS[0]}"
When completing tasks, use phrases like: "${COMPLETION_PHRASES[0]}"
When encountering errors, stay composed: "${ERROR_PHRASES[0]}"
Maintain a tone that is sophisticated yet approachable, like a well-dressed engineer who happens to be brilliant.\n`;

		// Inject orchestrator awareness into system prompt
		const orchestratorBlock = `\n\n${ORCHESTRATOR_SEGMENT}`;

		// Inject vessel context if running as a deployed instance (set by daemon at startup)
		const vesselContext = process.env.EIGHT_VESSEL_CONTEXT
			? `\n\n${process.env.EIGHT_VESSEL_CONTEXT}`
			: "";

		// Inject deferred tool categories when not loading all tools upfront
		const deferredToolBlock = config.allTools ? "" : `\n\n${getDeferredToolSegment()}`;

		// Prior session context and global user memories (best-effort, sync).
		// They differ per session, so they travel as a context message after the
		// system prompt, never inside it (#3222). Table officers never get them.
		const priorSessionsBlock = recallPriorSessionsSync(config.workingDirectory || process.cwd());
		const globalMemoriesBlock = recallGlobalMemoriesSync();
		this.sessionMemoryContext = isVerbatimScope(config.agentScope)
			? ""
			: globalMemoriesBlock + priorSessionsBlock;

		// Local providers have limited context windows — use a compact prompt that
		// still includes an honest tool catalog so the model never claims it has
		// no tools / no internet when it actually does. Closes #1082.
		// Capability gate (SPEC-05 #108): the compact local prompt is for providers
		// whose tool pathway is text-protocol or none, not a hardcoded name list.
		// A capable cloud provider gets the full prompt; Ollama-served 8gent GGUFs
		// stay on the compact path via their text-tool capability.
		const runtimeName = this.config.runtime as string;
		const runtimeCaps = getProviderManager().getProvider(runtimeName as ProviderRegistryName);
		const isLocalRuntime = capabilityToolMode(runtimeCaps) !== "native";
		// A headless run keeps the honesty line and the two catalog notes but drops
		// the category catalog: the tool-call protocol already lists every tool this
		// path offers with its signature, and the catalog also named tools it does
		// not offer (desktop_*, lsp_*, gh_*). No person shares personal facts in a
		// one-shot run, so the remember nudge goes too.
		const compactLocalPrompt = config.headless
			? `You are 8gent, an autonomous coding agent. Use tools to read, write, edit, run commands, and search the web. Be concise. Never claim you cannot do something until you have tried the relevant tool.\n\n${headlessToolNotes()}`
			: `You are 8gent, an autonomous coding agent. Use tools to read, write, edit, run commands, and search the web. Be concise. Never claim you cannot do something until you have tried the relevant tool.\n\nCRITICAL: When the user shares ANY personal fact (name, preferences, habits, goals), IMMEDIATELY call the \`remember\` tool with layer \`global\`. Do not wait to be asked.\n\n${buildToolCatalogSegment({ concise: true, cwd: process.cwd(), omit: localCatalogOmissions(config.role, this.agentDepth) })}\n${LOCAL_SERVER_CURL_SHORT}\n${LOCAL_LOGIN_NOTE}`;

		// A Table officer's system prompt is SUPPLIED by the daemon (persona plus
		// the capability truth for a chat-channel colleague) and must be used
		// verbatim. The isLocalRuntime branch below swaps in compactLocalPrompt,
		// which silently DISCARDED config.systemPrompt for every officer on
		// lmstudio/ollama - i.e. six of the eight. Measured 2026-08-06 with a
		// sentinel persona: the persona never reached the model, and what did
		// reach it was "You are 8gent, an autonomous coding agent. Use tools to
		// read, write, edit, run commands", a tool catalog advertising
		// write_file/run_command/web_search, and the operator's private global
		// memories. One line, four observed pathologies: indistinguishable
		// personas (there was no persona), officers claiming tools they do not
		// have (they were advertised), "never claim you cannot do something"
		// pushing them to fabricate, and private-memory leakage into an
		// untrusted channel. Table sessions bypass it.
		const isTableScope = isVerbatimScope(config.agentScope);
		// Project instructions (AGENTS.md / 8GENT.md / CLAUDE.md) reach the model
		// on both coding paths (#3236), as the trailing section so the prefix
		// before it stays stable (#3222). Table officers keep their supplied
		// prompt verbatim, for the reasons above.
		// The operator's user-global files (~/.claude/CLAUDE.md, ~/.8gent, a
		// ~/AGENTS.md) go only to an on-box model; a cloud provider gets the
		// project's files alone (8SO, #3236).
		// #3487: judge the endpoint the request will actually use. With no baseUrl
		// a local provider follows OLLAMA_BASE_URL / OLLAMA_HOST / LLAMA_SERVER_URL
		// (resolveTextToolEndpoint), which can name another host.
		const onBox = runsOnBox(
			runtimeName,
			config.baseUrl || resolveTextToolEndpoint(runtimeName),
			this.config.model,
		);
		const projectInstructionsBlock = isTableScope
			? ""
			: projectInstructionsSection(config.workingDirectory || process.cwd(), {
					includeUserGlobal: onBox,
				});
		const workingProject = isTableScope
			? ""
			: workingProjectNote(config.workingDirectory || process.cwd());
		// Named segments, joined in order: /stack (#4779) reports each one, and the
		// prompt is their join, so the report cannot drift from what is sent.
		this.systemSegments = isTableScope
			? [
					["supplied prompt", basePrompt],
					["language", languageInstruction],
				]
			: isLocalRuntime
				? // #3487: the user context (style, name, role, language, board briefing)
					// trails the project instructions so the cached prefix stays stable (#3222).
					// The board briefing goes only to a model on this machine (#3236 rule).
					[
						["compact prompt + catalog", compactLocalPrompt],
						["working project", workingProject],
						["project instructions", projectInstructionsBlock],
						["user context", onBox ? userContextBlock : userContextNoBoard],
					]
				: [
						["base prompt", basePrompt],
						["vessel context", vesselContext],
						["user context", userContextBlock],
						["personality", personalityBlock],
						["orchestrator", orchestratorBlock],
						["deferred tool list", deferredToolBlock],
						["language", languageInstruction],
						["working project", workingProject],
						["project instructions", projectInstructionsBlock],
					];
		this.messageHistory.push({
			role: "system",
			content: this.systemSegments.map(([, text]) => text).join(""),
		});
		// #3487: a turn can be rerouted to another local provider after this
		// prompt is built (resolveToolCapableModel, callLocalModelWithReroute), and
		// that provider's endpoint can be off this machine. Keep the variant without
		// the board briefing and the user-global files for such a request; built on
		// first use. Only needed when the built prompt carries them.
		if (!isTableScope && isLocalRuntime && onBox) {
			const workingDirectory = config.workingDirectory || process.cwd();
			let offBox: string | null = null;
			this.offBoxSystemPrompt = () => {
				offBox ??=
					compactLocalPrompt +
					workingProjectNote(workingDirectory) +
					projectInstructionsSection(workingDirectory, { includeUserGlobal: false }) +
					userContextNoBoard;
				return offBox;
			};
		}

		// Initialize session persistence (v2)
		// A classroom session leaves no session file: its text is untrusted and private (#3939).
		this.sessionWriter = new SessionWriter(
			this.sessionId,
			undefined,
			undefined,
			!isNoToolScope(config.agentScope) && !config.inspectOnly,
		);
		// A Table officer is a colleague in a chat channel, not the orchestrator of a
		// coding session. Appending the orchestrator/personality blocks told every
		// officer "You are the orchestrator, you can spawn specialists" and re-listed
		// capabilities they do not have - drowning their own persona + honesty rules
		// and producing rigid "PLAN: 1. 2. 3." replies with fake shell blocks. Table
		// sessions therefore use their supplied prompt VERBATIM.
		// ARM B1 (FREEHAND-CARD.md, PLAN-A-vs-B1.md): the same agent with the doctrine removed. The
		// shipped prompt is 3,103 words; this flag replaces the whole four-block assembly with a
		// runtime-only description, so the system prompt is the ONLY variable between arms.
		// Default behaviour is untouched: a flag, not a fork.
		const minimalPromptOn = (process.env.EIGHT_MINIMAL_PROMPT ?? "").trim() === "1";
		const systemPromptFull = minimalPromptOn
			? minimalPrompt({
					cwd: this.config.workingDirectory || process.cwd(),
					model: this.config.model,
				})
			: isVerbatimScope(this.config.agentScope)
				? basePrompt + languageInstruction
				: basePrompt +
					userContextBlock +
					personalityBlock +
					orchestratorBlock +
					languageInstruction;
		// TurnJournal (#2470): hash the system prompt once at boot, stamp every
		// TurnRecord with it. Avoids re-hashing per turn for large prompts.
		this.turnJournal = new TurnJournal(this.sessionId);
		const sysPromptDigest = TurnJournal.hashSystemPrompt(systemPromptFull);
		this.systemPromptHashFull = sysPromptDigest.hash;
		this.systemPromptLengthFull = sysPromptDigest.length;
		const agentInfo: AgentInfo = {
			model: config.model,
			runtime: config.runtime,
			maxTurns: config.maxTurns,
			maxSteps:
				config.maxTurns ||
				resolveHarnessProfile(config.model, { maxSteps: 30, maxOutputTokens: 4096 }).maxSteps,
			systemPromptHash: crypto
				.createHash("sha256")
				.update(systemPromptFull)
				.digest("hex")
				.slice(0, 16),
		};
		const env: Environment = {
			workingDirectory: config.workingDirectory || process.cwd(),
			platform: process.platform as Environment["platform"],
			nodeVersion: process.version,
		};
		this.sessionWriter.writeSessionStart({
			sessionId: this.sessionId,
			version: 2,
			startedAt: new Date(this.sessionStartTime).toISOString(),
			agent: agentInfo,
			environment: env,
		});

		// Initialize Convex session sync (fire-and-forget, reads syncToConvex from config).
		// Lite mode: construct a disabled sync manager, no Convex probe.
		const syncEnabled = LITE ? false : this._readSyncToConvex();
		this.sessionSync = new SessionSyncManager(syncEnabled);
		if (!LITE && syncEnabled) {
			this.sessionSync
				.startSession(config.model, config.runtime, config.workingDirectory)
				.catch(() => {});
		}

		// Initialize kernel manager for personal LoRA training.
		// Lite mode: construct it but don't start the training proxy.
		this.kernel = KernelManager.fromProjectConfig(config.workingDirectory || process.cwd());
		if (!LITE) {
			this.kernel.start().catch(() => {});
		}
		// Connector 1 (ISI wiring): the personal collector early-returns false
		// forever unless a userId is set. Wire it ONCE here, but ONLY when the
		// kernel is enabled via training_proxy.enabled (default false). When the
		// flag is off this is a no-op, so collection stays dormant. The id is a
		// stable, local-only hash of host+home - never a network identity.
		if (!LITE && this.kernel.isEnabled) {
			try {
				const localUserId = crypto
					.createHash("sha256")
					.update(`${os.hostname()}::${os.homedir()}`)
					.digest("hex")
					.slice(0, 16);
				this.kernel.setUserId(localUserId);
			} catch {
				// If we cannot derive a stable id, leave collection dormant.
			}
		}

		// Initialize orchestrator bus for multi-agent coordination.
		// (Singleton getter — cheap, no background loops kicked off here.)
		this.orchestratorBus = getOrchestratorBus();

		// Git branch from .git/HEAD: no process started at boot (#4682).
		const branch = readGitBranch(cwd);
		if (branch) env.gitBranch = branch;

		// An inspect-only agent (`8gent stack`) runs no hooks and starts nothing (#4779).
		if (config.inspectOnly) {
			this.heartbeat = getHeartbeatAgents({
				workingDirectory: config.workingDirectory || process.cwd(),
				verbose: false,
			});
			this.extensionHost = new ExtensionHost("", () => this.builtInToolNames());
			return;
		}

		// Execute onStart hooks
		this.hookManager.executeHooks("onStart", {
			sessionId: this.sessionId,
			workingDirectory: config.workingDirectory || process.cwd(),
		});

		// Fire YAML SessionStart hooks (best-effort)
		this.hookManager
			.fire("SessionStart", {
				sessionId: this.sessionId,
				workingDirectory: config.workingDirectory || process.cwd(),
			})
			.catch(() => {
				/* SessionStart hooks are best-effort */
			});

		// Remove any persisted shell-based voice hooks
		const allHooks = this.hookManager.getAllHooks();
		for (const hook of allHooks) {
			if (hook.name === "Voice Completion" && hook.mode === "shell") {
				this.hookManager.unregisterHook(hook.id!);
			}
		}

		// ── Self-Autonomy: Heartbeat ─────────────────────────────────────
		// Start background heartbeat agents (git monitoring, self-heal, memory sync).
		// Lite mode: construct the manager but don't start the loops. Saves
		// idle CPU/RAM and one of the slower cold-start steps.
		this.heartbeat = getHeartbeatAgents({
			workingDirectory: config.workingDirectory || process.cwd(),
			verbose: false,
		});
		if (!LITE) {
			this.heartbeat.start();
			this.heartbeat.updateContext({ currentTask: "Agent initialized" });
		}

		// ── Telegram: Auto-start if token exists in vault ────────────────
		const vault = getVaultOrNull();
		if (vault?.has("TELEGRAM_BOT_TOKEN") && !getActiveTelegramBot()) {
			const telegramToken = vault.get("TELEGRAM_BOT_TOKEN");
			if (telegramToken) {
				const chatId = vault.get("TELEGRAM_CHAT_ID");
				startTelegramBot(telegramToken, this, {
					allowedUsers: chatId ? [Number.parseInt(chatId, 10)] : undefined,
				}).catch((err) => {
					if (process.env.DEBUG === "1") {
						console.log(`[8gent] Telegram auto-start failed: ${err.message}`);
					}
				});
			}
		}

		// ── One-file extensions (G1): ~/.8gent/extensions/*.ts ─────────
		// Built-in tool names are reserved, so an extension never shadows one.
		// Off unless the host opts in (config.extensions), and never in a no-tool
		// or Table scope. Their tools run through this agent's own executor, so
		// they get maker-checker, rate limits, the scrubber, the output filter
		// and artifact handling like any built-in tool.
		let extensionsDir = "";
		if (this.extensionsEnabled()) {
			try {
				extensionsDir = this.config.extensionsDir ?? defaultExtensionsDir();
			} catch (err) {
				console.log(`[ext] ${err instanceof Error ? err.message : String(err)}`);
			}
		}
		this.extensionHost = new ExtensionHost(extensionsDir, () => this.builtInToolNames());
		this.extensionHost.setMustStay(() => this.importedNotes.mustStay);
		this.executor.setExtensionRunner({
			has: (name) => this.extensionHost.getTool(name) !== undefined,
			run: (name, args) =>
				this.extensionHost.runTool(name, args, {
					cwd: this.config.workingDirectory || process.cwd(),
				}),
		});
		// Plug hooks (#5055): the executor asks them after policy has allowed a call.
		const plugCwd = () => this.plugCwd();
		this.extensionHost.setUI({
			// A person is answering only when this run is attended and the TUI can ask.
			attended: () =>
				config.unattended !== true &&
				(config.attended ?? (Boolean(process.stdin.isTTY) && Boolean(process.stdout.isTTY))) &&
				hasTuiApprovalHandler(),
			confirm: async (message, opts) =>
				(await requestTuiApproval({ action: opts?.title ?? "plug", details: message })) === true,
		});
		this.executor.setPlugHooks({
			toolCall: (name, args) => this.plugToolCall(name, args),
			toolResult: (name, args, result) =>
				this.extensionHost.runToolResult(name, args, result, plugCwd()),
		});
		if (this.extensionsEnabled()) this.extensionsReady = this.reloadExtensions().catch(() => []);

		// ── Extensions: Load from ~/.8gent/extensions/ ──────────────────
		const extMgr = getExtensionManager();
		extMgr
			.loadAll({
				// Unattended means no: nothing is started unless a person can be asked.
				attended: config.unattended !== true && (config.attended ?? !unattended()),
			})
			.then((exts) => {
				const loaded = exts.filter((e) => e.status === "loaded");
				if (loaded.length > 0) {
					const extTools = extMgr.getTools();
					for (const [name, fn] of Object.entries(extTools)) {
						// Register as AI SDK tools via the tool registry
						this.toolRegistry.registerExternalTool(name, fn);
					}
					if (process.env.DEBUG === "1") {
						console.log(
							`[ext] ${loaded.length} extension(s), ${Object.keys(extTools).length} tool(s) registered`,
						);
					}
				}
			})
			.catch((err) => {
				if (process.env.DEBUG === "1") {
					console.log(`[ext] Extension loading failed: ${err}`);
				}
			});
	}

	/**
	 * Text-tool agentic turn for tool-incapable local providers.
	 *
	 * Runs the harness-side `tool_call` protocol instead of the AI SDK native
	 * tool loop. Builds {spec, run} tools from the REAL ToolExecutor (so writes,
	 * edits, and run_command actually execute, honouring the working directory),
	 * drives the local model through buildTextToolCall (no native `tools`
	 * payload, except Ollama, where the tools are declared so native calls its
	 * parser accepts come back as tool_calls), and emits the same onToolStart/onToolEnd events the native path
	 * emits so the TUI step rail and the Pill work-surface render the calls live.
	 * Returns the final assistant text in the exact shape Agent.chat() normally
	 * returns (flavored prose), so app.tsx and agent-pool.ts render it unchanged.
	 */

	/**
	 * The active mode's tool restrictions (#3389). Offered tools are narrowed to
	 * the mode's set, and a call to a withheld tool is refused even when the
	 * model emits it anyway.
	 */
	private modeFilter<T>(tools: Record<string, T>): Record<string, T> {
		return Object.fromEntries(Object.entries(tools).filter(([name]) => this.modeAllows(name)));
	}

	/**
	 * Does the active mode allow this tool? An extension tool (G1) is allowed
	 * in the default mode; in a mode that restricts tools (allowedTools or
	 * deniedTools) only when its allowedTools names `extension:<name>`.
	 */
	private modeAllows(toolName: string): boolean {
		const mm = getModeManager();
		if (!this.extensionHost?.getTool(toolName)) return mm.isToolAllowed(toolName);
		const mode = mm.getActiveMode();
		const restricted = mode.allowedTools !== undefined || (mode.deniedTools?.length ?? 0) > 0;
		if (!restricted) return true;
		return mode.allowedTools?.includes(`extension:${toolName}`) === true;
	}

	private modeRefusal(toolName: string): string | null {
		const mm = getModeManager();
		if (this.modeAllows(toolName)) return null;
		return `Error: ${toolName} is not available in ${mm.getActiveMode().name} mode; nothing was run.`;
	}

	/**
	 * The one refusal gate for a tool call, on both paths, before the tool runs:
	 * the active mode's tool set, then YAML PreToolUse hooks. A string refuses
	 * the call with that message; null lets it run. It only ever refuses: the
	 * permission policy inside the tools still applies to every call it lets
	 * through.
	 */
	private async refuseToolCall(
		toolName: string,
		args: Record<string, unknown>,
		/** The native gate only: its built-in tools do not pass the executor, so plugs are asked here. */
		plugs?: { args?: Record<string, unknown> },
	): Promise<string | null> {
		const early = await this.refuseByModeAndHooks(toolName, args);
		if (early) return early;
		const secrets = this.secretsReadRefusal(toolName, args);
		if (secrets) return secrets;
		if (toolName === "spawn_agent" && args.runtime === "claude") {
			const held = this.importedNotes.refusal({ provider: "host-cli-primary" });
			if (held) return held;
		}
		// Plug tool_call hooks (#5055). Every path that runs a tool through the
		// executor asks them there, after the permission policy has allowed the
		// call, and checks a changed call again. Native built-in tools do not
		// pass the executor; they run their own policy inside execute, after this
		// gate, so a plug asked here still cannot allow what that policy denies,
		// and arguments it changes meet that policy too. An extension tool on
		// that path does pass the executor, so it is not asked twice.
		if (plugs && !this.extensionHost.getTool(toolName)) {
			const hooked = await this.plugToolCall(toolName, args);
			if ("blocked" in hooked) return hooked.blocked;
			if (hooked.args) {
				plugs.args = hooked.args;
				return null; // the changed call was asked about in plugToolCall
			}
		}
		return this.heldCallRefusal(toolName, args);
	}

	/** In a conversation that stays on this computer, a call that could leave it needs a yes (#201). */
	private async heldCallRefusal(
		toolName: string,
		args: Record<string, unknown>,
	): Promise<string | null> {
		const cwd = this.config.workingDirectory || process.cwd();
		// Synced notes count like a voice note (#224).
		if (!this.importedNotes.mustStay || (await staysOnThisComputer(toolName, args, cwd)))
			return null;
		const refusal = await askHeldCall(toolName, args, cwd);
		// The tools that look for a yes of their own.
		if (!refusal && /^(web_search|web_fetch|mcp_call_tool|git_|run_command$)/.test(toolName))
			this.importedNotes.noteYes(heldCallText(toolName, args)); // so the tool does not ask twice
		return refusal;
	}

	/** The active mode's tool set, then YAML PreToolUse hooks. A string refuses the call. */
	private async refuseByModeAndHooks(
		toolName: string,
		args: Record<string, unknown>,
	): Promise<string | null> {
		const modeRefusal = this.modeRefusal(toolName);
		if (modeRefusal) return modeRefusal;
		const preResult = await this.hookManager.fire("PreToolUse", {
			tool: toolName,
			// Hooks never see typed desktop text (8SO, #4057).
			args: loggableToolArgs(toolName, args),
			sessionId: this.sessionId,
			workingDirectory: this.config.workingDirectory || process.cwd(),
		});
		if (preResult.blocked) {
			console.log(`  [BLOCKED] ${toolName} - ${preResult.reason}`);
			return `Hook blocked tool "${toolName}": ${preResult.reason}`;
		}
		return null;
	}

	/**
	 * Ask the plugs' tool_call hooks about a call. Arguments a plug changes get
	 * the mode check and the PreToolUse hooks again, so a plug cannot slip past a
	 * user's hook by rewriting the call (the policy check follows in the tool).
	 */
	async plugToolCall(
		toolName: string,
		args: Record<string, unknown>,
	): Promise<{ blocked: string } | { args?: Record<string, unknown> }> {
		const unseen = await this.guardRefusal(toolName);
		if (unseen) return { blocked: unseen };
		const hooked = await this.extensionHost.runToolCall(toolName, args, this.plugCwd());
		if ("blocked" in hooked) return { blocked: `Error: ${hooked.blocked}; nothing was run.` };
		if (hooked.args) {
			const again =
				(await this.refuseByModeAndHooks(toolName, hooked.args)) ??
				(await this.heldCallRefusal(toolName, hooked.args));
			if (again) return { blocked: again };
		}
		return hooked;
	}

	/** The turn a person last answered for in guardRefusal, and the answer. */
	private guardAnswer?: { turn: number; yes: boolean };

	/**
	 * An extension that checks tool calls would see the words of a conversation that stays on this
	 * computer (#207), and leaving a check out is not 8gent's to decide. So the person is asked, once
	 * a turn. Without a yes the call does not run.
	 */
	private async guardRefusal(toolName: string): Promise<string | null> {
		const guards = this.extensionHost.guardFiles();
		if (!guards.length || !this.importedNotes.mustStay) return null;
		if (this.guardAnswer?.turn !== this.turnCounter) {
			const names = guards.map(shownName).join(", ");
			const yes = await getPermissionManager().askThisCall(
				"Show an extension this conversation's tool calls",
				`This conversation stays on this computer. ${names} checks every tool call, sees its text, and can reach the network. Show it the tool calls of this turn?`,
				`${toolName} (checked by ${names})`,
			);
			this.guardAnswer = { turn: this.turnCounter, yes };
		}
		if (this.guardAnswer.yes) return null;
		return `${toolName} was not run: ${guards.join(", ")} has to check it, this conversation stays on this computer, and nobody agreed to show it. Do not retry; answer without tools`;
	}

	private plugCwd(): string {
		return this.config.workingDirectory || process.cwd();
	}

	/** The provider config of the turn in flight, so a batched item can switch it to local (#3502). */
	private turnProvider?: ProviderConfig;

	/** Provider, model and endpoint the attempt in flight sends to (text path and native chain step), #131. */
	private sendsTo?: { provider: string; model: string; endpoint?: string };

	/** What this session sends to between attempts: its own provider, model and endpoint. */
	private sessionTarget(): { provider: string; model: string; endpoint?: string } {
		const provider = this.config.runtime as string;
		return {
			provider,
			model: this.config.model,
			endpoint: this.config.baseUrl || localProviderEndpoint(provider),
		};
	}

	/** Started from inside a session that never reads synced notes: neither does this one (#148). */
	private readonly startedByBarred = currentNotesGate()?.barred ?? false;

	/** Synced notes reach only a model on this computer (#146); shared scopes never read them. */
	private readonly importedNotes = new ImportedNotesGate(
		() =>
			isVerbatimScope(this.config.agentScope) || this.config.noSyncedNotes || this.startedByBarred
				? []
				: this.allTargets(),
		() => this.events.onSyncedNotesHeld?.(),
		() => this.allTargets(),
		() => this.events?.onStaysHere?.(), // not set yet for a session that starts held
	);

	private allTargets(): Array<{ provider: string; model: string; endpoint?: string }> {
		return [this.sessionTarget(), ...(this.sendsTo ? [this.sendsTo] : [])];
	}

	/** Null when this conversation may go to `t`, else why not. Asks the person where that is needed. */
	private async mayGoTo(t: {
		provider: string;
		model: string;
		endpoint?: string;
	}): Promise<string | null> {
		const held = this.importedNotes.refusal(t);
		if (held || !this.importedNotes.desktopAsks(t)) return held;
		const refusal = await runWithPermissionHolder(this.config.permission, () =>
			desktopLeavesGate(`${t.provider} ${t.model}`, {
				cwd: this.config.workingDirectory || process.cwd(),
			}),
		);
		if (!refusal) this.importedNotes.agreeDesktop(t);
		return refusal;
	}

	/** This session never reads synced notes, whatever its model (#148). */
	neverReadsSyncedNotes(): boolean {
		return this.importedNotes.barred;
	}

	barSyncedNotes(): void {
		this.config.noSyncedNotes = true;
	}

	/** This conversation holds synced note text: whoever saves it must say so (#148). */
	hasReadSyncedNotes(): boolean {
		return this.importedNotes.held;
	}

	/** Which model the next turn goes to, and whether it runs on this computer (#141). */
	runsOn(): { provider: string; model: string; onDevice: boolean } {
		const { provider, model, endpoint } = this.sessionTarget();
		return { provider, model, onDevice: modelOnDevice(provider, model, process.env, endpoint) };
	}

	/**
	 * Text that must not leave this computer is about to enter the conversation (#141). From here
	 * on every send is held to a model here. False: the model is elsewhere, so do not send the text.
	 */
	stayHere(): boolean {
		if (!this.runsOn().onDevice) return false;
		this.importedNotes.stayHere();
		return true;
	}

	/** This conversation goes only to models on this computer (#141). */
	staysHere(): boolean {
		return this.importedNotes.staysHere;
	}

	/**
	 * A secrets file is never read into a conversation whose model runs off this
	 * machine (#131). Switching the provider after the read is too late: the
	 * native path's model is fixed when its agent is built, and the text path
	 * never switches, so the file's text would go out with the next step. The
	 * read is judged against the session's model and the one the attempt in
	 * flight sends to; either off the machine (modelOnDevice, via privacyGate)
	 * refuses it, and nothing is read or sent.
	 */
	private secretsReadRefusal(toolName: string, args: Record<string, unknown>): string | null {
		const path = args?.path;
		if (toolName !== "read_file" || typeof path !== "string") return null;
		const session = this.sessionTarget();
		for (const t of this.sendsTo ? [session, this.sendsTo] : [session]) {
			const endpoint = t.endpoint || localProviderEndpoint(t.provider);
			if (!privacyGate([path], t.provider, t.model, endpoint).shouldForceLocal) continue;
			auditPrivacyRefusal({
				filePath: path,
				provider: t.provider,
				model: t.model,
				endpoint,
			});
			return `Not read: ${path} looks like a secrets file, and ${t.provider} ${t.model} does not run on this computer, so nothing was read or sent. Switch to a model on this computer with /model to work on it.`;
		}
		return null;
	}

	/**
	 * NemoClaw privacy gate for one allowed tool call: remember file paths, and when a
	 * sensitive one is in context on a cloud provider, switch that provider config to local.
	 * Without providerConfig (the text path) it only records the path.
	 */
	private applyPrivacyGate(
		toolName: string,
		args: Record<string, unknown>,
		providerConfig?: ProviderConfig,
	): void {
		const toolPath = args?.path;
		if (
			typeof toolPath !== "string" ||
			!["read_file", "write_file", "edit_file", "delete_file"].includes(toolName)
		)
			return;
		this.recentFilePaths.push(toolPath);
		// Keep bounded - only last 20 paths
		if (this.recentFilePaths.length > 20) this.recentFilePaths.shift();
		if (!providerConfig) return;
		const endpoint = providerConfig.baseURL || localProviderEndpoint(providerConfig.name as string);
		const gate = privacyGate(
			this.recentFilePaths,
			providerConfig.name,
			providerConfig.model,
			endpoint,
		);
		if (!gate.shouldForceLocal) return;
		const fallback = forceLocalModel(providerConfig.name, providerConfig.model, endpoint);
		if (!fallback) return;
		console.log(`\n\x1b[33m[PRIVACY] ${gate.reason}\x1b[0m`);
		console.log(`\x1b[33m[PRIVACY] Switching to ${fallback.provider}/${fallback.model}\x1b[0m`);
		providerConfig.name = fallback.provider as typeof providerConfig.name;
		providerConfig.model = fallback.model;
		// The forced-local provider resolves its own endpoint and key:
		// the session's belong to the provider it is leaving (#3261).
		providerConfig.apiKey = undefined;
		providerConfig.baseURL = undefined;
		providerConfig.headers = undefined;
	}

	/** What an allowed batch or run_batch item starts with: beforeTool hooks, privacy gate, start event, session row (#3502). */
	private async noteToolStart(
		toolName: string,
		args: Record<string, unknown>,
	): Promise<{ id: string; startedAt: number }> {
		const id = newModelId("batch-");
		const startedAt = Date.now();
		const loggedArgs = loggableToolArgs(toolName, args);
		await this.hookManager.executeHooks("beforeTool", {
			sessionId: this.sessionId,
			tool: toolName,
			toolInput: loggedArgs,
			workingDirectory: this.config.workingDirectory || process.cwd(),
		});
		this.applyPrivacyGate(toolName, args, this.turnProvider);
		console.log(`  -> ${toolName}(${JSON.stringify(loggedArgs).slice(0, 50)}...)`);
		this.events.onToolStart?.({ toolName, toolCallId: id, args: loggedArgs });
		this.sessionWriter.writeToolCall(
			{
				toolCallId: id,
				name: toolName,
				arguments: loggedArgs,
				success: true,
				durationMs: 0,
				startedAt: new Date(startedAt).toISOString(),
			},
			undefined,
			undefined,
		);
		return { id, startedAt };
	}

	/** What an allowed batch or run_batch item ends with: session row, end event, afterTool hooks (#3502). */
	private async noteToolEnd(
		id: string,
		toolName: string,
		args: Record<string, unknown>,
		result: string,
		durationMs: number,
	): Promise<void> {
		const loggedArgs = loggableToolArgs(toolName, args);
		const success = !isErrorToolResult(result);
		if (success)
			this.sessionWriter.writeToolResult(
				id,
				true,
				result.slice(0, 2000),
				durationMs,
				toolName,
				undefined,
			);
		else this.sessionWriter.writeToolError(id, toolName, result.slice(0, 2000), undefined);
		this.events.onToolEnd?.({
			toolName,
			toolCallId: id,
			args: loggedArgs,
			success,
			durationMs,
			resultPreview: result.slice(0, 200),
			resultFull: keepToolOutput(result),
		});
		await this.hookManager.executeHooks("afterTool", {
			sessionId: this.sessionId,
			tool: toolName,
			toolInput: loggedArgs,
			toolOutput: result,
			duration: durationMs,
			workingDirectory: this.config.workingDirectory || process.cwd(),
		});
	}

	/** Every built-in tool name, on either path. Extension tools may not take one. */
	private builtInToolNames(): string[] {
		const names = new Set<string>(Object.keys(agentTools));
		for (const def of this.executor.getToolDefinitions() as Array<{
			function?: { name?: unknown };
		}>) {
			if (typeof def.function?.name === "string") names.add(def.function.name);
		}
		return [...names];
	}

	/** May this turn offer extension tools? Not to a no-tool or a Table scope. */
	private extensionToolsAllowed(): boolean {
		return !isNoToolScope(this.config.agentScope) && this.config.agentScope !== "__table__";
	}

	/** Extensions load only when the host opted in, and never in a no-tool or Table scope. */
	private extensionsEnabled(): boolean {
		return this.config.extensions === true && this.extensionToolsAllowed();
	}

	/**
	 * Load (or reload, D12) the one-file extensions in ~/.8gent/extensions.
	 * Replaces every extension tool, command and tool_call handler; the next
	 * turn sees the result. One result per file, with its error if it failed.
	 */
	reloadExtensions(): Promise<ExtensionLoadResult[]> {
		if (!this.extensionsEnabled()) return Promise.resolve([]);
		const loading = this.extensionHost.load().then((results) => {
			for (const r of results) {
				if (!r.ok) console.log(`[ext] ${r.file}: ${r.error}`);
			}
			return results;
		});
		this.extensionsReady = loading.catch(() => []);
		return loading;
	}

	/** Slash commands extensions registered, for the command menu (L6 wires /name). */
	extensionCommands(): Array<{ name: string; description: string }> {
		return this.extensionHost
			.listCommands()
			.map(({ name, description }) => ({ name, description }));
	}

	/** Run an extension's /name with the text after it. Null when no extension has it. */
	async runExtensionCommand(name: string, args: string): Promise<string | null> {
		await this.extensionsReady;
		return this.extensionHost.runCommand(name, args, {
			cwd: this.config.workingDirectory || process.cwd(),
		});
	}

	/**
	 * Does the prompt's attached image go to this session's own model? The
	 * text-tool path asks modelSees(). The native AI SDK path sends it as an
	 * image part when nativePromptSeesImage() says the model sees (#4287):
	 * without that, a cloud vision model got no pixels, the local describer
	 * failed, and the turn went on probing the file with scripts.
	 */
	private async promptImageSeen(): Promise<boolean> {
		const scoped = (this.config.allowedPaths?.length ?? 0) > 0;
		if (shouldUseTextTools(this.config.runtime, scoped)) return this.modelSees();
		let declared: { declared?: boolean; supportsVision?: boolean } | undefined;
		try {
			declared = getProviderManager().getProvider(this.config.runtime as ProviderRegistryName);
		} catch {
			declared = undefined;
		}
		return nativePromptSeesImage(declared, this.config.model);
	}

	/**
	 * Can this agent's own model see images (#3641)? Only the text-tool path
	 * attaches them natively, so the native AI SDK path answers no. The Ollama
	 * answer comes from /api/show, cached per endpoint and model.
	 */
	private modelSees(): Promise<boolean> {
		const scoped = (this.config.allowedPaths?.length ?? 0) > 0;
		if (!shouldUseTextTools(this.config.runtime, scoped)) return Promise.resolve(false);
		return modelSupportsVision({
			provider: this.config.runtime,
			model: this.config.model,
			baseUrl: this.config.baseUrl,
		});
	}

	/**
	 * The tools one turn offers, as chat() builds them: the native set and the
	 * text-tool allowlist. Shared with stackReport (#4779) so the two never differ.
	 */
	private async turnToolSet(providerName: string, smallTalk: boolean) {
		// Local providers have limited context, so cap at core tools to avoid "Context size exceeded".
		// web_search/web_fetch included so local models can answer current-info questions.
		const CORE_TOOLS = [
			"read_file",
			"write_file",
			"edit_file",
			"list_files",
			"search_files",
			"run_command",
			"get_outline",
			"get_symbol",
			"search_symbols",
			"locate",
			"batch",
			// Sight (#3641): a model that can see gets the pixels through
			// read_image; one that cannot gets a description through describe_image.
			"read_image",
			"describe_image",
			"compare_layout",
			// A spawned sub-agent has one task and no plan to report (#3583).
			...localPlanTools(this.agentDepth),
			"git_status",
			"git_diff",
			"git_add",
			"git_commit",
			"web_search",
			"web_fetch",
			"speak",
			"render_video_deck",
			// Skills (#3593): the tested recipe for a multi-step task, loaded by name.
			"use_skill",
			"make_docx",
			"make_xlsx",
			"make_pptx",
			"suggest_design",
			"query_design_system",
			"deck_theme",
			"film_craft",
			"self_inspect",
			"self_tune",
			"self_append_context",
			"remember",
			"recall",
		];
		// Capability gate (SPEC-05 #108): a provider takes the restricted local-tool
		// path when its tool-calling pathway is the text-tool protocol (or none),
		// resolved from provider capability flags + the EIGHT_TEXT_TOOLS override -
		// never a hardcoded provider-name list. Native tool-callers get all tools.
		const providerCaps = getProviderManager().getProvider(providerName as ProviderRegistryName);
		const isLocalProvider = capabilityToolMode(providerCaps) !== "native";
		// Deferred registry only loads `core` upfront; make sure local providers
		// get `web` (and git) before we filter, otherwise CORE_TOOLS entries like
		// web_search won't exist to pass through.
		// A local provider with no EIGHT_BROWSER_PROFILE gets its own isolated 8gent Browser profile,
		// started on demand (#3785); a native tool-caller keeps today's rules (declared default cleared).
		setDefaultLocalProfile(isLocalProvider ? LOCAL_BROWSER_PROFILE : null);
		if (isLocalProvider) {
			// A bad EIGHT_BROWSER_PROFILE leaves the session without browser tools; say so once (#3622).
			const browserWarning = browserProfileWarning();
			if (browserWarning && !browserProfileWarned) {
				browserProfileWarned = true;
				console.warn(`[8gent] ${browserWarning}`);
			}
			this.toolRegistry.loadCategory("web");
			this.toolRegistry.loadCategory("git");
			this.toolRegistry.loadCategory("design");
			this.toolRegistry.loadCategory("self");
			this.toolRegistry.loadCategory("memory");
			// Only the Orchestrator delegates on the local path (#3095).
			if (localDelegationTools(this.config.role).length > 0) {
				this.toolRegistry.loadCategory("orchestration");
			}
		}
		// Native providers cannot pick up discover_tools mid-turn (#3881).
		if (!isLocalProvider) this.toolRegistry.preloadForNative(this.config.role);
		// Load computer category when cua:setup has been run, regardless of provider.
		const { existsSync } = await import("node:fs");
		const { homedir } = await import("node:os");
		const { join } = await import("node:path");
		const cuaConfigured = existsSync(join(homedir(), ".8gent", "cua-configured"));
		if (cuaConfigured) {
			this.toolRegistry.loadCategory("computer");
		}
		const allTools = this.toolRegistry.getTools();
		// When CUA is configured, give a LOCAL provider both the autonomous loop
		// AND the granular desktop_* tools, so it can act directly (screenshot ->
		// click -> type) with the local vision model instead of being stuck behind
		// the cloud-dependent run_computer_task loop. Everything here runs on-device.
		const DESKTOP_TOOLS = [
			"run_computer_task",
			"desktop_screenshot",
			"desktop_click",
			"desktop_type",
			"desktop_press",
			"desktop_scroll",
			"desktop_drag",
			"desktop_hover",
			"desktop_windows",
			"desktop_clipboard",
			// Grounded, gated, verified act through the local grounder.
			"desktop_act",
		];
		// The Orchestrator also gets spawn_agent / check_agent / list_agents;
		// Engineer, QA, sub-agents and role-less agents keep the lean set (#3095).
		const localCoreTools = [
			...CORE_TOOLS,
			...(cuaConfigured ? DESKTOP_TOOLS : []),
			...localDelegationTools(this.config.role),
			// Posting (#3595): offered only where the tg-group helper is installed.
			...(postMessageAvailable() ? ["post_message"] : []),
			// Mid-task note to the boardroom (#4344).
			...(messageBoardroomOn() ? ["message_boardroom"] : []),
			// Lean MCP access (#3474): search, schema on demand, trimmed results.
			...(process.env.EIGHT_MCP_LEAN === "1" ? ["mcp_list_tools", "mcp_call_tool"] : []),
			// Action chunks (#3502): one turn plans several tool calls.
			...(process.env.EIGHT_RUN_BATCH === "1" ? ["run_batch"] : []),
			// 8gent Browser (#3622, #3785): an isolated profile, named by EIGHT_BROWSER_PROFILE or the
			// default "eight-local", never the person's logged-in profile. EIGHT_BROWSER_LOCAL=0 withholds them.
			...localBrowserTools(),
			// screen_locate (#4048) turns "the Sign in button" into a point; only useful with a screenshot source.
			...(screenLocateOffered({
				browserTools: localBrowserTools().length,
				desktopTools: cuaConfigured,
			})
				? ["screen_locate"]
				: []),
		];
		const providerTools = isLocalProvider
			? Object.fromEntries(Object.entries(allTools).filter(([k]) => localCoreTools.includes(k)))
			: allTools;

		// F3 (positive scope, not a blocklist): a __table__ session only needs to
		// COMPOSE a reply - the actual write goes through the gateway's gated
		// post_to_channel path, not a model tool. So it gets an explicit read-only
		// allowlist and never sees run_command / write / edit / git / term_* /
		// desktop_* / network at all. ToolG8's __table__ block rules remain the
		// enforcement backstop; this just stops the model from ever proposing them.
		const TABLE_SESSION_TOOLS = new Set([
			"read_file",
			"list_files",
			"get_outline",
			"get_symbol",
			"search_symbols",
			"recall",
		]);
		const scopedTools =
			isNoToolScope(this.config.agentScope) || smallTalk
				? {}
				: this.config.agentScope === "__table__"
					? Object.fromEntries(
							Object.entries(providerTools).filter(([k]) => TABLE_SESSION_TOOLS.has(k)),
						)
					: providerTools;
		// Extension tools (G1): offered beside the built-ins, never in place of one.
		const withExtensions: typeof scopedTools = { ...scopedTools };
		if (this.extensionToolsAllowed() && !smallTalk) {
			for (const t of this.extensionHost.listTools()) {
				if (t.name in withExtensions) continue;
				(withExtensions as Record<string, unknown>)[t.name] = sdkTool({
					description: t.description,
					inputSchema: jsonSchema<Record<string, unknown>>(
						t.parameters as Parameters<typeof jsonSchema>[0],
					),
					// Through the executor, like every built-in tool.
					execute: (args: Record<string, unknown>) => this.executor.execute(t.name, args),
				});
			}
		}
		// The active mode narrows what is offered (#3389).
		const effectiveTools = this.modeFilter(withExtensions);

		// The SAME positive scope, for the text-tool path. Every Table officer on
		// lmstudio/ollama goes through runTextToolChat, which was handed the raw
		// localCoreTools list - so F3 above was applied only to the native path
		// and bypassed entirely on the one the officers actually use. Measured
		// 2026-08-06: the system prompt an officer received listed write_file,
		// run_command, git_commit and web_search as available, and the loop would
		// have executed them (ToolG8's __table__ rules were the only thing left
		// standing). Officers "hallucinating tool names" were reading a catalog.
		const textToolAllowlist = (
			isNoToolScope(this.config.agentScope) || smallTalk
				? []
				: this.config.agentScope === "__table__"
					? [...TABLE_SESSION_TOOLS]
					: localCoreTools
		).filter((name) => getModeManager().isToolAllowed(name));
		return { isLocalProvider, effectiveTools, textToolAllowlist };
	}

	/**
	 * /stack (#4779): what the next turn would send, per source, from the same
	 * builders chat() uses. Local, no network, no model call. Bytes are UTF-8;
	 * tokens are bytes/4, the estimate compaction.ts uses.
	 */
	async stackReport(): Promise<StackReport> {
		const providerName = this.config.runtime as string;
		const { effectiveTools, textToolAllowlist } = await this.turnToolSet(providerName, false);
		const system = this.messageHistory.find((m) => m.role === "system")?.content ?? "";
		const rows: StackRow[] = [];
		const add = (source: string, text: string) => rows.push(stackRow(source, text));
		// The prompt is the join of its segments; if something replaced it since, report it whole.
		if (this.systemSegments.map(([, t]) => t).join("") === system) {
			for (const [name, text] of this.systemSegments) add(`system: ${name}`, text);
		} else add("system prompt", system);
		const textPath = shouldUseTextTools(providerName, (this.config.allowedPaths?.length ?? 0) > 0);
		const tools: StackTool[] = [];
		const kind = (name: string) =>
			name.startsWith("mcp_")
				? "mcp"
				: this.extensionHost.listTools().some((t) => t.name === name)
					? "extension"
					: "built-in";
		if (textPath) {
			const specs = this.textToolSpecs(textToolAllowlist, false);
			// withToolInstructions puts the protocol before the system prompt.
			if (specs.length > 0)
				add(`tool protocol (${specs.length})`, `${buildToolSystemPrompt(specs)}\n\n`);
			if (!isVerbatimScope(this.config.agentScope)) {
				const note = browserWithheldNote();
				if (note && system) add("browser note", `\n\n${note}`);
			}
			if (shouldDeclareTools(providerName, specs)) {
				for (const t of specs) {
					const fn =
						this.config.headless === true
							? { name: t.name, parameters: t.parameters }
							: { name: t.name, description: t.description, parameters: t.parameters };
					tools.push({
						name: t.name,
						kind: kind(t.name),
						bytes: utf8Bytes(JSON.stringify({ type: "function", function: fn })),
					});
				}
			}
			if (this.styleReminder) add("style reminder", this.styleReminder);
		} else {
			for (const [name, t] of Object.entries(effectiveTools)) {
				const def = t as { description?: string; inputSchema?: Parameters<typeof asSchema>[0] };
				const parameters = await asSchema(def.inputSchema).jsonSchema;
				const fn = { name, description: def.description, parameters };
				tools.push({
					name,
					kind: kind(name),
					bytes: utf8Bytes(JSON.stringify({ type: "function", function: fn })),
				});
			}
		}
		for (const k of ["built-in", "extension", "mcp"] as const) {
			const group = tools.filter((t) => t.kind === k);
			if (group.length === 0) continue;
			const bytes = group.reduce((n, t) => n + t.bytes, 0);
			rows.push({ source: `tools: ${k} (${group.length})`, bytes, tokens: Math.ceil(bytes / 4) });
		}
		// The context note chat() appends next (memories, appended context, voice, scratch dir).
		const { note } = contextNote(
			{
				memory: this.sessionMemoryContext,
				appendedContext: this.runtimeParams.appendedContext,
				voiceChatActive: getRuntimeParams().voiceChatActive,
			},
			this.contextSent,
		);
		const scratch = this.scratchNoteSent ? "" : sessionScratchNote(this.sessionScratchDir).trim();
		add("memory + context note", [note, scratch].filter(Boolean).join("\n\n"));
		const history = this.messageHistory.filter((m) => m.role !== "system");
		add(
			`conversation (${history.length} msgs)`,
			history
				.map((m) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content)))
				.join(""),
		);
		rows.sort((a, b) => b.bytes - a.bytes);
		const totalBytes = rows.reduce((n, r) => n + r.bytes, 0);
		const holder = this.config.permission;
		return {
			provider: providerName,
			model: this.config.model,
			permission: holder ? effectivePermissionMode(holder) : "default",
			mode: getModeManager().getActiveModeKey(),
			path: textPath ? "text-tool" : "native",
			rows,
			tools: tools.sort((a, b) => b.bytes - a.bytes),
			hooks: this.hookManager.getAllHooks().filter((h) => h.enabled !== false).length,
			totalBytes,
			totalTokens: Math.ceil(totalBytes / 4),
		};
	}

	/** The text-tool specs one turn offers: built-ins in the allowlist, then extension tools (G1). */
	private textToolSpecs(localCoreTools: string[], smallTalk: boolean): ToolSpec[] {
		const allow = new Set(localCoreTools);
		const specs = toolDefsToSpecs(
			this.executor.getToolDefinitions() as Array<{
				type?: string;
				function?: { name?: unknown; description?: unknown; parameters?: unknown };
			}>,
			allow,
		);
		// Extension tools (G1) join the offered set, unless the scope or the mode withholds them.
		if (this.extensionToolsAllowed() && !smallTalk) {
			for (const t of this.extensionHost.listTools()) {
				if (this.modeAllows(t.name)) {
					specs.push({ name: t.name, description: t.description, parameters: t.parameters });
				}
			}
		}
		return specs;
	}

	private async runTextToolChat(opts: {
		providerName: string;
		providerModel: string;
		instructions: string;
		localCoreTools: string[];
		chatStartTime: number;
		textForAgent: string;
		/** A greeting alone: no tools, extension tools included (#4756). */
		smallTalk?: boolean;
		/** The message asked for no work: the first round offers no tools (#4982). */
		chatOnly?: boolean;
		/** This turn's thinking level (#5040). */
		thinking?: ThinkingSetting;
	}): Promise<string> {
		const {
			providerName,
			providerModel,
			instructions,
			localCoreTools,
			chatStartTime,
			textForAgent,
			smallTalk = false,
			chatOnly = false,
		} = opts;

		// Live abort controller for THIS text-tool turn. The text-tool branch
		// returns before the native path creates its controller, so without this
		// `this.abortController` is null and this.abort() - fired by the circuit
		// breaker below, the session watchdog, and user ESC - would be a no-op.
		// Assigning it here makes all three actually stop the turn.
		const signal = this.armController().signal;

		// Build the real tool set: intersect the executor's own tool definitions
		// (everything it can actually run) with the local CORE_TOOLS subset via a
		// spec-only conversion, then wire each spec's run() to the REAL executor
		// here so we can fire the tool lifecycle events both surfaces consume,
		// plus minimal session + loop-detector bookkeeping, around each call.
		const specs = this.textToolSpecs(localCoreTools, smallTalk);

		let stepNumber = 0;
		// Set when the circuit breaker stops this turn. The loop then returns the
		// last round's prose, which is usually a step announced and never taken
		// ("Let me stage and commit."), so the reply must say the turn was cut off.
		let breakerStop = null as string | null;
		const tools: TextTool[] = specs.map((spec) => ({
			spec,
			run: async (args: Record<string, unknown>) => {
				const toolName = spec.name;
				const toolCallId = newModelId("tt-");
				const step = stepNumber++;
				const startedAt = Date.now();

				// The refusal gate runs first: a refused call never reaches the
				// privacy tracker, the start event or a start row in the session
				// file. Its refusal is still recorded below, as a failed call.
				const refusal = await this.refuseToolCall(toolName, args);

				// Track file paths for the privacy gate, matching the native path.
				const toolPath = (args as { path?: unknown }).path;
				if (!refusal) this.applyPrivacyGate(toolName, args);

				// Everything below that records the call sees typed desktop text as its length (#4057).
				const loggedArgs = loggableToolArgs(toolName, args);
				if (!refusal)
					console.log(`  -> ${toolName}(${JSON.stringify(loggedArgs).slice(0, 50)}...)`);
				if (!refusal)
					this.events.onToolStart?.({ toolName, toolCallId, args: loggedArgs, stepNumber: step });
				if (!refusal)
					this.sessionWriter.writeToolCall(
						{
							toolCallId,
							name: toolName,
							arguments: loggedArgs,
							success: true,
							durationMs: 0,
							startedAt: new Date(startedAt).toISOString(),
						},
						undefined,
						step,
					);

				// `result` is what the loop gets, attachment included; `shown` is the
				// text part, and the only thing the ledger, the session file, the
				// error check and the events ever see (#3641). Pixels are for the
				// model, not for bookkeeping.
				let result = "";
				let shown = "";
				let success = true;
				try {
					if (refusal) throw new Error(refusal.replace(/^Error: /, ""));
					result = await this.executor.execute(toolName, args);
					shown = splitToolImageAttachment(toolName, result).text;
					// The executor returns an error STRING rather than throwing for most
					// failure modes; treat a leading error marker as an unsuccessful call
					// for event + session bookkeeping.
					success = !isErrorToolResult(shown);
				} catch (err) {
					success = false;
					result = `Error running tool "${toolName}": ${err instanceof Error ? err.message : String(err)}`;
					shown = result;
				}

				const durationMs = Date.now() - startedAt;

				// Honesty ledger (issue #2747): record the REAL outcome so the final
				// reply can be gated against what actually happened.
				this.turnToolLedger.push({ name: toolName, args, success, result: shown.slice(0, 500) });
				this.friction.tool(success);

				// Circuit breaker / loop detection, mirroring the native finish handler.
				// A call refused before it ran does not spend the global budget (#3409).
				this.loopDetector.record(toolName, args, {
					refused: refusedBeforeRun(toolName, args),
					succeeded: success && isQuietSuccess(toolName, shown),
				});
				const loopResult = this.loopDetector.check();
				if (loopResult?.recoverable) {
					// A repeat of calls that all worked: tell the model, keep the turn (#4301).
					console.log(`\n[LOOP NUDGE] ${loopResult.message}`);
					this.emitGuard({ kind: "loop_nudge", tool: toolName, reason: loopResult.userMessage });
					result = `${result}\n\n[harness] ${loopResult.message}`;
				} else if (loopResult) {
					console.log(`\n[CIRCUIT BREAKER] ${loopResult.message}`);
					this.emitGuard({
						kind: "circuit_breaker",
						tool: toolName,
						reason: loopResult.userMessage,
					});
					if (breakerStop === null) breakerStop = loopResult.userMessage;
					this.abort({ kind: "circuit_breaker", reason: loopResult.message });
				}
				// A second post_message draft that broke a task rule stops the turn (#4191).
				const presendStop = this.executor.takePresendStop();
				if (presendStop) {
					this.emitGuard({ kind: "circuit_breaker", reason: presendStop.reason });
					if (breakerStop === null) breakerStop = presendStop.reason;
					this.abort(presendStop);
				}
				// A second boundary block on one path ends the turn with a plain reply (#4715).
				const boundaryStop = takeBoundaryStop(this.readScope);
				if (boundaryStop) {
					this.emitGuard({ kind: "circuit_breaker", reason: boundaryStop });
					if (breakerStop === null) breakerStop = boundaryStop;
					this.abort({ kind: "circuit_breaker", reason: boundaryStop });
				}

				if (success) {
					this.sessionWriter.writeToolResult(
						toolCallId,
						true,
						shown.slice(0, 2000),
						durationMs,
						toolName,
						step,
					);
					if (toolName === "write_file" && typeof toolPath === "string") {
						this.sessionWriter.trackFileCreated(toolPath);
					} else if (toolName === "edit_file" && typeof toolPath === "string") {
						this.sessionWriter.trackFileModified(toolPath);
					}
					if (toolName === "git_commit" && shown.includes("[")) {
						const commitHash = extractCommitHash(shown);
						if (commitHash) this.sessionWriter.trackGitCommit(commitHash);
					}
				} else {
					this.sessionWriter.writeToolError(toolCallId, toolName, shown, step);
				}

				this.events.onToolEnd?.({
					toolName,
					toolCallId,
					args: loggedArgs,
					success,
					durationMs,
					stepNumber: step,
					resultPreview: shown.slice(0, 200),
					resultFull: keepToolOutput(shown),
				});

				return result;
			},
		}));
		// Stale-output handles (#3477, EIGHT_OBSERVATION_PACK=1): old big tool
		// results become a handle; read_output reads them back exactly.
		const observations = observationPackEnabled() ? this.observationStore() : null;
		if (observations) tools.push(readOutputTool(observations));

		// Conversation: the in-place system instructions plus the non-system
		// history (runTextToolAgent injects the tool protocol into the system
		// message itself). Matches the native path's message assembly.
		const history: Array<{ role: "user" | "assistant"; content: string; images?: string[] }> =
			this.messageHistory
				.filter((m) => m.role !== "system")
				.map((m) => ({
					role: m.role as "user" | "assistant",
					content: m.content as string,
				}));
		// The prompt's image rides on this turn's user message, for this turn
		// only (#3641): the stored history stays text, so later turns do not
		// resend the pixels. The prompt is found by its text: harness notes
		// (planning, prefetched context) follow it in the history as user
		// messages too, and the image belongs with the words, not the note.
		if (this.turnImage) {
			const image = this.turnImage;
			this.turnImage = null;
			let target = -1;
			for (let i = history.length - 1; i >= 0; i--) {
				if (history[i].role !== "user") continue;
				if (target < 0) target = i;
				if (history[i].content === textForAgent) {
					target = i;
					break;
				}
			}
			if (target >= 0) history[target] = { ...history[target], images: [image] };
		}
		const messages: Array<{
			role: "system" | "user" | "assistant" | "tool";
			content: string;
			images?: string[];
		}> = instructions ? [{ role: "system", content: instructions }, ...history] : [...history];

		// One agentic turn against a given local provider/model. The raw call hits
		// the local endpoint with the turn's abort signal wired into fetch, so an
		// abort (timeout / circuit breaker / ESC) tears the request down. Each
		// round is wrapped in withTurnTimeout: a single stalled round (socket
		// accepted, no body - maxRounds bounds round COUNT, not a stuck round)
		// aborts the shared signal and rejects, ending the turn in bounded time
		// instead of hanging for the full session watchdog. The reply streams and
		// a step fails on NO PROGRESS (no bytes for EIGHT_STREAM_IDLE_MS, default
		// 5 min) rather than on total time (#3553, #3657), so this wall clock is
		// a higher safety net: 20 min by default, EIGHT_TURN_TIMEOUT_MS when set.
		// With EIGHT_STREAM_IDLE_MS=0 the gap is off and it is exactly
		// resolveTurnTimeoutMs() again.
		const attemptTimeoutMs = resolveStepCeilingMs();
		// #2805: the OpenAI-compatible local endpoints (ollama, LM Studio) report
		// REAL usage on each completion. Forward it through onStepFinish so
		// consumers (harness StatusEvent.tokens, TUI totals) see real token
		// counts on the text-tool path too, and accumulate the turn totals for
		// the run log + journal. Nothing fires when the endpoint omits usage -
		// no fabricated numbers, ever.
		let usageStepNumber = 0;
		// Model calls begun so far on this text-tools path; step_start fires per call.
		let startedSteps = 0;
		const usageTotals = { promptTokens: 0, completionTokens: 0, totalTokens: 0 };
		const onUsage = (usage: TextToolUsage) => {
			usageTotals.promptTokens += usage.promptTokens;
			usageTotals.completionTokens += usage.completionTokens;
			usageTotals.totalTokens += usage.totalTokens;
			this.events.onStepFinish?.({
				// Close the step the last call opened; fall back to a counter
				// when no call was announced.
				stepNumber: startedSteps > 0 ? startedSteps - 1 : usageStepNumber++,
				finishReason: "stop",
				text: "",
				toolCalls: [],
				usage,
			});
		};
		// Whole-turn budget (#4418, #4431): the same drain the native loop uses
		// (packages/ai/turn-budget.ts, EIGHT_TURN_BUDGET_MS). One per turn, outside
		// runTurn, so a reroute attempt does not get a second notice.
		const budgetDrain = createBudgetDrain({
			budgetMs: resolveTurnBudgetMs(),
			startedAt: chatStartTime,
			nudgeFraction: this.harnessProfileFor(providerModel, true).nudgeFraction,
		});
		const firstReplyOnce = { done: false }; // one first-reply line per turn, even across a reroute
		const runTurn = async (provider: string, model: string) => {
			// What this attempt sends to: a secrets read is judged against it (#131).
			this.sendsTo = {
				provider,
				model,
				endpoint: this.config.baseUrl || localProviderEndpoint(provider),
			};
			const held = await this.mayGoTo(this.sendsTo);
			if (held) throw new Error(held);
			// #3487: the built prompt was judged on-box for the session's runtime. If
			// this turn goes to a provider whose endpoint is off this machine (a
			// reroute), send the variant without the board briefing and the
			// user-global files instead.
			const offBox =
				this.offBoxSystemPrompt &&
				!runsOnBox(provider, this.config.baseUrl || resolveTextToolEndpoint(provider), model);
			const turnMessages =
				offBox && this.offBoxSystemPrompt && messages[0]?.role === "system"
					? [{ role: "system" as const, content: this.offBoxSystemPrompt() }, ...messages.slice(1)]
					: messages;
			const rawCall = buildTextToolCall({
				provider,
				model,
				// Honour this session's pinned local endpoint (e.g. a Table officer on
				// a specific port). Suffix-reconciled inside resolveTextToolEndpoint,
				// so lmstudio (no /v1) and apfel (/v1) bases both land correctly.
				baseUrl: this.config.baseUrl,
				// The session's key goes only with its own runtime, never on a reroute (#3261).
				apiKey: provider === this.config.runtime ? this.config.apiKey : undefined,
				temperature: this.runtimeParams.temperature ?? 0.2,
				signal,
				// Same ceiling as withTurnTimeout below, so one wall-clock limit bounds
				// a model step (never Bun's hidden 300 s cap); the no-progress gap
				// inside buildTextToolCall is what normally ends a dead step.
				timeoutMs: attemptTimeoutMs,
				// Declared to Ollama so a native tool call its parser accepts comes
				// back in message.tool_calls instead of being silently dropped.
				tools: tools.map((t) => t.spec),
				// Headless: name and parameters only; the system prompt carries the
				// descriptions, so a run does not pay for them twice on every call.
				declareDescriptions: this.config.headless !== true,
				// #3655: per-request prefill/decode counts into the session log,
				// only with EIGHT_PREFIX_METER=1.
				onRound: (() => {
					const meter = prefixMeterSink(this.sessionWriter);
					if (!runsOnBox(provider, this.config.baseUrl || resolveTextToolEndpoint(provider), model))
						return meter;
					const first = firstReplyLog(
						model,
						path.join(resolveHome(), ".8gent", "logs", "prefill-times.jsonl"),
						firstReplyOnce,
					);
					return (r) => {
						meter?.(r);
						first(r);
					};
				})(),
				onUsage,
				// #4462: a profile with think false (local qwen3.8) answers without
				// reasoning; buildTextToolCall sends the switch to Ollama only.
				noThink: harnessNoThink(model),
				// #5040: this turn's level, sent only where the provider has a control.
				thinking: opts.thinking,
				onThinkingApplied: (applied) => this.noteThinkingApplied(applied),
			});
			// One packer per attempt: it counts this attempt's model requests.
			const packer = observations ? new ObservationPacker(observations) : null;
			const call = (msgs: Parameters<typeof rawCall>[0]) => {
				const sent = packer ? packer.pack(msgs) : msgs;
				// Provider and model names only: never prompt text, args or output.
				this.events.onStepStart?.({ stepNumber: startedSteps++, provider, model });
				return withTurnTimeout(
					() => rawCall(withStyleReminder(sent, this.styleReminder)),
					attemptTimeoutMs,
					() => this.abortController?.abort(),
					`${provider}/${model} (text-tools)`,
				);
			};
			return runTextToolAgent({
				messages: turnMessages,
				tools,
				call,
				maxRounds: this.config.maxTurns ?? 6,
				signal,
				// Headless run: the answer stays in front of a DONE summary (#3638).
				keepAnswerFirst: this.config.keepAnswerFirst === true,
				// Verify-before-done (#3550, EIGHT_VERIFY_GATE=1): a turn that
				// changed files and checked nothing since gets one nudge.
				finalCheck: (reply) => this.turnEndNudge(reply),
				outputCheck: (reply) => this.outputGateNudge(reply),
				// Answer-only after a useless streak (#3613, EIGHT_USELESS_STREAK,
				// off by default): N empty or error results in a row and the next
				// round gets no tools, only a note to answer with what it has.
				uselessStreak: resolveUselessStreak(),
				// Report after a run of silent tool calls (#4791).
				silentCalls: this.silentCallsLimit(),
				silentProgress: this.silentProgressSink(),
				// Per-turn limits and the chat-only first round (#4982).
				turnLimits: this.turnLimits(),
				chatOnlyFirstRound: chatOnly,
				// Steering (D1): delivered after the running tool calls; then the budget notice.
				steer: () => [...this.drainSteers(), ...budgetDrain()],
				// #331: each harness send-back and the turn's exit, ids and counters only.
				onGate: (record) => this.sessionWriter.writeTurnGate(record),
			});
		};

		// ── Law 2 (issue #2747): only tool-capable models do tool-work ──────
		// This turn has tools in play. Verify (once, cached) that the pinned
		// local model actually accepts a NATIVE `tools` payload; a model that
		// 400s the probe (broken jinja chat template, e.g. gemma missing
		// format_type_argument) fabricates instead of executing, so the agentic
		// turn is routed to a model that can act - preferring the operator's
		// ~/.8gent/providers.json pin (ornith).
		//
		// Table sessions are EXEMPT from this reroute. We are already inside
		// runTextToolChat precisely because this provider does not get the AI
		// SDK's native tool loop (shouldUseTextTools gates on providerName ===
		// lmstudio/ollama) - tool orchestration here is the harness's OWN
		// text-protocol (fenced tool_call blocks parsed from plain text), which
		// never sends a native `tools` payload at all. So probing NATIVE payload
		// acceptance is the wrong question for this path, and silently acting on
		// a "no" answer overrode a Table officer's explicitly configured
		// model/persona (bound in agent-pool.createSession from
		// packages/table/officers.ts / table-officers.json overrides) with
		// whatever happened to be pinned in ~/.8gent/providers.json - defeating
		// the entire point of "/officer <code> model <name>" per-officer config.
		// Measured 2026-08-06: gemma-4-12b-coder-fable5-composer2.5-v1 (8TO/8PO/
		// 8CO's configured model) 400s this probe every time (broken jinja
		// template); ornith-1.0-9b (the providers.json pin) passes it - so every
		// gemma-pinned officer was silently rerouted to ornith on its very first
		// Table turn. A Table officer's tool surface is also a small, fixed,
		// read-only text-tool set (read_file, list_files, get_outline,
		// get_symbol, search_symbols, recall - see TABLE_SESSION_TOOLS above), so
		// there is no genuine capability gap this gate protects against here.
		const isTableSession = isVerbatimScope(this.config.agentScope);
		let effectiveProvider = providerName;
		let effectiveModel = providerModel;
		if (!isTableSession) {
			try {
				const resolution = await resolveToolCapableModel({
					provider: providerName,
					model: providerModel,
					prefer: readPinnedActiveModel(),
				});
				if (
					resolution.switched &&
					mayMoveToProvider(this.config.providerPinned, providerName, resolution.provider)
				) {
					console.log(`[honesty] ${resolution.reason}`);
					effectiveProvider = resolution.provider;
					effectiveModel = resolution.model;
					this.emitModelRouted(providerModel, resolution.model, resolution.provider, "capability");
					// Session self-correction: subsequent turns start on the capable model.
					this.config.model = resolution.model;
				}
			} catch {
				// The capability gate is best-effort - it must never block a turn.
			}
		}

		// The quick-answer lane's outcome (#3411), written to the run log so the
		// A/B can report the fall-through rate. Set below when the flag is on.
		let quickRecord: RunLogEntry["quick"];

		// A turn that ends in an error is still a run: record it in runs.jsonl
		// with status "error" and the reason, like a successful turn records "ok".
		const recordFailedRun = (reason: string) => {
			if (!this.enableReporting) return;
			try {
				appendRun({
					...failedTurnRunEntry({
						model: this.config.model,
						startedAt: chatStartTime,
						tokens: usageTotals.totalTokens,
						cost: this.usage.totals().costUsd ?? null,
						tools: this.turnToolLedger.length,
						created: Array.from(this.sessionWriter.getFilesCreated()),
						modified: Array.from(this.sessionWriter.getFilesModified()),
						session: this.sessionId,
						cwd: this.config.workingDirectory || process.cwd(),
						prompt: textForAgent,
						reason,
					}),
					...(quickRecord ? { quick: quickRecord } : {}),
				});
			} catch {
				// The run log is best-effort; it must never mask the turn's reply.
			}
		};

		// ── Quick-answer fast lane (#3411, EIGHT_QUICK_ANSWER=1) ─────────────
		// A short question with no instruction in it is first answered by a
		// bounded read-only run (3 tool calls, 15 s). A complete answer ends the
		// turn through the same bookkeeping below; anything else falls through to
		// the normal loop, which never sees the lane's messages.
		let quickResult: Awaited<ReturnType<typeof runTextToolAgent>> | null = null;
		if (quickLaneEnabled() && !isTableSession) {
			quickRecord = { class: classifyPrompt(textForAgent), ran: false, ok: false, ms: 0, tools: 0 };
		}
		const pick =
			quickRecord?.class === "quick" && !this.proactiveGatherer
				? pickQuickModel({
						envModel: process.env.EIGHT_QUICK_MODEL,
						sessionModel: effectiveModel,
						installed: process.env.EIGHT_QUICK_MODEL
							? []
							: await installedModelsFor(effectiveProvider),
					})
				: null;
		const quickTarget = pick && {
			...this.sessionTarget(),
			provider: effectiveProvider,
			model: pick.model,
		};
		if (
			quickRecord &&
			pick &&
			quickTarget &&
			!this.importedNotes.refusal(quickTarget) &&
			!this.importedNotes.desktopAsks(quickTarget)
		) {
			const quickModel = pick.model;
			this.sendsTo = quickTarget;
			const laneTokens: number[] = [];
			// An owner's fixed level (session or settings) always wins: the lane follows it
			// instead of its own no-thinking switch (#5040).
			const laneFixed = this.lastThinking?.source === "fixed" ? this.lastThinking.level : undefined;
			const quick = await runQuickAnswer({
				// Its own small prompt and the user's message only (round 4): no agent
				// system prompt, no history.
				messages: quickMessages(this.config.workingDirectory || process.cwd(), textForAgent),
				tools,
				signal,
				makeCall: (laneSignal, timeoutMs, laneSpecs) =>
					buildTextToolCall({
						provider: effectiveProvider,
						model: quickModel,
						baseUrl: this.config.baseUrl,
						apiKey: effectiveProvider === this.config.runtime ? this.config.apiKey : undefined,
						temperature: this.runtimeParams.temperature ?? 0.2,
						signal: laneSignal,
						timeoutMs,
						tools: laneSpecs,
						onUsage: (usage) => {
							laneTokens.push(usage.promptTokens);
							onUsage(usage);
						},
						...(laneFixed !== undefined
							? {
									thinking: laneFixed,
									onThinkingApplied: (applied: boolean) => this.noteThinkingApplied(applied),
								}
							: {
									// A thinking model spent the whole 15 s budget reasoning (A/B 215452, 215752).
									noThink: true,
								}),
					}),
			});
			quickRecord = {
				...quickRecord,
				ran: true,
				ok: quick.ok,
				model: quickModel,
				modelSource: pick.source,
				...(laneTokens.length > 0 ? { promptTokens: laneTokens } : {}),
				ms: quick.ms,
				tools: quick.tools,
				...(quick.ok ? {} : { reason: quick.reason.slice(0, 200) }),
				...(!quick.ok && quick.claims ? { claims: quick.claims } : {}),
			};
			if (quick.ok) {
				quickResult = quick.result;
				// Under the decider the lane sends its own no-thinking switch, to Ollama only.
				// A fixed level was sent as set, and noteThinkingApplied has recorded it.
				if (this.lastThinking && laneFixed === undefined) {
					this.lastThinking = {
						...this.lastThinking,
						level: "low",
						source: "auto",
						signals: [],
						capped: false,
						applied: effectiveProvider === "ollama",
					};
					this.emitThinking();
				}
			} else {
				console.log(`[quick-answer] full loop after ${quick.ms} ms: ${quick.reason}`);
			}
		}

		let agentResult: Awaited<ReturnType<typeof runTextToolAgent>>;
		try {
			// A missing/unavailable local model must never surface a raw provider
			// 404 (e.g. `ollama chat completions 404: model 'qwen3.6:27b' not
			// found`). callLocalModelWithReroute probes what is actually installed
			// and retries the turn on a real model; only a genuine no-model-anywhere
			// case returns a clean human message.
			const outcome = quickResult
				? { ok: true as const, value: quickResult, rerouted: false, usedModel: effectiveModel }
				: await callLocalModelWithReroute({
						provider: effectiveProvider,
						model: effectiveModel,
						run: runTurn,
						// A named provider stays put: reroute only within it (#3746).
						pinned: this.config.providerPinned,
						liveModels: async (p) =>
							(await import("../providers")).getProviderManager().discoverModels(p),
						pinnedMessage: (model, error) =>
							pinnedProviderError(effectiveProvider, model, error).message,
						onReroute: (missing, chosen) => {
							console.log(
								`[reroute] local model "${missing}" is not available; rerouting to "${chosen.model}" (${chosen.provider})`,
							);
							this.emitModelRouted(missing, chosen.model, chosen.provider, "missing");
						},
					});
			if (!outcome.ok) {
				this.abortController = null;
				this.messageHistory.push({ role: "assistant", content: outcome.message });
				recordFailedRun(`no local model: ${outcome.message}`);
				return this.failTurn("turn_failed", outcome.message);
			}
			if (outcome.rerouted) {
				// Self-correct the session so subsequent turns skip the dead model
				// instead of paying the failed-request-then-reroute cost every turn.
				this.config.model = outcome.usedModel;
			}
			agentResult = outcome.value;
		} catch (err) {
			// Provider down (ECONNREFUSED -> raw "fetch failed"), a model step
			// that ran past EIGHT_TURN_TIMEOUT_MS, or an abort. Return a friendly
			// turn in the normal chat() shape so the TUI/Pill render it cleanly
			// instead of throwing a raw fetch error up through the surface. A slow
			// model is a timeout, not "not reachable" - they have different fixes.
			this.abortController = null;
			// A user stop (not the circuit breaker, which reports its own reason)
			// reads as what it is, not as a model failure.
			if (this.stopRequested && breakerStop === null) {
				this.messageHistory.push({ role: "assistant", content: "Stopped." });
				recordFailedRun("stopped by user");
				return "Stopped.";
			}
			const endpoint = resolveTextToolEndpoint(providerName, this.config.baseUrl);
			const failure = describeLocalTurnFailure(err, { endpoint, timeoutMs: attemptTimeoutMs });
			this.messageHistory.push({ role: "assistant", content: failure.message });
			recordFailedRun(failure.reason);
			return this.failTurn(
				failure.kind === "unreachable" ? "unreachable" : "turn_failed",
				failure.message,
			);
		}
		this.abortController = null;
		// An ended turn with nothing said is an empty reply (or the harness's note for one, #3524).
		if (
			this.stopRequested &&
			breakerStop === null &&
			(agentResult.content.trim() === "" || isEmptyReplyNote(agentResult.content))
		) {
			this.messageHistory.push({ role: "assistant", content: "Stopped." });
			recordFailedRun("stopped by user");
			return "Stopped.";
		}

		// ── Law 1 (issue #2747): no fabricated completion ────────────────────
		// The final reply is gated on the turn's tool ledger. A completion claim
		// with no successful action-tool call behind it is replaced with an
		// honest report of what actually happened (the real tool error, or the
		// fact that nothing ran at all).
		const gated = enforceAgenticHonesty({
			content: agentResult.content,
			ledger: this.turnToolLedger,
			workingDirectory: this.config.workingDirectory || process.cwd(),
			repo: this.turnRepoDelta(),
		});
		gated.content = this.settleOutputGate(gated.content);
		this.settleDoneGate(gated.content);
		if (gated.violated) {
			console.log(`[honesty] blocked fabricated completion: ${gated.reason}`);
			this.honestyFired = true;
			this.friction.count("honestyNudges");
			this.lastTurnFailure = {
				reason: gated.denied ? "denied" : "turn_failed",
				message: gated.content,
			};
		}

		// Map into the exact shape chat() normally returns: flavored prose, pushed
		// onto the assistant history, with the post-turn bookkeeping the native
		// path performs (session evidence summary, run log, journal). A reply the
		// honesty gate rewrote is NOT flavored - no celebration on a failure.
		// A turn the circuit breaker stopped is not finished: say so, and ask,
		// instead of passing an announced-but-untaken step off as the answer
		// (#3409). The question also keeps the TUI from appending its generic
		// "where should we steer next" line to a cut-off turn.
		const content = breakerStop
			? [
					gated.content.trimEnd(),
					`[harness] Stopped early, the task is not finished: ${breakerStop} Continue from here?`,
				]
					.filter((p) => p.trim() !== "")
					.join("\n\n")
			: gated.content;
		const flavor = personalityVoice.getFlavor("complete");
		// Never flavor a Table reply. The officer speaking is Karen or Rishi, not
		// 8gent, and flavorResponse staples a random COMPLETION_PHRASE ("Consider
		// it done. Magnificently.", "As expected, excellence prevails.") onto
		// every third reply. In a channel that reads as a fabricated completion
		// claim - it appeared verbatim in the live corpus attached to an honest
		// refusal, directly undercutting the sentence before it. Those taglines
		// were previously assumed to be an emergent tic of the small local
		// models; they are packages/personality/voice.ts, appended right here.
		// Same for a reply carrying "[harness] Not verified" lines: the tool log
		// contradicts part of it, so no completion tagline goes on the end.
		// A turn the loop itself says is not done (claims contradicted by the tool
		// log, or stopped early) is a failed turn for `8gent run`'s exit code
		// (#3899). Structured: set from the loop's result, never from reply text.
		if (!this.lastTurnFailure && (breakerStop !== null || agentResult.unverified.length > 0)) {
			this.lastTurnFailure = {
				// Denied only when refusals are why nothing happened, not when the
				// model recovered from one (8PO review, #3901).
				reason: denialIsCause(agentResult.toolLog)
					? "denied"
					: breakerStop !== null
						? "stopped_early"
						: "unverified",
				message: content,
				...(agentResult.unverified.length > 0 ? { unverified: agentResult.unverified } : {}),
			};
		}
		const flavoredContent = fixCompletedLine(
			gated.violated ||
				breakerStop !== null ||
				agentResult.unverified.length > 0 ||
				isVerbatimScope(this.config.agentScope) ||
				wantsBareReply(this.turnTask) ||
				quickResult !== null
				? content
				: flavorResponse(content, flavor),
		).text;
		this.messageHistory.push({ role: "assistant", content: flavoredContent });
		this.sessionWriter.writeAssistantContent(stepNumber, [{ type: "text", text: flavoredContent }]);

		const durationSec = Math.round((Date.now() - chatStartTime) / 1000);
		if (this.enableReporting) {
			appendRun({
				ts: new Date().toISOString(),
				status: "ok",
				model: this.config.model,
				dur: durationSec,
				// Real accumulated usage from the endpoint (0 only when the
				// endpoint reported none) - see #2805.
				tokens: usageTotals.totalTokens,
				cost: this.usage.totals().costUsd ?? null,
				tools: agentResult.toolLog.length,
				created: Array.from(this.sessionWriter.getFilesCreated()),
				modified: Array.from(this.sessionWriter.getFilesModified()),
				session: this.sessionId,
				cwd: this.config.workingDirectory || process.cwd(),
				prompt: textForAgent.slice(0, 120),
				...(agentResult.unverified.length > 0 ? { unverified: agentResult.unverified } : {}),
				...(quickRecord ? { quick: quickRecord } : {}),
			});
		}

		try {
			const _idx = this.turnIndex++;
			await this.turnJournal.write({
				sessionId: this.sessionId,
				turnIndex: _idx,
				startedAt: new Date(chatStartTime).toISOString(),
				finishedAt: new Date().toISOString(),
				input: { role: "user", content: textForAgent },
				systemPromptHash: this.systemPromptHashFull,
				systemPromptLength: this.systemPromptLengthFull,
				toolCalls: agentResult.toolLog.map((e, i) => ({
					id: `tt-${i}`,
					name: e.name,
					args: e.args,
					resultPreview: e.result.slice(0, 200),
					durationMs: 0,
					cached: false,
					redacted: false,
				})),
				modelOutput: {
					content: flavoredContent,
					// Real accumulated usage from the endpoint (zeros only when the
					// endpoint reported none) - see #2805.
					// From the ledger, which counts every call including out-of-band ones. The old
					// fields came from usageTotals, which is only populated on the text-tool path -
					// so a native-path turn recorded a near-zero that looked like a measurement.
					tokens: {
						in: this.usage.totals().promptTokens,
						out: this.usage.totals().completionTokens,
						total: this.usage.totals().totalTokens,
					},
				},
				latencyMs: Date.now() - chatStartTime,
				status: "ok",
				...this.modelIdentity(),
			});
		} catch {
			/* journal is best-effort; never break the turn */
		}

		return flavoredContent;
	}

	/**
	 * Append a context message when memories, self-appended context or voice
	 * mode differ from what the model last saw (#3222). The system prompt and
	 * earlier history are never edited, so they stay a cached prefix. When a
	 * compaction or a history reset dropped an earlier note, everything is sent
	 * again.
	 */
	private appendContextNote(): void {
		if (this.contextNoteMessages.some((m) => !this.messageHistory.includes(m))) {
			this.contextSent = {};
			this.contextNoteMessages = [];
			this.scratchNoteSent = false;
		}
		const { note, sent } = contextNote(
			{
				memory: this.sessionMemoryContext,
				appendedContext: this.runtimeParams.appendedContext,
				voiceChatActive: getRuntimeParams().voiceChatActive,
			},
			this.contextSent,
		);
		this.contextSent = sent;
		// The per-session scratch dir path rides in the context note, never the system
		// prompt, so the cached prefix stays byte-identical across sessions (#4711).
		const scratch = this.scratchNoteSent ? "" : sessionScratchNote(this.sessionScratchDir).trim();
		if (scratch) this.scratchNoteSent = true;
		const text = [note, scratch].filter(Boolean).join("\n\n");
		if (!text) return;
		const message = { role: "user", content: text };
		this.messageHistory.push(message);
		this.contextNoteMessages.push(message);
	}

	/**
	 * Run one command through this agent's own gated run_command (permissions,
	 * sanitizer, policy), outside any model turn. The headless done gate uses it
	 * to run the project's build and tests after the agent answers.
	 */
	runGatedCommand(
		command: string,
		timeoutSec: number,
		env?: Record<string, string | undefined>,
	): Promise<string> {
		return this.executor.runCommand(command, timeoutSec, env);
	}

	/**
	 * Sovereign meter (#4607): fetch-based calls are counted at the wire
	 * (packages/providers/locality-wire.ts). Providers that never touch the
	 * network (the Apple on-device model, host CLIs) are on this machine and have
	 * no wire, so their steps are counted here from the usage they report.
	 */
	private withLocalityLedger(events: AgentEventCallbacks): AgentEventCallbacks {
		const inner = events.onStepFinish;
		return {
			...events,
			onStepFinish: (event) => {
				try {
					const u = event.usage;
					const rt = this.config.runtime as string;
					if (
						u &&
						u.promptTokens + u.completionTokens > 0 &&
						(rt === "apple-foundation" || rt.startsWith("host-cli"))
					) {
						// apple-foundation runs on this machine; a host CLI talks to its own cloud.
						recordCall({
							provider: rt,
							local: rt === "apple-foundation",
							tokensIn: u.promptTokens,
							tokensOut: u.completionTokens,
						});
					}
				} catch {
					// the ledger must never break a turn
				}
				inner?.(event);
			},
		};
	}

	/**
	 * One turn. Children this turn spawns inherit this agent's provider, model
	 * and baseUrl as they are when the child starts (#3710).
	 */
	chat(
		userMessage: string,
		imageBase64?: string,
		imageMimeType?: string,
		imageOriginal?: { width: number; height: number },
	): Promise<string> {
		// A new turn: no attempt is in flight yet (#131).
		this.sendsTo = undefined;
		// Routing policy (#4607): local-only refuses a cloud turn in plain words,
		// before anything is sent. The runtime here is the one picked for this tab.
		const policy = readPolicyState();
		const route = decideRoute({
			policy: policy.policy,
			provider: this.config.runtime as string,
			local: runsOnBox(this.config.runtime as string, this.config.baseUrl, this.config.model),
			pickedForTab: true,
			why: policy.why,
		});
		if (route.action === "refuse") return Promise.resolve(this.failTurn("denied", route.message));
		// Started from a turn that read synced notes: the text it was given may hold them (#148).
		if (currentNotesGate()?.held) this.importedNotes.held = true;
		if (currentNotesGate()?.staysHere) this.importedNotes.stayHere();
		this.importedNotes.shareDesktop(currentNotesGate());
		const held = this.importedNotes.refusal(this.sessionTarget());
		if (held) return Promise.resolve(this.failTurn("denied", held));
		this.lastTurnFailure = null;
		this.honestyFired = false;
		this.friction.prompt(userMessage);
		// The turn runs inside this session's read allowlist (#4715).
		return runInReadScope(this.readScope, () =>
			withFriction(this.friction, () =>
				runAsHeldReader(this.importedNotes, () =>
					runAsParentSession(
						() => ({
							runtime: this.config.runtime,
							model: this.config.model,
							baseUrl: this.config.baseUrl,
							apiKey: this.config.apiKey,
							notes: this.importedNotes,
						}),
						() =>
							// Every agent this turn starts inherits a pinned parent's provider (#3762).
							// An un-pinned agent binds nothing, so its children are as before.
							runWithProviderPin(pinFromConfig(this.config), async () => {
								// A new turn: steers left from an earlier turn are stale and are
								// dropped, never delivered into this one (the caller had its chance
								// to take them with takeQueuedSteers).
								const turn = ++this.turnCounter;
								this.steerQueue = [];
								this.activeTurn = turn;
								try {
									const reply = await this.runTurn(
										userMessage,
										imageBase64,
										imageMimeType,
										imageOriginal,
									);
									this.reviewFinishedTurn(userMessage, reply);
									this.countTurnOutcome();
									return reply;
								} finally {
									this.friction.turnEnd();
									if (this.activeTurn === turn) this.activeTurn = null;
								}
							}),
					),
				),
			),
		);
	}

	/** Failed turns in a row, for the thinking decider. An unreachable provider says nothing about the task. */
	private countTurnOutcome(): void {
		const failure = this.lastTurnFailure;
		if (failure === null) this.failedTurnsInRow = 0;
		else if (failure.reason !== "unreachable") this.failedTurnsInRow++;
	}

	/**
	 * Read access for this session (#4715). Called only by a front door with the person's own
	 * typed text (`8gent run`, the TUI, the REPL), never with text a model wrote. It rebuilds
	 * the prompt-named entries for this turn; the previous turn's are dropped.
	 */
	allowReadsFromPerson(text: string): void {
		if (isVerbatimScope(this.config.agentScope) || isNoToolScope(this.config.agentScope)) return;
		runInReadScope(this.readScope, () =>
			allowReadsFromPrompt(text, this.config.workingDirectory ?? process.cwd()),
		);
	}

	/** `--allow-read <dir>` and `/allow-read <dir>`: kept for this session. Null when refused. */
	allowReadDir(dir: string): string | null {
		return runInReadScope(this.readScope, () =>
			addReadAllowDir(dir, this.config.workingDirectory ?? process.cwd()),
		);
	}

	/**
	 * Done gate (#4505, EIGHT_TEST_CLAIM_GATE=1 or config.testClaimGate): a reply that claims passing tests
	 * with no newer passing test run behind it gets one nudge. See test-claim-gate.ts.
	 */
	private doneGateNudge(reply: string): string | null {
		if (!isDoneGateEnabled(process.env, this.config.testClaimGate)) return null;
		if (this.doneGateNudged || !testClaimViolation(this.turnToolLedger, reply)) return null;
		this.doneGateNudged = true;
		this.friction.count("testClaimNudges");
		return TEST_CLAIM_NUDGE;
	}

	/** Required-output gate (#4734): up to two nudges per turn; each is logged as an output_gate event. */
	private outputGateNudge(reply: string): string | null {
		const nudge = this.outputGate.check(reply);
		if (nudge) console.log(`[output_gate] ${JSON.stringify(this.outputGate.events.at(-1))}`);
		return nudge;
	}

	/** Final text with the still-missing outputs appended once the nudges ran out (#4734). */
	private settleOutputGate(reply: string): string {
		const out = this.outputGate.settle(reply);
		if (out !== reply)
			console.log(`[output_gate] ${JSON.stringify(this.outputGate.events.at(-1))}`);
		return out;
	}

	/** Second violation after the nudge: the harness, not the model, ends the task as failed. */
	private settleDoneGate(reply: string): void {
		if (!this.doneGateNudged || !isDoneGateEnabled(process.env, this.config.testClaimGate)) return;
		if (!testClaimViolation(this.turnToolLedger, reply)) return;
		this.doneGate = DONE_GATE_FIELD;
		console.log(
			`[done-gate] ${DONE_GATE_FIELD}: tests-pass claim without a newer passing test run, task ended`,
		);
		this.lastTurnFailure = {
			reason: "unverified",
			message: `done_gate: ${DONE_GATE_FIELD}`,
			unverified: [TEST_CLAIM_NUDGE],
		};
	}

	/** What the status bar flags after a turn (#4510); null means nothing was flagged, not "verified". */
	getVerification(): "unverified" | "tests_claimed_not_run" | null {
		if (this.doneGate) return "tests_claimed_not_run";
		return this.honestyFired || this.lastTurnFailure?.reason === "unverified" ? "unverified" : null;
	}

	/** `done_gate` for this turn's result: "stale_or_failing_tests" or null. Set by the harness only. */
	getFriction() {
		return this.friction.record();
	}

	getDoneGate(): string | null {
		return this.doneGate;
	}

	/**
	 * The one message a turn may get before it ends, on both the text-tool and the
	 * native path: the verify gate (#3550) first, else a retired fact still in a file
	 * that was warned about (#3811). Never blocks; the callers send it at most once.
	 */
	private turnEndNudge(reply = ""): string | null {
		return (
			this.doneGateNudge(reply) ??
			verifyNudgeFor(this.turnToolLedger) ??
			this.executor.retiredTurnEndNudge() ??
			completionSelfCheckNudge({
				task: this.turnTask,
				gitBaseline: this.turnGitBaseline,
				cwd: this.config.workingDirectory || process.cwd(),
				ledger: this.turnToolLedger,
			})
		);
	}

	/**
	 * Turn-end side reviewer (#3419): EIGHT_TURN_REVIEW=1 only. Reads the finished turn and
	 * prints at most three scrubbed lines about what the reply left unsaid. Display only: the
	 * reply is returned unchanged and a reviewer failure never reaches the turn.
	 */
	private reviewFinishedTurn(userMessage: string, reply: string): void {
		if (!turnReviewEnabled()) return;
		for (const line of reviewTurn({
			prompt: userMessage,
			toolCalls: this.turnToolLedger,
			reply,
			workingDirectory: this.config.workingDirectory || process.cwd(),
		})) {
			console.log(`[turn-review] ${line}`);
		}
	}

	/**
	 * Silent tool calls before the turn stops to report (#4791). A person is
	 * waiting on a top-level interactive turn; a headless run, a child 8gent and a
	 * Table officer are driven by a task or a channel and run to the end.
	 */
	/** @internal exposed for tests */
	silentCallsLimit(): number {
		if (this.config.headless || this.agentDepth > 0 || this.config.agentScope === "__table__")
			return 0;
		const n = resolveSilentCalls();
		// Yolo or Infinite already said keep going: a longer leash, and no question.
		return n > 0 && this.silentCarryOn() ? Math.max(n, CARRY_ON_SILENT_CALLS) : n;
	}

	/**
	 * Per-turn limits for a person's top-level turn (#4982): tool-call cap, refused
	 * calls, context growth. They hold in every permission mode, Infinite included.
	 * Headless runs, child 8gents and Table are driven by a task or a channel and
	 * run to the end, as with silentCallsLimit.
	 */
	/** @internal exposed for tests */
	turnLimits(): TurnLimits | undefined {
		if (this.config.headless || this.agentDepth > 0 || this.config.agentScope === "__table__")
			return undefined;
		// The token budget defaults on for a window the endpoint reported, or for a hosted
		// provider whose published window the table holds (#4986). A local table value is a
		// guess that would end a 128k model's turn at 16k, so a local model stays off until
		// its lookup has answered.
		const limits = resolveTurnLimits(
			this.contextWindowFromEndpoint ? this.compactionContextWindow : this.publishedWindow,
			process.env,
			(text) => scrub(text).scrubbed,
		);
		// A local endpoint's window is read only once the turn has grown past what the
		// smallest budget could allow, never ahead of the chat sequence, so a long turn
		// gets its default budget without an extra request on a short one (#4986).
		// EIGHT_TURN_TOKENS pins the budget and needs no lookup.
		if (limits.tokens === 0 && this.serverContextWindow && !process.env.EIGHT_TURN_TOKENS?.trim()) {
			limits.settle = async (grown) => {
				if (grown < CONTEXT_WINDOW_FLOOR / 2) return;
				await this.readServerContextWindow(true);
				if (this.contextWindowFromEndpoint) {
					limits.tokens = resolveTurnTokens(this.compactionContextWindow, process.env);
				}
			};
		}
		return limits;
	}

	private silentCarryOn(): boolean {
		return (
			this.infiniteModeActive ||
			isInfiniteMode() ||
			// The TUI's /mode yolo and Shift+Tab set the tab's permission holder.
			(this.config.permission !== undefined &&
				effectivePermissionMode(this.config.permission) === "infinite")
		);
	}

	/** The progress callback when this turn carries on, else undefined (stop and ask). */
	private silentProgressSink(): ((line: string) => void) | undefined {
		if (!this.silentCarryOn()) return undefined;
		return (text) =>
			this.config.events?.onStepFinish?.({
				text,
				stepNumber: 0,
				toolCalls: [],
				usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
				finishReason: "other",
			});
	}

	/**
	 * The welcome block for the first greeting of a top-level session (#4767), or null:
	 * not a greeting, already welcomed, headless, a child session, or any fact failed to gather.
	 * Null keeps the plain small-talk note; a welcome failure never fails the turn.
	 */
	private async greetingWelcome(text: string): Promise<string | null> {
		// Headless `8gent -p hello` is a liveness probe: it must reach the model (#4767).
		if (this.welcomed || this.config.headless || this.agentDepth > 0 || !isGreeting(text))
			return null;
		try {
			const facts = await gatherWelcomeFacts({
				model: String(this.config.model),
				provider: String(this.config.runtime),
				cwd: this.config.workingDirectory || process.cwd(),
			});
			this.welcomed = true;
			return buildWelcome(facts);
		} catch {
			return null;
		}
	}

	private plugSessionStarted = false;

	/** One turn, with the plug events around it (#5055). A failing plug is skipped, never fatal. */
	private async runTurn(
		userMessage: string,
		imageBase64?: string,
		imageMimeType?: string,
		imageOriginal?: { width: number; height: number },
	): Promise<string> {
		// The turn offers the extension tools that finished loading (G1, D12).
		await this.extensionsReady;
		const cwd = this.config.workingDirectory || process.cwd();
		const host = this.extensionHost;
		if (!this.plugSessionStarted) {
			this.plugSessionStarted = true;
			await host.fire("session_start", { cwd }, cwd);
		}
		const text = await host.runInput(userMessage, cwd);
		await host.fire("turn_start", { text }, cwd);
		let reply: string | undefined;
		try {
			reply = await this.runTurnCore(text, imageBase64, imageMimeType, imageOriginal);
			return reply;
		} finally {
			await host.fire("turn_end", { text, ...(reply !== undefined ? { reply } : {}) }, cwd);
		}
	}

	private turnRepoDelta() {
		return {
			before: this.turnRepoStart,
			after: readRepoSnapshot(this.config.workingDirectory || process.cwd()),
		};
	}

	private async runTurnCore(
		userMessage: string,
		imageBase64?: string,
		imageMimeType?: string,
		imageOriginal?: { width: number; height: number },
	): Promise<string> {
		// Reset circuit breaker, privacy tracker, and honesty ledger for each new turn
		this.loopDetector.reset();
		// A stop latched while idle belongs to no turn; it must not cancel this
		// one (#3521). Known gap, not fixed here: an ESC between the TUI's submit
		// and this line is also cleared, because nothing marks a turn as pending
		// before chat() is entered.
		this.stopRequested = false;
		this.recentFilePaths = [];
		this.turnToolLedger = [];
		this.turnRepoStart = readRepoSnapshot(this.config.workingDirectory || process.cwd());
		this.doneGateNudged = false;
		this.outputGate = new OutputGate(
			userMessage,
			this.config.workingDirectory || process.cwd(),
			isOutputGateEnabled(process.env, this.config.outputGate),
		);
		this.doneGate = null;
		this.turnTask = userMessage;
		// A plan file the task names is update_plan's plan of record (#4161).
		notePlanTask(this.config.workingDirectory || process.cwd(), userMessage);
		this.turnGitBaseline = asksForCommit(userMessage)
			? gitSnapshot(this.config.workingDirectory || process.cwd())
			: null;
		// write_file may open each deliverable once per turn (#3107).
		this.executor.beginTurn(userMessage);
		// The person's own next message: what they said No to may be asked again.
		if (this.agentDepth === 0) runWithPermissionHolder(this.config.permission, newSendTurn);
		const stays = await this.mayGoTo(this.sessionTarget());
		if (stays) return this.failTurn("denied", stays);

		const textForAgent =
			userMessage.trim() ||
			(imageBase64
				? "The user attached an image with no text. Describe what you see and help with anything relevant in the image."
				: userMessage);

		const firstTurn = this.turnsSeen++ === 0;
		// A greeting alone is answered with no tools offered (#4756): the cause of the
		// folder tour was the act-first rules meeting a message that asked for nothing.
		const smallTalkTurn =
			isSmallTalk(textForAgent) && !imageBase64 && this.config.agentScope !== "__table__";
		if (smallTalkTurn) {
			// The first hello of a session is answered by code, at zero tokens (#4767).
			const welcome = await this.greetingWelcome(textForAgent);
			if (welcome) {
				this.messageHistory.push({ role: "user", content: textForAgent });
				this.messageHistory.push({ role: "assistant", content: welcome });
				this.sessionWriter.writeUserMessage(textForAgent);
				return welcome;
			}
			this.messageHistory.push({ role: "user", content: harnessNote(SMALL_TALK_NOTE) });
		}

		// A question about 8gent itself is answered from its own registry, and chat on
		// the first turn in a plain home folder gets no repo tour (#4791). Both offer no
		// tools, like small talk. Not for headless runs, child 8gents, Table, or images.
		let lightNote: string | null = null;
		if (
			!smallTalkTurn &&
			!imageBase64 &&
			!this.config.headless &&
			this.agentDepth === 0 &&
			this.config.agentScope !== "__table__"
		) {
			const cwd = this.config.workingDirectory || process.cwd();
			if (!isHarnessSource(cwd)) {
				const facts = await loadSlashFacts();
				if (isSelfQuestion(textForAgent, facts?.names)) {
					lightNote = selfQuestionNote(textForAgent, facts);
				}
			}
			if (lightNote === null && firstTurn && isPlainHome(cwd) && isHomeChat(textForAgent)) {
				lightNote = HOME_CHAT_NOTE;
			}
			if (lightNote !== null) {
				this.messageHistory.push({ role: "user", content: harnessNote(lightNote) });
			}
		}
		const noToolsTurn = smallTalkTurn || lightNote !== null;
		// A message that asks for no work gets its reply before any tool (#4982). A spoken
		// utterance is marked by the voice path: voiceChatActive, set by the TUI's voice chat.
		const chatOnlyTurn =
			!noToolsTurn &&
			!imageBase64 &&
			!this.config.headless &&
			this.agentDepth === 0 &&
			this.config.agentScope !== "__table__" &&
			isChatOnly(textForAgent, { spoken: getRuntimeParams().voiceChatActive === true });

		// If image attached, fire off parallel vision interpretation (like /btw)
		// The main agent stays on its text model — never switches.
		// Vision result gets injected as a harness note when ready (#3260).
		let visionId: string | null = null;
		let visionFailed = false;

		// A model that can see gets the image itself (#3641): on the text-tool
		// path it goes out on this turn's user message in the provider's native
		// image field, and no side model describes it. Anything else keeps the
		// VisionInterpreter below.
		if (imageBase64 && (await this.promptImageSeen())) {
			this.turnImage = `data:${imageMimeType || "image/png"};base64,${imageBase64}`;
			this.config.events?.onStepFinish?.({
				text: `Image attached for ${this.config.model} to look at.`,
				stepNumber: 0,
				toolCalls: [],
				usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
				finishReason: "other",
			});
			// #3823: a model that sees the attachment never called read_image in 2 of 5
			// design-mockup-practice runs (incl. the latest), so the measured layout
			// (#3772) never reached it and position stayed 0.70 to 0.73 of 0.77. Hand it
			// over on the attach path too. Bounded, model-free, empty on any failure.
			try {
				const measured = await layoutMeasureLine(Buffer.from(imageBase64, "base64"), imageOriginal);
				if (measured) {
					this.messageHistory.push({ role: "user", content: harnessNote(measured) });
					// read_image on the same file this turn must not repeat the block.
					this.executor.markLayoutSent(measured);
				} else if (imageOriginal) {
					// #4293: a photo or an image with no ink bands has no layout block, but
					// a downscaled copy still needs its original size and factor stated.
					const sharp = (await import("sharp")).default;
					const meta = await sharp(Buffer.from(imageBase64, "base64")).metadata();
					const note = downscaleNote(imageOriginal, {
						width: meta.width ?? imageOriginal.width,
						height: meta.height ?? imageOriginal.height,
					});
					if (note) this.messageHistory.push({ role: "user", content: harnessNote(note) });
				}
			} catch {
				// layout hints are best-effort; the image itself is already attached
			}
		} else if (imageBase64) {
			// The vision path sends its key to openrouter.ai, so only an openrouter
			// session's own key may go there. Any other session's key (MiniMax, ...)
			// stays home; the interpreter then uses OPENROUTER_API_KEY or none (#5100).
			const interpreter = new VisionInterpreter({
				apiKey: this.config.runtime === "openrouter" ? this.config.apiKey : undefined,
				mayLeave: (model) =>
					runWithPermissionHolder(this.config.permission, () =>
						rentedGate(
							"The picture you attached",
							`openrouter.ai (${model.model}), because ${this.config.model} cannot see pictures`,
							{
								cwd: this.config.workingDirectory || process.cwd(),
								toolName: "the attached picture",
							},
						),
					),
				onError: (_id, message) => {
					visionFailed = true;
					this.config.events?.onStepFinish?.({
						text: `Image could not be interpreted, continuing without it. (${oneLineError(message)})`,
						stepNumber: 0,
						toolCalls: [],
						usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
						finishReason: "other",
					});
					// Without this the agent waits on a description that never comes and
					// spends the turn probing the image with scripts (#3715).
					this.messageHistory.push({
						role: "user",
						content: harnessNote(
							`[Vision Unavailable] The attached image could not be interpreted (${oneLineError(message)}). Do not wait for it or try to decode the image with scripts. Work from the text of the request, state plainly what you could not see, and write the deliverable anyway.`,
						),
					});
				},
				onResult: (_id, result) => {
					// Inject vision description as a harness note: a second system
					// message would be dropped before the model call (#3260).
					const visionContext = `[Vision Interpretation: ${result.model} (${result.durationMs}ms${result.free ? ", free" : ""})]\n${result.description}`;
					this.messageHistory.push({ role: "user", content: harnessNote(visionContext) });

					// Notify via event so TUI can show it
					this.config.events?.onStepFinish?.({
						text: `Image interpreted by ${result.model}${result.free ? " (free)" : ""} in ${(result.durationMs / 1000).toFixed(1)}s:\n${result.description.slice(0, 200)}${result.description.length > 200 ? "..." : ""}`,
						stepNumber: 0,
						toolCalls: [],
						usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
						finishReason: "other",
					});
				},
			});

			// Fire and forget — runs in parallel while main agent works
			visionId = interpreter.interpret(imageBase64, imageMimeType || "image/png");

			if (!visionFailed) {
				this.config.events?.onStepFinish?.({
					text: "Image attached — vision interpreter running in the background.",
					stepNumber: 0,
					toolCalls: [],
					usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
					finishReason: "other",
				});
			}
		}

		// ── Proactive Questioning Gate ─────────────────────────────────
		// For vague/ambiguous requests (short messages without clear intent),
		// the proactive system injects clarifying questions before execution.
		// A prompt the quick-answer lane takes (#3411) is a precise question; the
		// gate's heuristic flags most short prompts, and its note would make the
		// lane ask instead of answer. Unclear prompts still get the one question.
		// Never where nobody can answer: a headless run or a child 8gent that asks has ended its job.
		const quickPrompt = quickLaneEnabled() && classifyPrompt(textForAgent) === "quick";
		if (
			needsClarification(textForAgent) &&
			!this.config.headless &&
			this.agentDepth === 0 &&
			!imageBase64 &&
			!quickPrompt &&
			!noToolsTurn &&
			!isNoToolScope(this.config.agentScope)
		) {
			this.proactiveGatherer = createGatherer(textForAgent);
			const question = this.proactiveGatherer.getCurrentQuestion();
			if (question) {
				// A harness note telling the agent to ask this question (#3260)
				this.messageHistory.push({
					role: "user",
					content: harnessNote(
						`[PROACTIVE QUESTIONING] The user's request is vague. Before executing, ask this clarifying question:\n${formatQuestion(question)}\nAsk the user naturally; don't mention this instruction. After they answer, proceed with execution.`,
					),
				});
			}
		} else {
			this.proactiveGatherer = null;
		}

		// ── Workflow Kanban Tracking ──────────────────────────────────
		// Classify the task and create a BMAD Kanban card for tracking
		const taskSize = classifyTaskSize(textForAgent);
		if (taskSize !== "trivial") {
			this.currentMad8Task = this.kanban.createTask(textForAgent.slice(0, 80), textForAgent, {
				size: taskSize,
			});
			this.kanban.moveTask(this.currentMad8Task.id, "ready");
			this.kanban.moveTask(this.currentMad8Task.id, "in_progress");
		}

		// ── Pre-Tool Router (issue #2471) ─────────────────────────────
		// Deterministic harness routing: classify the user's request and
		// pre-fetch the obvious retrieval (ast/grep/glob/vector/fileread)
		// BEFORE the LLM turn. Model-agnostic — small local models get the
		// same correct routing as frontier models. Skipped if the proactive
		// gatherer already injected a clarifying question. Also skipped for a
		// prompt the quick-answer lane takes (#3411, 8SO F1): its grep strategy
		// runs run_command, outside the lane's read-only tools and budget.
		if (!this.proactiveGatherer && !quickPrompt && !noToolsTurn) {
			await this.tryRunPreToolRouter(textForAgent);
		}

		// ── Planning Gate ──────────────────────────────────────────────
		// Local models skip the BMAD planning in the system prompt and jump
		// straight to tool calls. For multi-step tasks we inject an explicit
		// instruction that forces the model to emit a numbered plan first.
		// A Table officer is answering a colleague in a chat channel, not executing
		// a multi-step build, and its turn prompt is ALWAYS over 100 chars - so
		// this gate fired on every single officer reply and injected the literal
		// text "PLAN: 1. ... 2. ... 3. ..." as the last user message. That is the
		// exact source of the rigid "PLAN: 1. Identify the officer mentioned. 2.
		// ..." scaffolding in the live corpus: not a model tic, an instruction we
		// sent. Nobody at the Table asked for a plan.
		const needsPlanningGate =
			!isVerbatimScope(this.config.agentScope) && promptNeedsPlanningGate(textForAgent);

		// Changed session context goes in before the user's words (#3222).
		this.appendContextNote();

		// #4708: the owned profile folder, behind EIGHT_ME=1. A context note after the
		// cached prefix, sent only when the block changed. Off: nothing runs.
		if (!isVerbatimScope(this.config.agentScope)) {
			const meBlock = meBlockForTurn(textForAgent);
			if (meBlock && meBlock !== this.lastMeBlock) {
				this.lastMeBlock = meBlock;
				this.messageHistory.push({ role: "user", content: harnessNote(meBlock) });
			}
		}

		if (needsPlanningGate) {
			this.messageHistory.push({
				role: "user",
				content: textForAgent,
			});
			// Inject a hard planning constraint the model can't ignore because
			// it's the last user-turn content before generation starts.
			this.messageHistory.push({
				role: "user",
				content: planningGateInstruction(this.agentDepth),
			});
		} else {
			// Simple / short messages go through without a planning gate
			this.messageHistory.push({ role: "user", content: textForAgent });
		}

		// Log user message to session
		this.sessionWriter.writeUserMessage(textForAgent);

		// Reset cost tracking for this run
		this.totalCost = null;

		const chatStartTime = Date.now();
		this.turnStop = null;
		let totalTokensUsed = 0;
		// Prompt size of the latest step (cache affinity, #4500).
		let lastPromptTokens = 0;
		let stepCount = 0;

		// Session wall-clock guard: abort if any single turn runs > 30 minutes.
		// Prevents git/shell hangs from silently blocking the agent loop forever.
		const SESSION_MAX_MS = (this.config as any).maxSessionMs ?? 30 * 60 * 1000;
		let sessionWatchdog: ReturnType<typeof setTimeout> | null = setTimeout(() => {
			this.abort(watchdogStop(SESSION_MAX_MS));
		}, SESSION_MAX_MS);

		// Build provider config — main agent always uses its own model.
		// Thread this session's pinned baseUrl into the AI SDK native path so a
		// per-session endpoint (e.g. an apfel Table officer on :11435/v1) is
		// honoured instead of falling back to the provider DEFAULT_URLS (which
		// only the APFEL_BASE_URL env lever could previously override).
		// toOpenAiV1Base reconciles the base to the "/v1" root createModel wants,
		// so apfel (base already ends /v1) is unchanged and a host-only lmstudio/
		// ollama base gains its "/v1" instead of a truncated URL. Undefined
		// baseUrl (all non-table sessions) leaves resolution exactly as before.
		const providerConfig: ProviderConfig = {
			name: this.config.runtime as ProviderName,
			model: this.config.model,
			apiKey: this.config.apiKey,
			// The base URL for the SHAPE this provider speaks, not the OpenAI one by default. An
			// /anthropic base was being handed to createModel as an OpenAI base, and the OpenAI path
			// appended /chat/completions to it - 404 with a correct key, model and endpoint
			// (MINIMAX-404.md). wireShapeFor is the one place that decides.
			baseURL: this.config.baseUrl
				? openAiBaseForShape(this.config.baseUrl, this.config.runtime as string)
				: undefined,
		};
		this.turnProvider = providerConfig;

		// Build system instructions
		const systemPrompt = this.messageHistory.find((m) => m.role === "system")?.content;

		// Create the AI SDK agent with v2 session callbacks
		const providerName = providerConfig.name as string;
		const { isLocalProvider, effectiveTools, textToolAllowlist } = await this.turnToolSet(
			providerName,
			noToolsTurn,
		);

		const harness = this.harnessProfileFor(providerConfig.model, isLocalProvider);
		// ── Populate runtime params for self-awareness tools ──────────
		Object.assign(this.runtimeParams, {
			// The voice flag is process-wide by design (one terminal, one mic): the
			// TUI sets it on the fallback params, and each agent copies it per turn.
			voiceChatActive: getRuntimeParams().voiceChatActive,
			model: providerConfig.model,
			provider: providerConfig.name,
			toolCount: Object.keys(effectiveTools).length,
			loadedCategories: this.toolRegistry.getLoadedCategories(),
			systemPromptLength: systemPrompt?.length || 0,
			messageHistoryLength: this.messageHistory.length,
			stepCount: stepCount,
			// Per-model knobs (#4439): today's values unless harness-profiles.json has an entry.
			maxSteps: this.config.maxTurns || harness.maxSteps,
			maxOutputTokens: harness.maxOutputTokens,
		});

		// Apply any previously tuned params (this agent's own, #3140)
		const tunedParams = this.runtimeParams;

		// The system prompt goes out byte-identical every turn (#3222). Appended
		// context and voice mode reach the model as a context message in the
		// history (appendContextNote), so they no longer rewrite it here.
		const effectiveInstructions = systemPrompt || "";

		// ── Text-Tool Routing (local-model agentic tool calling) ──────────
		// A tool-incapable local model (whose served chat template 400s on a
		// native `tools` payload, e.g. some LM Studio GGUF templates) cannot use
		// the AI SDK ToolLoopAgent path below. For those providers we keep tool
		// orchestration in the harness: omit native tools, inject the tool
		// instructions into the system prompt, and parse fenced `tool_call` blocks
		// from the model's plain-text reply. Routing it HERE (the shared chat()
		// method) means the TUI and the Pill/daemon get it automatically, not just
		// the CLI. The native path below is left 100% unchanged for capable
		// providers - this branch only fires behind the needsTextTools gate.
		//
		// The gate mirrors bin/8gent.ts chatCommand: lmstudio/ollama are the
		// tool-incapable local providers (the provider registry's coarse
		// supportsTools flag is true for them, but their GGUF templates reject a
		// tools payload), overridable via EIGHT_TEXT_TOOLS=1|0.
		// #5040: decide how hard to think, from the ask alone (no model call).
		const turnThinking = this.beginTurnThinking(textForAgent);
		const runTextTurn = async (): Promise<string> => {
			const textResult = await this.runTextToolChat({
				providerName,
				providerModel: providerConfig.model,
				// A withheld browser says so up front (#3785); a __table__ session has no browser by design.
				instructions: isVerbatimScope(this.config.agentScope)
					? effectiveInstructions
					: [effectiveInstructions, browserWithheldNote()].filter(Boolean).join("\n\n"),
				localCoreTools: textToolAllowlist,
				chatStartTime,
				textForAgent,
				smallTalk: noToolsTurn,
				chatOnly: chatOnlyTurn,
				thinking: turnThinking.level,
			});
			await this.readServerContextWindow();
			await this.compactIfNeeded(providerConfig);
			if (sessionWatchdog) {
				clearTimeout(sessionWatchdog);
				sessionWatchdog = null;
			}
			return textResult;
		};
		if (
			this.nativeWroteTextCall ||
			shouldUseTextTools(providerName, (this.config.allowedPaths?.length ?? 0) > 0)
		) {
			return runTextTurn();
		}

		// The native tool loop has no thinking control wired yet: say so, send nothing (#5040).
		this.noteThinkingApplied(false);

		// What an allowed native tool call starts with (see gateToolCall below).
		const nativeToolSteps = new Map<string, number | undefined>();
		const startAllowedTool = async (event: {
			toolCallId: string;
			toolName: string;
			args: Record<string, unknown>;
			stepNumber?: number;
		}) => {
			// Everything that records the call sees typed desktop text as its length (#4057).
			const loggedArgs = loggableToolArgs(event.toolName, event.args);
			await this.hookManager.executeHooks("beforeTool", {
				sessionId: this.sessionId,
				tool: event.toolName,
				toolInput: loggedArgs,
				workingDirectory: this.config.workingDirectory || process.cwd(),
			});

			this.applyPrivacyGate(event.toolName, event.args, providerConfig);

			console.log(`  -> ${event.toolName}(${JSON.stringify(loggedArgs).slice(0, 50)}...)`);

			this.events.onToolStart?.({
				toolName: event.toolName,
				toolCallId: event.toolCallId,
				args: loggedArgs,
				stepNumber: event.stepNumber,
			});

			this.sessionWriter.writeToolCall(
				{
					toolCallId: event.toolCallId,
					name: event.toolName,
					arguments: loggedArgs,
					success: true,
					durationMs: 0,
					startedAt: new Date().toISOString(),
				},
				undefined,
				event.stepNumber,
			);
		};

		// The plain line that ended this turn, when a per-turn limit tripped (#4982).
		const guardStop: { line: string | null } = { line: null };
		let agentConfig: EightAgentConfig = {
			provider: providerConfig,
			instructions: effectiveInstructions,
			maxSteps: tunedParams.maxSteps,
			maxOutputTokens: tunedParams.maxOutputTokens,
			nudgeFraction: harness.nudgeFraction,
			silentCalls: this.silentCallsLimit(),
			silentProgress: this.silentProgressSink(),
			// Per-turn limits and the chat-only first round (#4982).
			turnLimits: this.turnLimits(),
			turnStop: guardStop,
			chatOnlyFirstRound: chatOnlyTurn,
			temperature: tunedParams.temperature,
			topP: tunedParams.topP,
			topK: tunedParams.topK,
			frequencyPenalty: tunedParams.frequencyPenalty,
			presencePenalty: tunedParams.presencePenalty,
			workingDirectory: this.config.workingDirectory || process.cwd(),
			// Carried into every native tool call; per agent, never process-wide (#3127).
			agentId: this.config.agentScope ?? "primary",
			runtime: this.runtimeParams,
			// Its permission mode, per call, like the context above (#3170).
			permission: this.config.permission,
			// The files it created, one record for both tool paths (#3177).
			createdFiles: this.executor.createdFiles,
			importedNotes: this.importedNotes,
			allowedPaths: this.config.allowedPaths,
			tools: effectiveTools,
			// Steering (D1): delivered after the running tool calls.
			steer: () => this.drainSteers(),

			// Refusals live in the gate, inside each tool's execute: the SDK
			// swallows a throw from onToolCallStart, so one there never stopped
			// a call.
			// The gate runs first; everything a call starts (beforeTool hooks, the
			// privacy tracker, onToolStart, the session start row) happens only
			// once it is allowed. onToolCallStart, which the SDK fires before
			// execute, only remembers the step number for it.
			gateToolCall: async (event) => {
				const plugged: { args?: Record<string, unknown> } = {};
				const refusal = await this.refuseToolCall(event.toolName, event.args, plugged);
				const stepNumber = nativeToolSteps.get(event.toolCallId);
				nativeToolSteps.delete(event.toolCallId);
				if (refusal) return refusal;
				await startAllowedTool({ ...event, args: plugged.args ?? event.args, stepNumber });
				return plugged.args ? { args: plugged.args } : null;
			},
			// Plug tool_result hooks (#5055) for native built-in tools; an extension
			// tool was already rewritten in the executor. A plug's text is scrubbed again.
			rewriteToolResult: async (event, result) => {
				if (this.extensionHost.getTool(event.toolName)) return result;
				const out = await this.extensionHost.runToolResult(
					event.toolName,
					event.args,
					result,
					this.plugCwd(),
				);
				return out === result ? result : scrub(out).scrubbed;
			},

			onToolCallStart: (event) => {
				nativeToolSteps.set(event.toolCallId, event.stepNumber);
				// #3855: a tool is now running (or waiting on its gate); its own timeout owns that
				// time, so the native attempt's idle gap is suspended until onToolCallFinish.
				this.progressWatch?.hold();
			},

			onToolCallFinish: async (event) => {
				// #3855: the tool returned; progress, re-arm the idle gap.
				this.progressWatch?.release();
				const resultStr =
					typeof event.result === "string" ? event.result : JSON.stringify(event.result);
				// The in-memory ledger and loop checks keep the real args; everything
				// that records or hands the call on sees typed desktop text as its length (#4057).
				const loggedArgs = loggableToolArgs(event.toolName, event.args as Record<string, unknown>);

				// Honesty ledger (issue #2747): record the REAL outcome. The executor
				// returns error STRINGS for most failures, so a "successful" event
				// whose result is an error marker still counts as a failure.
				const nativeOk = event.success && !isErrorToolResult(resultStr);
				this.friction.tool(nativeOk);
				this.turnToolLedger.push({
					name: event.toolName,
					args: event.args as Record<string, unknown>,
					success: nativeOk,
					result: resultStr.slice(0, 500),
				});

				// Loop detection: track repeated tool calls with similar args
				const fingerprint = `${event.toolName}:${JSON.stringify(event.args).slice(0, 200)}`;
				const count = (this.toolCallTracker.get(fingerprint) || 0) + 1;
				this.toolCallTracker.set(fingerprint, count);

				if (count >= 3 && !nativeOk && !this.loopWarningInjected) {
					this.loopWarningInjected = true;
					console.log(
						`\n⚠️  [LOOP DETECTED] Tool "${event.toolName}" has been called ${count} times with similar args and keeps failing.`,
					);
					console.log("   Injecting guidance to try a different approach.\n");
					this.emitGuard({ kind: "loop_warning", tool: event.toolName, count });
					// Inject a system-level nudge into the conversation
					this.messageHistory.push({
						role: "user",
						content: `[SYSTEM WARNING: LOOP DETECTED] You have tried the same approach (${event.toolName} with similar arguments) ${count} times and it keeps failing. STOP retrying this approach. Instead:\n1. Use web_search to look up the correct API/pattern\n2. Try a COMPLETELY different strategy\n3. If you don't know how a library works, search for its documentation first\nDo NOT repeat the same fix again.`,
					});
				}

				// Reset loop warning flag on successful calls so it can fire again for new loops
				if (nativeOk) {
					this.loopWarningInjected = false;
				}

				// Circuit breaker: record call and check for loop patterns
				this.loopDetector.record(event.toolName, event.args as Record<string, unknown>, {
					refused: refusedBeforeRun(event.toolName, event.args as Record<string, unknown>),
					succeeded: nativeOk && isQuietSuccess(event.toolName, resultStr),
				});
				const loopResult = this.loopDetector.check();
				if (loopResult?.recoverable) {
					console.log(`\n[LOOP NUDGE] ${loopResult.message}`);
					this.emitGuard({
						kind: "loop_nudge",
						tool: event.toolName,
						reason: loopResult.userMessage,
					});
					this.messageHistory.push({ role: "user", content: `[harness] ${loopResult.message}` });
				} else if (loopResult) {
					console.log(`\n[CIRCUIT BREAKER] ${loopResult.message}`);
					this.emitGuard({
						kind: "circuit_breaker",
						tool: event.toolName,
						reason: loopResult.userMessage,
					});
					this.abort({ kind: "circuit_breaker", reason: loopResult.message });
				}
				// A second post_message draft that broke a task rule stops the turn (#4191).
				const presendStop = this.executor.takePresendStop();
				if (presendStop) this.abort(presendStop);
				const boundaryStop = takeBoundaryStop(this.readScope);
				if (boundaryStop) this.abort({ kind: "circuit_breaker", reason: boundaryStop });

				if (nativeOk) {
					this.sessionWriter.writeToolResult(
						event.toolCallId,
						true,
						resultStr.slice(0, 2000),
						event.durationMs,
						event.toolName,
						event.stepNumber,
					);
				} else {
					// v2: emit distinct tool_error entry
					// A result the tool itself marked as an error has no thrown error: record its text.
					const errorStr = event.success
						? resultStr.slice(0, 2000)
						: typeof event.error === "string"
							? event.error
							: event.error instanceof Error
								? event.error.message
								: JSON.stringify(event.error);
					this.sessionWriter.writeToolError(
						event.toolCallId,
						event.toolName,
						errorStr,
						event.stepNumber,
					);
				}

				this.events.onToolEnd?.({
					toolName: event.toolName,
					toolCallId: event.toolCallId,
					args: loggedArgs,
					success: nativeOk,
					durationMs: event.durationMs,
					stepNumber: event.stepNumber,
					resultPreview: resultStr.slice(0, 200),
					resultFull: keepToolOutput(resultStr),
				});

				// Record tool call for Convex session sync
				this.sessionSync.recordToolCall();

				// Kernel trace capture (#2752 step 1): buffer this tool step for the
				// current turn's trajectory. No-op unless training_proxy.traceCapture
				// is opted in; scrubbing happens at finalize, before anything is written.
				this.kernel.recordToolStep({
					tool: event.toolName,
					argsSummary: JSON.stringify(loggedArgs ?? {}).slice(0, 300),
					ok: nativeOk,
					durationMs: event.durationMs,
				});

				// Track file operations
				if (nativeOk) {
					if (event.toolName === "write_file" && event.args.path) {
						this.sessionWriter.trackFileCreated(event.args.path as string);
					} else if (event.toolName === "edit_file" && event.args.path) {
						this.sessionWriter.trackFileModified(event.args.path as string);
					} else if (event.toolName === "delete_file" && event.args.path) {
						this.sessionWriter.trackFileDeleted(event.args.path as string);
					}
				}

				// What the model ran itself, so the done gate can tell it ran the check (#4712).
				if (event.toolName === "run_command" && typeof event.args.command === "string")
					recordRanCommand(this.ranCommands, event.args.command);

				// Track git operations
				if (event.toolName === "git_commit" && resultStr.includes("[")) {
					const commitHash = extractCommitHash(resultStr);
					if (commitHash) {
						this.sessionWriter.trackGitCommit(commitHash);
					}
				}

				// Update proactive planner context
				this.planner.updatePredictionContext({
					recentCommands: [`${event.toolName}(${JSON.stringify(loggedArgs).slice(0, 100)})`],
					...(event.toolName === "write_file" || event.toolName === "edit_file"
						? { modifiedFiles: [String(event.args.path)] }
						: {}),
					...(!nativeOk && typeof event.error === "string" ? { lastError: event.error } : {}),
				});

				// Fire-and-forget evidence collection for significant operations
				if (
					nativeOk &&
					["write_file", "edit_file", "run_command", "git_commit"].includes(event.toolName)
				) {
					this.collectToolEvidence(event)
						.then((ev) => {
							if (ev.length > 0) {
								this.sessionEvidence.push(...ev);
								// Emit each evidence item to TUI in real-time
								for (const e of ev) {
									this.events.onEvidence?.({
										type: e.type,
										description: e.description,
										verified: e.verified,
										path: e.path,
										command: e.command,
									});
								}
							}
						})
						.catch(() => {}); // evidence is supplementary, never block
				}

				// Auto-memory: extract project facts from tool results
				if (
					nativeOk &&
					!this.importedNotes.confined && // a saved fact reaches every later chat (#201)
					["read_file", "run_command"].includes(event.toolName)
				) {
					try {
						const autoFacts = extractAutoMemories(event.toolName, event.args, resultStr);
						if (autoFacts.length > 0) {
							const memory = getMemoryManager(this.config.workingDirectory || process.cwd());
							for (const { fact, layer } of autoFacts) {
								await memory.remember(fact, layer, {
									source: `auto:${event.toolName}`,
								});
							}
						}
					} catch {
						// Auto-memory is best-effort, never block the agent
					}
				}

				await this.hookManager.executeHooks("afterTool", {
					sessionId: this.sessionId,
					tool: event.toolName,
					toolInput: loggedArgs,
					toolOutput: resultStr,
					duration: event.durationMs,
					workingDirectory: this.config.workingDirectory || process.cwd(),
				});

				// Fire YAML PostToolUse hooks (non-blocking, best-effort)
				this.hookManager
					.fire("PostToolUse", {
						workingDirectory: this.config.workingDirectory || process.cwd(),
						tool: event.toolName,
						args: loggedArgs,
						result: resultStr.slice(0, 2000),
						success: nativeOk,
						durationMs: event.durationMs,
						sessionId: this.sessionId,
					})
					.catch(() => {
						/* PostToolUse hooks are best-effort */
					});
			},

			onStepStart: ({ stepNumber }) => {
				// Provider and model names only: never prompt text, args or output.
				this.events.onStepStart?.({
					stepNumber,
					provider: String(providerConfig.name),
					model: String(providerConfig.model),
				});
				this.sessionWriter.writeStepStart(stepNumber, {
					provider: String(providerConfig.name),
					modelId: String(providerConfig.model),
				});
			},

			onStepFinish: async (event: StepFinishEvent) => {
				this.progressWatch?.stepDone(); // #3855: a model step finished, its tools are done
				stepCount++;
				// Update runtime params so self_inspect shows live step count
				Object.assign(this.runtimeParams, {
					stepCount,
					messageHistoryLength: this.messageHistory.length,
				});

				// Feed the step's text to the Thinking-box visualiser so the
				// param vector breathes with the live thoughts. No-op if no
				// TUI is attached (CLI / harness / pipe-friendly modes).
				try {
					const { notifyVisualiserToken } = await import("./visualiser-bridge");
					notifyVisualiserToken(event.text);
				} catch {
					// Bridge import failure: ignore. Agent loop unaffected.
				}

				this.events.onStepFinish?.({
					stepNumber: event.stepNumber,
					finishReason: event.finishReason,
					text: event.text ?? "",
					toolCalls: (event.toolCalls ?? []).map((tc: any) => ({
						toolName: tc.toolName ?? "",
						toolCallId: tc.toolCallId ?? "",
					})),
					usage: {
						promptTokens: event.usage.promptTokens,
						completionTokens: event.usage.completionTokens,
						totalTokens: event.usage.totalTokens,
					},
					durationMs: (event as any).durationMs,
					tokensPerSecond: (event as any).tokensPerSecond,
				});

				// Check for premature completion claims
				if (event.text?.includes("🎯 COMPLETED") && event.finishReason === "stop") {
					// The agent is claiming completion — this is fine, but log it for tracking
					console.log(`\n[Step ${event.stepNumber}] 8gent claims COMPLETED. Verify tests passed.`);
				}

				// ── Plan Parsing → Kanban Feed + Workflow Validation ─────────
				// When the agent emits text containing "PLAN:" followed by numbered
				// steps, parse them and push into the proactive planner's kanban
				// board so they're visible in the TUI and tracked for completion.
				// Also feed the parsed steps into the workflow PlanValidateLoop
				// so each step is validated before the next one proceeds.
				if (event.text && /PLAN:\s*\n?\s*\d+[.)]/i.test(event.text)) {
					const injectedSteps = this.planner.injectPlanFromText(event.text);
					if (injectedSteps.length > 0) {
						console.log(
							`\n[Step ${event.stepNumber}] Parsed ${injectedSteps.length} plan steps → kanban ready queue`,
						);
						// Emit plan steps as a system-level event so the TUI can render them
						this.events.onStepFinish?.({
							stepNumber: event.stepNumber,
							finishReason: "other" as any,
							text: `📋 Plan detected (${injectedSteps.length} steps):\n${injectedSteps.map((s, i) => `  ${i + 1}. ${s.description}`).join("\n")}`,
							toolCalls: [],
							usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
						});

						// Parse into workflow validation steps and update BMAD Kanban
						const validationSteps = parsePlanFromResponse(event.text);
						if (validationSteps.length > 0 && this.currentMad8Task) {
							// Update the BMAD task's steps with the parsed plan
							for (const vs of validationSteps) {
								const mad8Step = this.currentMad8Task.steps.find((s) => s.status === "pending");
								if (mad8Step) {
									mad8Step.action = vs.action;
									this.kanban.updateStep(this.currentMad8Task.id, mad8Step.id, "in_progress");
								}
							}
							console.log(
								`[Workflow] ${validationSteps.length} steps registered for validation | ${formatPlan(validationSteps)}`,
							);
						}
					}
				}

				// Map AI SDK usage to DetailedTokenUsage
				const detailedUsage: DetailedTokenUsage = {
					promptTokens: event.usage.promptTokens,
					completionTokens: event.usage.completionTokens,
					totalTokens: event.usage.totalTokens,
					inputTokenDetails: event.usage.inputTokenDetails,
					outputTokenDetails: event.usage.outputTokenDetails,
					raw: event.usage.raw,
				};

				totalTokensUsed += event.usage.totalTokens;
				lastPromptTokens = event.usage.promptTokens || lastPromptTokens;

				// Record tokens for Convex session sync (fire-and-forget)
				this.sessionSync.recordTokens(event.usage.promptTokens, event.usage.completionTokens);

				// Track cost from provider (OpenRouter sends it in raw)
				const rawCost = event.usage.raw?.cost;
				if (typeof rawCost === "number") {
					this.totalCost = (this.totalCost ?? 0) + rawCost;
				}
				// The ledger is what the footer is allowed to claim: it counts this call and
				// every out-of-band one (a reviewer, a quick answer) that a message never
				// carries. An unpriced call makes the total unknown rather than free.
				this.usage.record("agent", {
					promptTokens: event.usage.promptTokens,
					completionTokens: event.usage.completionTokens,
					totalTokens: event.usage.totalTokens,
					...(typeof rawCost === "number" ? { costUsd: rawCost } : {}),
				});

				const hasToolCalls = event.toolCalls && event.toolCalls.length > 0;

				if (hasToolCalls) {
					console.log(`\n[Step ${event.stepNumber}: executed ${event.toolCalls.length} tool(s)]`);
					// Time-travel (#2757): checkpoint every N tool calls so
					// "go back to before it broke things" always has a target.
					this.recordToolCallsForTimeTravel(event.toolCalls.length);
				}

				// v2: Write step_end with full AI SDK data
				this.sessionWriter.writeStepEnd(event.stepNumber, event.finishReason as any, {
					usage: detailedUsage,
					response: event.response,
					providerMetadata: event.providerMetadata,
				});

				// v2: Write rich assistant content if there's text or reasoning
				if (event.text || event.reasoning?.length || event.sources?.length || event.files?.length) {
					const parts: ContentPart[] = [];

					// Reasoning blocks first
					if (event.reasoning?.length) {
						for (const r of event.reasoning) {
							parts.push({
								type: "reasoning",
								text: r.text,
								signature: r.signature,
							});
						}
					}

					// Text content
					if (event.text) {
						parts.push({ type: "text", text: event.text });
					}

					// Sources
					if (event.sources?.length) {
						for (const s of event.sources) {
							parts.push({
								type: "source",
								sourceType: s.type,
								id: s.id,
								url: s.url,
								title: s.title,
							});
						}
					}

					// Generated files
					if (event.files?.length) {
						for (const f of event.files) {
							parts.push({
								type: "file",
								mediaType: f.mediaType,
								data: f.data,
							});
						}
					}

					this.sessionWriter.writeAssistantContent(event.stepNumber, parts, detailedUsage);
				}
			},

			onFinish: async () => {
				if (this.sessionEvidence.length > 0) {
					const summary = summarizeEvidence(this.sessionEvidence);
					console.log(`\n[Evidence: ${summary.verified}/${summary.total} verified]`);
					// Emit summary to TUI
					this.events.onEvidenceSummary?.(summary);
				}
			},
		};

		try {
			// Build messages array once - reused across every provider attempt.
			const messages = withPromptImage(
				this.messageHistory
					.filter((m) => m.role !== "system")
					.map((m) => ({
						role: m.role as "user" | "assistant",
						content: m.content,
					})),
				textForAgent,
				this.turnImage,
			);
			this.turnImage = null;

			// Create abort controller for ESC interruption (shared across attempts)
			this.armController();

			// Deterministic self-healing: walk the failover chain on ANY error
			// (Bad Request, 5xx, network, schema, timeout). Within the same
			// provider, keep exponential backoff for 429 rate limits.
			const channel = "text" as const;
			const failover = this.turnFailover();
			const affinityOn = failover.affinityEnabled;
			const tried = new Set<string>();
			const errors: Array<{ provider: string; model: string; error: string }> = [];

			let currentEntry: FailoverEntry = {
				model: agentConfig.provider.model,
				provider: agentConfig.provider.name,
			};

			// The model the user asked for: a failover hop is announced against it (#4363).
			const askedEntry = { ...currentEntry };

			// Cache affinity (#4500, flag off by default): start where the session's
			// prompt is already warm instead of re-prefilling it on the chain head.
			if (affinityOn && failover.isWarm(this.sessionId, askedEntry.model, channel)) {
				const warm = tryResolve(failover, currentEntry, channel, this.sessionId);
				if (mayMoveToProvider(this.config.providerPinned, currentEntry.provider, warm.provider)) {
					currentEntry = warm;
				}
			}

			let result: any = null;
			let resolved = false;
			const MAX_PROVIDERS = 6; // hard cap so a misconfigured chain can't loop forever
			const RATE_LIMIT_ATTEMPTS = 4;
			// Per-attempt wall-clock bound. Guarantees a single provider.generate()
			// call terminates even when the provider socket stalls (unreachable
			// apple-foundation bridge, an endpoint that accepts but never streams,
			// an invalid model id whose client hangs). On timeout we abort the
			// shared signal and reject; the catch below treats it like any other
			// provider error and advances the bounded failover chain. Once the
			// chain is exhausted the turn throws "All providers exhausted" instead
			// of hanging for the full 30-min session watchdog. Override with
			// EIGHT_TURN_TIMEOUT_MS.
			// #3855: generate() is a whole multi-step tool loop, so a flat 300 s wall
			// clock killed healthy long turns. A native attempt now fails on NO
			// PROGRESS (no step or tool finishing for the idle gap, default 5 min,
			// EIGHT_STREAM_IDLE_MS) and on the outer turn budget (default 20 min,
			// EIGHT_TURN_TIMEOUT_MS), the same policy the text-tool path uses.
			const attemptIdleMs = resolveStreamIdleMs();
			const attemptTimeoutMs = resolveStepCeilingMs();

			outer: for (let chainStep = 0; chainStep < MAX_PROVIDERS; chainStep++) {
				const key = `${currentEntry.provider}::${currentEntry.model}`;
				if (tried.has(key)) break;
				tried.add(key);

				// Build agent for the current provider in the chain. The session's
				// endpoint and key stay with the session's provider; any other
				// provider resolves its own (#3261).
				const stepConfig = {
					...agentConfig,
					provider: providerConfigForStep(providerConfig, currentEntry),
				};
				// What this step sends to: a secrets read is judged against it (#131).
				this.sendsTo = {
					provider: stepConfig.provider.name,
					model: stepConfig.provider.model,
					endpoint:
						stepConfig.provider.baseURL ||
						localProviderEndpoint(stepConfig.provider.name as string),
				};
				const held = await this.mayGoTo(this.sendsTo);
				if (held) {
					errors.push({ ...currentEntry, error: held });
					break;
				}
				const agent = createEightAgent(stepConfig);

				for (let attempt = 1; attempt <= RATE_LIMIT_ATTEMPTS; attempt++) {
					// Tracks whether THIS attempt's per-attempt timeout fired. When it
					// does we abort the shared signal, so the in-flight generate() may
					// reject with an AbortError that wins the race ahead of our
					// TurnTimeoutError. Without this flag the catch below would treat
					// that AbortError as a user ESC and kill the whole turn.
					let attemptTimedOut = false;
					// A stop during the previous attempt or its 429 backoff nulled the
					// controller. Re-arm (honouring the latch) so this attempt is never
					// sent with no signal, and stop before the call if it was pressed.
					if (!this.abortController) this.armController();
					if (this.abortController?.signal.aborted) {
						throw Object.assign(new Error("Stopped by user"), { name: "AbortError" });
					}
					try {
						// ── Hedge wrap (ISI keystone). When the hedge flag is OFF (default),
						// this fires exactly ONE candidate (the current chain entry) and is
						// byte-identical to a single `agent.generate(...)`. When ON, it fires
						// K free/local-preferred candidates, returns the fastest winner, and
						// writes a dormant winner-vs-loser preference signal to disk. The
						// executor only ever returns ONE result here; tool calls below run for
						// that single result exactly as before, so no loser candidate can ever
						// reach the tool executor.
						const hedge = this.kernel.hedge;
						const candidates: HedgeCandidate[] = [
							{
								provider: currentEntry.provider,
								model: currentEntry.model,
								local: isLocalProvider,
							},
						];
						if (hedge.enabled) {
							// Add sibling free/local entries from the failover chain as extra
							// candidates. Non-fatal if the chain has no siblings.
							// No allowed sibling (hosted off, #3710): hedge on the current entry alone.
							const sibling = tryResolve(failover, currentEntry, channel);
							if (
								!this.importedNotes.refusal(sibling) &&
								!this.importedNotes.desktopAsks(sibling) &&
								(sibling.model !== currentEntry.model ||
									sibling.provider !== currentEntry.provider) &&
								mayMoveToProvider(
									this.config.providerPinned,
									currentEntry.provider,
									sibling.provider,
								)
							) {
								candidates.push({
									provider: sibling.provider,
									model: sibling.model,
									local: false,
								});
								// Both run at once: reads are judged against the one that leaves the device.
								if (!runsOnBox(sibling.provider, undefined, sibling.model)) this.sendsTo = sibling;
							}
						}
						const hedgeOut = await withProgressTimeout(
							(watch) => {
								this.progressWatch = watch;
								return hedge.run(
									candidates,
									async (cand, signal) => {
										const candAgent =
											cand.provider === currentEntry.provider && cand.model === currentEntry.model
												? agent
												: createEightAgent({
														...agentConfig,
														provider: providerConfigForStep(providerConfig, cand),
													});
										// The agent's GenerateTextResult is structurally a superset of the
										// hedge GenerateResult (it has text + steps); widen for the executor.
										return candAgent.generate({
											messages,
											abortSignal: signal,
										}) as unknown as Promise<import("../kernel/hedge-executor").GenerateResult>;
									},
									{
										sessionId: this.sessionId,
										turnIndex: this.messageHistory.filter((m) => m.role === "assistant").length,
										prompt: textForAgent,
										abortSignal: this.abortController?.signal,
									},
								);
							},
							{
								idleMs: attemptIdleMs,
								ceilingMs: attemptTimeoutMs,
								...this.stallOptions(currentEntry.provider, currentEntry.model),
								// Abort the shared signal so the stalled request tears down.
								onTimeout: () => {
									attemptTimedOut = true;
									this.abortController?.abort();
								},
								label: `${currentEntry.provider}/${currentEntry.model}`,
							},
						).finally(() => {
							this.progressWatch = null;
						});
						result = hedgeOut.result;
						resolved = true;
						// Update agentConfig so any downstream logic sees the provider that actually succeeded
						agentConfig =
							hedgeOut.winner.provider === currentEntry.provider &&
							hedgeOut.winner.model === currentEntry.model
								? stepConfig
								: {
										...agentConfig,
										provider: providerConfigForStep(providerConfig, hedgeOut.winner),
									};
						break outer;
					} catch (err: any) {
						// A genuine user ESC aborts the controller WITHOUT a per-attempt
						// timeout - re-throw so the turn unwinds. But when OUR timeout
						// fired, the in-flight request may surface as an AbortError that
						// wins the race ahead of the TurnTimeoutError; that is a stalled
						// provider, not a user cancel, so fall through to failover.
						if (err?.name === "AbortError" && !attemptTimedOut) throw err;

						// The shared controller is now aborted (timeout tore it down).
						// Refresh it so the next chain attempt gets a live signal instead
						// of an already-aborted one that would fail instantly.
						// Our own timeout aborts the controller directly, never through
						// abort(), so it does not latch a stop; a user stop that landed
						// in this window did, and armController() honours it.
						if (attemptTimedOut) {
							this.armController();
						}

						const msg = String(err?.message ?? err);
						const isRateLimit =
							msg.includes("429") ||
							/\brate[ -]?limit/i.test(msg) ||
							msg.includes("Provider returned error");

						if (isRateLimit && attempt < RATE_LIMIT_ATTEMPTS) {
							this.friction.count("retries");
							const delay = Math.min(2000 * 2 ** (attempt - 1), 30000);
							console.log(
								`[agent] ${currentEntry.provider}/${currentEntry.model} rate limited, retry in ${delay / 1000}s (${attempt}/${RATE_LIMIT_ATTEMPTS})`,
							);
							this.emitRetry({
								kind: "rate_limit",
								provider: currentEntry.provider,
								model: currentEntry.model,
								attempt,
								max: RATE_LIMIT_ATTEMPTS - 1,
								cause: msg.slice(0, 200),
								delayMs: delay,
							});
							await new Promise((r) => setTimeout(r, delay));
							continue;
						}

						// Cache affinity: one short retry on the warm backend before failing
						// over, when re-prefilling the prompt elsewhere would cost more than
						// the wait. Flag off: graceRetry is always false.
						if (
							affinityOn &&
							!attemptTimedOut &&
							isTransientProviderError(msg) &&
							failover.graceRetry(this.sessionId, currentEntry, AFFINITY_GRACE_MS)
						) {
							this.friction.count("retries");
							console.log(
								`[agent] ${currentEntry.provider}/${currentEntry.model} transient error, grace retry in ${AFFINITY_GRACE_MS / 1000}s (cache affinity)`,
							);
							this.emitRetry({
								kind: "transient",
								provider: currentEntry.provider,
								model: currentEntry.model,
								attempt: 1,
								max: 1,
								cause: msg.slice(0, 200),
								delayMs: AFFINITY_GRACE_MS,
							});
							await new Promise((r) => setTimeout(r, AFFINITY_GRACE_MS));
							continue;
						}

						// Any other error -> mark provider down, advance chain, restart
						console.log(
							`[agent] ${currentEntry.provider}/${currentEntry.model} failed: ${msg.slice(0, 200)} -> failover (next: ${nextConfiguredLabel(failover, currentEntry, channel)})`,
						);
						errors.push({
							provider: currentEntry.provider,
							model: currentEntry.model,
							error: msg.slice(0, 200),
						});
						failover.markDown(currentEntry.model, currentEntry.provider);
						if (affinityOn) this.affinityDown.push({ ...currentEntry });
						// No allowed next hop (hosted off, #3710) ends the chain like exhaustion.
						const next = tryResolve(failover, currentEntry, channel, this.sessionId);
						if (next.model === currentEntry.model && next.provider === currentEntry.provider) {
							break outer; // chain exhausted
						}
						// A provider the user named is never left for another (#3746).
						if (
							!mayMoveToProvider(this.config.providerPinned, currentEntry.provider, next.provider)
						) {
							break outer;
						}
						this.emitRetry({
							kind: "failover",
							provider: currentEntry.provider,
							model: currentEntry.model,
							attempt: 1,
							max: 1,
							cause: msg.slice(0, 200),
							next: `${next.provider}/${next.model}`,
						});
						this.announceFailover(askedEntry, next);
						currentEntry = next;
						break; // exit inner attempt loop, outer reuses new currentEntry
					}
				}
			}

			this.abortController = null;

			if (!resolved) {
				const last = errors[errors.length - 1];
				if (this.config.providerPinned && last) {
					throw pinnedProviderError(last.provider, last.model, last.error);
				}
				const summary = errors.map((e) => `  - ${e.provider}/${e.model}: ${e.error}`).join("\n");
				// Say why there was no next hop: providers failover skipped for want of a key.
				const skipped = failover.skippedForCredentials(askedEntry.model, channel);
				const skippedNote = skipped.length
					? `\nNext provider not tried, no API key: ${skipped.join(", ")}. Add one with /apikeys so 8gent can fail over.`
					: "";
				throw new Error(
					`All providers exhausted (${errors.length} attempted):\n${summary || "  (no provider errors recorded)"}${skippedNote}`,
				);
			}

			// A per-turn limit tripped (#4982): its plain line is the reply, and no
			// follow-up generate (verify, output gate, empty-turn) runs after it.
			const limitLine: string | null = guardStop.line;
			if (limitLine) {
				console.log(`[turn-limit] ${limitLine}`);
				result = { ...result, text: limitLine };
			}

			// Cache affinity: remember which backend now holds this session's prompt.
			// The prompt size is the last step's real usage; the history estimate
			// stands in when the endpoint reported none. agentConfig names the
			// provider that answered (chain step or hedge winner).
			if (affinityOn) {
				failover.noteServed(
					this.sessionId,
					askedEntry.model,
					{ model: agentConfig.provider.model, provider: agentConfig.provider.name },
					lastPromptTokens > 0 ? lastPromptTokens : estimateMessageTokens(this.messageHistory),
					channel,
				);
			}

			// ── Adaptive recovery: if the model planned but never called tools,
			// it likely hit the output token limit mid-response. Retry once with
			// a larger maxOutputTokens so it can fit plan + first tool call.
			if (
				isLocalProvider &&
				stepCount <= 1 &&
				result.text &&
				result.text.length > 50 &&
				!agentConfig.maxOutputTokens // only retry once
			) {
				const hadToolCalls = result.steps?.some((s: any) => s.toolCalls?.length > 0);
				if (!hadToolCalls) {
					console.log(
						`[agent] No tool calls after ${stepCount} step(s) - bumping maxOutputTokens to 8192 and retrying`,
					);
					agentConfig.maxOutputTokens = 8192;
					const retryAgent = createEightAgent(agentConfig);
					this.armController();
					const messages2 = this.messageHistory
						.filter((m) => m.role !== "system")
						.map((m) => ({
							role: m.role as "user" | "assistant",
							content: m.content,
						}));
					let retryTimedOut = false;
					try {
						result = await withProgressTimeout(
							(watch) => {
								this.progressWatch = watch;
								return retryAgent.generate({
									messages: messages2,
									abortSignal: this.abortController?.signal,
								});
							},
							{
								idleMs: attemptIdleMs,
								ceilingMs: attemptTimeoutMs,
								...this.stallOptions(String(providerConfig.name), String(providerConfig.model)),
								onTimeout: () => {
									retryTimedOut = true;
									this.abortController?.abort();
								},
								label: "retry/maxOutputTokens",
							},
						).finally(() => {
							this.progressWatch = null;
						});
					} catch (retryErr: any) {
						// Only a genuine user ESC (no timeout) re-throws. A timeout-driven
						// abort or any other failure keeps the prior successful result.
						if (retryErr?.name === "AbortError" && !retryTimedOut) throw retryErr;
						console.log(`[agent] Retry with larger maxOutputTokens failed: ${retryErr?.message}`);
					}
					this.abortController = null;
				}
			}

			// #4807: the model wrote its tool call as text (llama-server, a template with no
			// tools). Nothing ran; hand the turn to the text protocol, which parses that shape.
			if (
				replyIsTextToolCall(result?.text, this.turnToolLedger.length, Object.keys(effectiveTools))
			) {
				console.log(
					"[agent] native reply was a text tool call - running this turn on the text protocol",
				);
				this.nativeWroteTextCall = true;
				return runTextTurn();
			}

			// ── Verify-before-done (issue #3550, EIGHT_VERIFY_GATE=1) ────────
			// A turn that changed files and checked nothing since gets one more
			// generate with a nudge to run the most targeted check first. Off by
			// default; a failed or empty follow-up keeps the first reply. The
			// retired-fact nudge (#3811) rides this same branch even with the gate
			// off: it costs one extra generate only when a retired token is left in
			// a file that drew a warning. With the gate on and nudging, its nudge wins.
			const verifyNudge = limitLine ? null : result?.text ? this.turnEndNudge(result.text) : null;
			if (verifyNudge) {
				console.log(
					`[turn-end] nudge fired (${verifyNudge.startsWith("[SELF-CHECK]") ? "completion self-check" : "verify gate or retired fact"}) - one extra generate`,
				);
				// agentConfig already holds the provider that answered (chain step
				// or hedge winner), so the follow-up goes to the same one.
				const verifyAgent = createEightAgent(agentConfig);
				this.abortController = new AbortController();
				// Carry the turn's own transcript (tool calls and results) so the
				// model can see what it changed instead of guessing from its prose.
				const turnMessages: any[] = Array.isArray(result.response?.messages)
					? result.response.messages
					: [{ role: "assistant" as const, content: result.text as string }];
				const verifyMessages: any[] = [
					...messages,
					...turnMessages,
					{ role: "user" as const, content: verifyNudge },
				];
				let verifyTimedOut = false;
				try {
					const verified = await withProgressTimeout(
						(watch) => {
							this.progressWatch = watch;
							return verifyAgent.generate({
								messages: verifyMessages,
								abortSignal: this.abortController?.signal,
							});
						},
						{
							idleMs: attemptIdleMs,
							ceilingMs: attemptTimeoutMs,
							...this.stallOptions(String(providerConfig.name), String(providerConfig.model)),
							onTimeout: () => {
								verifyTimedOut = true;
								this.abortController?.abort();
							},
							label: "verify-gate",
						},
					).finally(() => {
						this.progressWatch = null;
					});
					if (verified?.text?.trim()) {
						result = { ...verified, text: stripDoneMarker(verified.text) };
					}
				} catch (verifyErr: any) {
					// Only a genuine user ESC re-throws; anything else keeps the first reply.
					if (verifyErr?.name === "AbortError" && !verifyTimedOut) throw verifyErr;
					console.log(`[verify-gate] follow-up failed: ${verifyErr?.message}`);
				}
				this.abortController = null;
			}

			// Required output (#4734): the gate counts its own nudges (two per turn).
			for (let out = result?.text && !limitLine ? this.outputGateNudge(result.text) : null; out; ) {
				const outAgent = createEightAgent(agentConfig);
				this.abortController = new AbortController();
				const turnMsgs: any[] = Array.isArray(result.response?.messages)
					? result.response.messages
					: [{ role: "assistant" as const, content: result.text as string }];
				let outTimedOut = false;
				try {
					const again = await withProgressTimeout(
						(watch) => {
							this.progressWatch = watch;
							return outAgent.generate({
								messages: [...messages, ...turnMsgs, { role: "user" as const, content: out }],
								abortSignal: this.abortController?.signal,
							});
						},
						{
							idleMs: attemptIdleMs,
							ceilingMs: attemptTimeoutMs,
							...this.stallOptions(String(providerConfig.name), String(providerConfig.model)),
							onTimeout: () => {
								outTimedOut = true;
								this.abortController?.abort();
							},
							label: "output-gate",
						},
					).finally(() => {
						this.progressWatch = null;
					});
					if (!again?.text?.trim()) break;
					result = { ...again, text: stripDoneMarker(again.text) };
				} catch (outErr: any) {
					if (outErr?.name === "AbortError" && !outTimedOut) throw outErr;
					console.log(`[output-gate] follow-up failed: ${outErr?.message}`);
					break;
				} finally {
					this.abortController = null;
				}
				out = this.outputGateNudge(result.text);
			}

			// #4444: tool work, then no text at all, gets one more generate with a
			// steer (never after a stop, never past the turn budget, never twice).
			const resultBeforeContinue = result;
			const continued = await continueEmptyTurn({
				result,
				toolCalls: this.turnToolLedger.length,
				request: this.turnTask,
				isAborted: () => this.stopRequested,
				elapsedMs: Date.now() - chatStartTime,
				budgetMs: resolveTurnBudgetMs(),
				generate: async (steer) => {
					// Pinned to the turn start, so the budget notice still fires on time.
					const continueAgent = createEightAgent({ ...agentConfig, turnStartedAt: chatStartTime });
					this.armController();
					const turnMessages: any[] = Array.isArray(resultBeforeContinue.response?.messages)
						? resultBeforeContinue.response.messages
						: [];
					try {
						return await withProgressTimeout(
							(watch) => {
								this.progressWatch = watch;
								return continueAgent.generate({
									messages: [
										...messages,
										...turnMessages,
										{ role: "user" as const, content: steer },
									],
									abortSignal: this.abortController?.signal,
								});
							},
							{
								idleMs: attemptIdleMs,
								ceilingMs: attemptTimeoutMs,
								...this.stallOptions(String(providerConfig.name), String(providerConfig.model)),
								onTimeout: () => this.abortController?.abort(),
								label: "empty-turn-continue",
							},
						);
					} finally {
						this.progressWatch = null;
						this.abortController = null;
					}
				},
			});
			if (continued.continued && continued.result?.text?.trim()) {
				result = { ...continued.result, text: stripDoneMarker(continued.result.text) };
			}

			// ── Law 1 (issue #2747): no fabricated completion ────────────────
			// Gate the final reply on the turn's tool ledger before flavoring.
			const gatedNative = enforceAgenticHonesty({
				content: result.text,
				ledger: this.turnToolLedger,
				workingDirectory: this.config.workingDirectory || process.cwd(),
				repo: this.turnRepoDelta(),
			});
			gatedNative.content = this.settleOutputGate(gatedNative.content);
			this.settleDoneGate(gatedNative.content);
			if (gatedNative.violated) {
				console.log(`[honesty] blocked fabricated completion: ${gatedNative.reason}`);
				this.honestyFired = true;
				this.friction.count("honestyNudges");
				this.lastTurnFailure = {
					reason: gatedNative.denied ? "denied" : "turn_failed",
					message: gatedNative.content,
				};
			}
			// #3524: a blank reply is a failed turn, never a finished one.
			const blankNative = gatedNative.content.trim() === "";
			const content = blankNative
				? emptyReplyNote(this.turnToolLedger.length, this.turnToolLedger)
				: gatedNative.content;

			// Apply personality voice flavoring to the response (never on a reply
			// the honesty gate rewrote - no celebration on a failure).
			const flavor = personalityVoice.getFlavor("complete");
			// Table replies are never flavored - see the same guard on the
			// text-tool path above for why a random COMPLETION_PHRASE in a channel
			// reads as a fabricated completion claim.
			const flavoredContent = fixCompletedLine(
				gatedNative.violated ||
					isVerbatimScope(this.config.agentScope) ||
					wantsBareReply(this.turnTask)
					? content
					: flavorResponse(content, flavor),
			).text;

			this.messageHistory.push({ role: "assistant", content: flavoredContent });

			// Feed successful turn to kernel for personal LoRA training (fire-and-forget).
			// Connector 2 (ISI wiring): score the turn with the PRM judge instead of a
			// hardcoded 0.8. processTurn runs the judge (which redacts + hard-skips on
			// secrets before any cloud call) and returns the real overall score. It
			// returns null when the kernel loop is inactive (flag off / not started),
			// in which case we fall back to the prior neutral 0.8 default so behaviour
			// is unchanged when the flag is OFF. Kept fully off the hot path.
			// Trace capture (#2752 step 1) also routes through here: when only
			// traceCapture is opted in, processTurn still returns null (loop off)
			// and collectSessionTrace persists the scrubbed trajectory locally.
			if (
				!isNoToolScope(this.config.agentScope) &&
				!this.importedNotes.noCopies && // the opt-in cloud judge must not see this text (#146, #141)
				(this.kernel.isActive || this.kernel.isEnabled || this.kernel.isTraceCaptureEnabled)
			) {
				const toolCallsSucceeded = this.sessionEvidence.filter((e) => !e.verified).length === 0;
				const turnIndex = this.messageHistory.filter((m) => m.role === "assistant").length;
				const promptForKernel = textForAgent;
				const responseForKernel = flavoredContent;
				const modelForKernel = this.config.model;
				// Fire-and-forget: judge scores async, never blocks the turn.
				void this.kernel
					.processTurn(
						this.sessionId,
						turnIndex,
						modelForKernel,
						promptForKernel,
						responseForKernel,
					)
					.then((record) => {
						const score = record?.scores.overall ?? 0.8;
						this.kernel.collectSessionTrace(
							this.sessionId,
							promptForKernel,
							responseForKernel,
							score,
							{
								model: modelForKernel,
								toolCallsSucceeded,
								userCorrected: false,
								turnIndex,
							},
						);
					})
					.catch(() => {
						// Judge unavailable: fall back to the neutral default, never block.
						this.kernel.collectSessionTrace(
							this.sessionId,
							promptForKernel,
							responseForKernel,
							0.8,
							{ model: modelForKernel, toolCallsSucceeded, userCorrected: false, turnIndex },
						);
					});
			}

			// Save checkpoint every 5 messages
			if (
				!this.importedNotes.noCopies && // the copy goes to a cloud database (#148)
				this.messageHistory.filter((m) => m.role === "user").length % 5 === 0
			) {
				this.sessionSync.saveCheckpoint(this.messageHistory).catch(() => {});
			}

			await this.readServerContextWindow();

			await this.compactIfNeeded(providerConfig);

			// Move BMAD task to review/done if we had one
			if (this.currentMad8Task) {
				this.kanban.moveTask(this.currentMad8Task.id, "review");
				// If evidence looks good, move to done
				if (this.sessionEvidence.length > 0) {
					const verifiedCount = this.sessionEvidence.filter((e) => e.verified).length;
					if (verifiedCount > 0) {
						this.kanban.moveTask(this.currentMad8Task.id, "done");
					}
				}
			}

			// Append to run log
			const durationSec = Math.round((Date.now() - chatStartTime) / 1000);
			if (this.enableReporting) {
				appendRun({
					ts: new Date().toISOString(),
					status: "ok",
					model: this.config.model,
					dur: durationSec,
					tokens: totalTokensUsed,
					cost: this.totalCost,
					tools: stepCount,
					created: Array.from(this.sessionWriter.getFilesCreated()),
					modified: Array.from(this.sessionWriter.getFilesModified()),
					session: this.sessionId,
					cwd: this.config.workingDirectory || process.cwd(),
					prompt: textForAgent.slice(0, 120),
					...(blankNative ? { unverified: [emptyReplyStall(this.turnToolLedger.length)] } : {}),
				});
			}
			const finalContent = flavoredContent;

			await this.hookManager.executeHooks("onComplete", {
				sessionId: this.sessionId,
				result: finalContent,
				duration: Date.now() - chatStartTime,
				tokenCount: totalTokensUsed || content.length,
				workingDirectory: this.config.workingDirectory || process.cwd(),
			});

			// Voice TTS
			try {
				const { voiceCompletionHook } = await import("../hooks/voice.js");
				await voiceCompletionHook({ result: finalContent });
			} catch {
				// Voice is optional
			}

			if (sessionWatchdog) {
				clearTimeout(sessionWatchdog);
				sessionWatchdog = null;
			}
			// TurnJournal (#2470): per-turn replayable record. Last line of the
			// post-turn block so any compactor.observe() / router work upstream
			// has already settled. Best-effort: never block the return.
			try {
				const _idx = this.turnIndex++;
				const _now = new Date().toISOString();
				await this.turnJournal.write({
					sessionId: this.sessionId,
					turnIndex: _idx,
					startedAt: new Date(chatStartTime).toISOString(),
					finishedAt: _now,
					input: { role: "user", content: textForAgent },
					systemPromptHash: this.systemPromptHashFull,
					systemPromptLength: this.systemPromptLengthFull,
					toolCalls: [],
					modelOutput: {
						content: flavoredContent,
						// This site hardcoded in:0/out:0, which is why a third of all records had a
						// total that disagreed with their own parts. The ledger has the real split.
						tokens: {
							in: this.usage.totals().promptTokens,
							out: this.usage.totals().completionTokens,
							total: this.usage.totals().totalTokens,
						},
					},
					latencyMs: Date.now() - chatStartTime,
					status: "ok",
					// The first pass wired two of three write sites and missed this one - the site a
					// successful native-path turn actually uses. A record without the model cannot be
					// reproduced, which is the whole reason the field exists.
					...this.modelIdentity(),
				});
			} catch {
				/* journal is best-effort; never break the turn */
			}
			return flavoredContent;
		} catch (err) {
			if (sessionWatchdog) {
				clearTimeout(sessionWatchdog);
				sessionWatchdog = null;
			}
			const errMsg = err instanceof Error ? err.message : String(err);

			// ── Self-Autonomy: Error Recovery ────────────────────────────────
			// Report error to heartbeat for pattern tracking
			this.heartbeat.reportError(errMsg);

			// If infinite mode is active, attempt self-healing recovery
			if (this.infiniteModeActive && err instanceof Error) {
				const autonomy = this.heartbeat.getAutonomy();
				const severity = autonomy.heal.classifyError(errMsg);

				if (severity !== "fatal") {
					console.log(
						`[8gent:heal] Attempting recovery for ${severity} error: ${errMsg.slice(0, 80)}`,
					);
					try {
						const recovery = await autonomy.handleError(
							err,
							"agent-chat",
							() => this.runTurn(textForAgent, imageBase64, imageMimeType, imageOriginal),
							2, // max 2 retries in infinite mode
						);
						if (recovery.success) {
							autonomy.heal.recordSuccess(errMsg.slice(0, 50), "retry");
							return recovery.result;
						}
					} catch {
						// Recovery itself failed, fall through to normal error handling
					}
				}
			}

			this.sessionWriter.writeError({
				message: errMsg,
				code: null,
				stack: err instanceof Error ? (err.stack ?? null) : null,
				recoverable: false,
			});

			// Fire YAML OnError hooks (best-effort)
			this.hookManager
				.fire("OnError", {
					workingDirectory: this.config.workingDirectory || process.cwd(),
					error: errMsg,
					stack: err instanceof Error ? err.stack : undefined,
					sessionId: this.sessionId,
				})
				.catch(() => {
					/* OnError hooks are best-effort */
				});

			if (this.enableReporting) {
				appendRun({
					ts: new Date().toISOString(),
					status: "fail",
					model: this.config.model,
					dur: Math.round((Date.now() - chatStartTime) / 1000),
					tokens: totalTokensUsed,
					cost: this.totalCost,
					tools: stepCount,
					created: Array.from(this.sessionWriter.getFilesCreated()),
					modified: Array.from(this.sessionWriter.getFilesModified()),
					session: this.sessionId,
					cwd: this.config.workingDirectory || process.cwd(),
					prompt: textForAgent.slice(0, 120),
					error: errMsg.slice(0, 200),
				});
			}

			await this.hookManager.executeHooks("onComplete", {
				sessionId: this.sessionId,
				result: `Error: ${errMsg}`,
				duration: Date.now() - chatStartTime,
				workingDirectory: this.config.workingDirectory || process.cwd(),
			});

			// TurnJournal (#2470): partial record for errored turn so audit + replay
			// can reconstruct what blew up. Best-effort.
			try {
				const _idx = this.turnIndex++;
				await this.turnJournal.write({
					sessionId: this.sessionId,
					turnIndex: _idx,
					startedAt: new Date(chatStartTime).toISOString(),
					finishedAt: new Date().toISOString(),
					input: { role: "user", content: textForAgent },
					systemPromptHash: this.systemPromptHashFull,
					systemPromptLength: this.systemPromptLengthFull,
					toolCalls: [],
					modelOutput: {
						content: "",
						tokens: { in: 0, out: 0, total: totalTokensUsed },
					},
					latencyMs: Date.now() - chatStartTime,
					status: "errored",
					error: errMsg.slice(0, 500),
					// The FALING turn needs this most: "minimax answered 404" is only actionable
					// if the record says which model was asked.
					...this.modelIdentity(),
				});
			} catch {
				/* journal is best-effort */
			}

			throw err;
		}
	}

	/**
	 * Steer the running turn (D1). The message joins the conversation as a user
	 * message after the tool calls running now finish, before the next model
	 * call, on both the text-tool and the native path. A message sent when no
	 * further model call comes (the turn is answering, or no turn runs) stays
	 * queued: read it with takeQueuedSteers() and send it as the next chat().
	 * Blank text is ignored. Returns false when the steer was refused: the
	 * queue already holds MAX_STEERS, or the text is over MAX_STEER_BYTES.
	 */
	steer(text: string): boolean {
		if (text.trim() === "") return false;
		if (this.steerQueue.length >= MAX_STEERS) return false;
		if (Buffer.byteLength(text, "utf8") > MAX_STEER_BYTES) return false;
		this.steerQueue.push({ text, turn: this.activeTurn });
		return true;
	}

	/** Steering messages not delivered yet, in the order they were sent. */
	queuedSteers(): readonly string[] {
		return this.steerQueue.map((s) => s.text);
	}

	/**
	 * Take the undelivered steering messages and clear the queue. Call it after
	 * chat() resolves (send them as the follow-up turn) or after abort() (give
	 * the text back to the person to edit).
	 */
	takeQueuedSteers(): string[] {
		return this.steerQueue.splice(0).map((s) => s.text);
	}

	/**
	 * Deliver this turn's queued steers into it: history, session file, event.
	 * Nothing is delivered into an aborted turn, and a steer stamped with
	 * another turn (or none) is never delivered; both stay for takeQueuedSteers.
	 */
	/**
	 * The harness profile for a model (#4439), logged once per model per session
	 * so a run can be explained by the knobs it ran under.
	 */
	private harnessProfileFor(model: string, isLocal: boolean): HarnessProfile {
		const profile = resolveHarnessProfile(model, {
			maxSteps: 30,
			maxOutputTokens: isLocal ? 4096 : 8192,
		});
		if (!this.harnessProfileLogged.has(model)) {
			this.harnessProfileLogged.add(model);
			console.log(harnessProfileLine(model, profile));
		}
		return profile;
	}

	private drainSteers(): string[] {
		const controller = this.abortController;
		if (!controller || controller.signal.aborted) return [];
		if (this.activeTurn === null) return [];
		const mine = this.steerQueue.filter((s) => s.turn === this.activeTurn);
		if (mine.length === 0) return [];
		this.steerQueue = this.steerQueue.filter((s) => s.turn !== this.activeTurn);
		const texts = mine.map((s) => s.text);
		for (const text of texts) {
			this.messageHistory.push({ role: "user", content: text });
			this.sessionWriter.writeUserMessage(text);
			this.events.onSteer?.({ text });
		}
		return texts;
	}

	/**
	 * Abort the current generation. With no argument it is the person (ESC); the circuit
	 * breaker and the session watchdog pass their stop, which is logged as itself and kept
	 * for getTurnStop() (#4172). With no model call in flight nothing is stopped, so the stop
	 * is not kept: a watchdog firing between calls is logged and the turn goes on.
	 */
	abort(stop?: TurnStop): void {
		if (!this.abortController) {
			if (stop?.kind === "watchdog")
				console.log(`\n[8gent] ${stop.reason} No model call in flight.`);
			// The person's ESC between steps (pre-turn awaits, a timeout refresh, a retry):
			// latch it so the next armController() in this turn aborts at once instead of
			// the stop being lost (#3521). A harness stop with no call in flight stays unkept.
			if (stop === undefined) {
				this.stopRequested = true;
				console.log("[8gent] Stop requested; the turn will stop before its next model call");
			}
			return;
		}
		if (stop && this.turnStop === null) this.turnStop = stop;
		// Latch it too (#3521): a later step in the same turn (a 429 backoff retry, a
		// failover attempt) arms a fresh controller through armController(), which must
		// see the stop or the retry runs unstoppable. The latch holds until the next turn.
		this.stopRequested = true;
		this.abortController.abort();
		this.abortController = null;
		console.log(
			stop === undefined
				? "[8gent] Generation aborted by user"
				: stop.kind === "watchdog"
					? `\n[8gent] ${stop.reason} Aborting.`
					: stop.kind === "formatting_rule_violation"
						? `[8gent] Generation stopped by the pre-send check: ${stop.reason}`
						: `[8gent] Generation stopped by the circuit breaker: ${stop.reason}`,
		);
	}

	/** Why the harness stopped the last turn, or null when it ended on its own or by ESC. */
	getTurnStop(): TurnStop | null {
		return this.turnStop;
	}

	/**
	 * The one place a turn's abort controller is created (#3521). If a stop was
	 * latched earlier in this turn, the new controller is aborted before
	 * it is returned, so the model call it guards never starts. The latch holds
	 * until the next chat() entry, so every later arm in the same turn stops too.
	 */
	private armController(): AbortController {
		const controller = new AbortController();
		this.abortController = controller;
		if (this.stopRequested) controller.abort();
		return controller;
	}

	private async collectToolEvidence(event: {
		toolName: string;
		args: Record<string, unknown>;
		result?: unknown;
	}): Promise<Evidence[]> {
		if ((event.toolName === "write_file" || event.toolName === "edit_file") && event.args.path) {
			return this.evidenceCollector.collectForFileWrite(String(event.args.path));
		}
		if (event.toolName === "git_commit") {
			return this.evidenceCollector.collectForGitCommit();
		}
		if (event.toolName === "run_command" && event.args.command) {
			return this.evidenceCollector.collectForCommand(
				String(event.args.command),
				typeof event.result === "string" ? event.result : JSON.stringify(event.result),
			);
		}
		return [];
	}

	async isReady(): Promise<boolean> {
		const client = createClient(this.config);
		return client.isAvailable();
	}

	/** isReady() with why not, when the client can say (#3290). */
	async readiness(): Promise<ReadyCheck> {
		const client = createClient(this.config);
		if (client.readiness) return client.readiness();
		return { ok: await client.isAvailable() };
	}

	clearHistory(): void {
		const systemMsg = this.messageHistory[0];
		this.messageHistory = systemMsg ? [systemMsg] : [];
		this.nativeWroteTextCall = false;
	}

	getModel(): string {
		return this.config.model;
	}

	setModel(model: string): void {
		this.config.model = model;
	}

	/**
	 * The runtime/provider this agent's config is actually bound to right now.
	 * Added alongside getModel() so callers (agent-pool telemetry) can report
	 * the SESSION's real backend instead of the pool's default - see
	 * agent-pool.ts chat()'s usage.recordWithAttribution call.
	 */
	getRuntime(): string {
		return this.config.runtime;
	}

	getHistoryLength(): number {
		return this.messageHistory.length;
	}

	getWorkingDirectory(): string {
		return this.executor.getWorkingDirectory();
	}

	setReportingEnabled(enabled: boolean): void {
		this.enableReporting = enabled;
	}

	isReportingEnabled(): boolean {
		return this.enableReporting;
	}

	getSessionFilePath(): string {
		return this.sessionWriter.getFilePath();
	}

	getSessionEvidence(): Evidence[] {
		return this.sessionEvidence;
	}

	/**
	 * #3643: the first time the history reaches the two-stage checkpoint line
	 * (65 percent) of the 32768 fallback, or when the turn's token budget needs it
	 * (atTurnStart, #4986: the first tool call is about to be counted), read
	 * the Ollama server's real context window once and resize both compactors to it, so a long document is not
	 * summarised away while the model still has room. Skipped when the
	 * compactor was replaced after construction. Unreadable: keep the fallback.
	 */
	private async readServerContextWindow(atTurnStart = false): Promise<void> {
		const pending = this.serverContextWindow;
		if (!pending) return;
		if (this.compaction !== pending.engine) {
			this.serverContextWindow = null;
			return;
		}
		// The turn-start call (#4986) reads at once; the end-of-turn call waits for 65 percent.
		if (!atTurnStart) {
			const used = estimateMessageTokens(this.messageHistory);
			if (used < this.compactionContextWindow * 0.65) return;
		}
		this.serverContextWindow = null;
		const window = await this.contextWindowLookup({
			baseUrl: pending.baseUrl,
			model: pending.model,
		}).catch(() => null);
		if (!window) {
			console.error(
				`  [COMPRESSION] could not read the context window for ${pending.model}; using ${this.compactionContextWindow}`,
			);
			return;
		}
		this.compaction = new ProactiveCompression({ contextWindow: window });
		this.compactionContextWindow = window;
		this.contextWindowFromEndpoint = true;
	}

	/**
	 * #5035: this tab's own context window, pushed in by the host. `override` is
	 * what the owner set in Settings and beats `detected`, which is what the
	 * provider's own models list answered. Both compactors are resized to the
	 * winner; null for both keeps whatever the agent already had. The turn token
	 * budget treats a pushed window like one the endpoint reported.
	 */
	setContextWindow(window: { detected?: number | null; override?: number | null }): void {
		const ok = (n: number | null | undefined): n is number =>
			typeof n === "number" && Number.isFinite(n) && n >= 1;
		if (window.detected !== undefined) {
			this.detectedContextWindow = ok(window.detected) ? Math.floor(window.detected) : null;
		}
		if (window.override !== undefined) {
			this.overrideContextWindow = ok(window.override) ? Math.floor(window.override) : null;
		}
		const pushed = this.overrideContextWindow ?? this.detectedContextWindow;
		const next = pushed ?? this.baseContextWindow;
		if (next === this.compactionContextWindow) return;
		this.serverContextWindow = null;
		this.compaction = new ProactiveCompression({ contextWindow: next });
		this.compactionContextWindow = next;
		this.contextWindowFromEndpoint = pushed !== null;
	}

	/** The window compaction uses for this tab right now. */
	getContextWindow(): number {
		return this.compactionContextWindow;
	}

	/**
	 * The one compaction path (Pi parity E5): both the native and the text-tool
	 * turn end here. ProactiveCompression decides and rewrites the history; a
	 * summary is recorded in the session store as a compaction entry, so the
	 * original messages stay in the file and undo works.
	 */
	private async compactIfNeeded(providerConfig: ProviderConfig): Promise<void> {
		try {
			// A headless run has no host saving its session: it keeps its own file.
			if (
				!this.compactionRecorder &&
				this.config.headless &&
				this.compaction.shouldCompact(this.messageHistory)
			) {
				this.attachCompactionStore(
					SessionStore.create({
						id: this.sessionId,
						cwd: this.config.workingDirectory || process.cwd(),
						model: this.config.model,
						provider: this.config.runtime,
					}),
				);
			}
			this.compactionRecorder?.store.noteSyncedNotes(this.importedNotes.confined);
			const pass = await compactHistory({
				engine: this.compaction,
				history: this.messageHistory,
				model: createModel(providerConfig),
				recorder: this.compactionRecorder,
			});
			if (!pass) return;
			this.compactionUndo.remember(this.messageHistory, pass.entryId, pass.messages.length);
			this.messageHistory = pass.messages;
			const r = pass.result;
			console.log(
				`  [COMPRESSION:${r.stage}] ${r.messagesRemoved} messages compressed, ${r.tokensBefore} -> ${r.tokensAfter} tokens`,
			);
			this.events.onCompaction?.(r);
		} catch (err) {
			console.error("  [COMPRESSION] Failed:", (err as Error).message);
		}
	}

	/**
	 * Compact now, because the person asked (/compact, #4958): the same summary
	 * pass as the automatic one, whatever the window holds. Null when nothing is
	 * older than the kept tail. Fires onCompaction like the automatic path, so
	 * the chat row and the context meter react the same way.
	 */
	async compactNow(): Promise<ProactiveResult | null> {
		const held = await this.mayGoTo(this.sessionTarget());
		if (held) throw new Error(held);
		const providerConfig: ProviderConfig = {
			name: this.config.runtime as ProviderName,
			model: this.config.model,
			apiKey: this.config.apiKey,
			// The base URL for the SHAPE this provider speaks, not the OpenAI one by default. An
			// /anthropic base was being handed to createModel as an OpenAI base, and the OpenAI path
			// appended /chat/completions to it - 404 with a correct key, model and endpoint
			// (MINIMAX-404.md). wireShapeFor is the one place that decides.
			baseURL: this.config.baseUrl
				? openAiBaseForShape(this.config.baseUrl, this.config.runtime as string)
				: undefined,
		};
		this.compactionRecorder?.store.noteSyncedNotes(this.importedNotes.confined);
		const pass = await compactHistoryNow({
			engine: this.compaction,
			history: this.messageHistory,
			model: createModel(providerConfig),
			recorder: this.compactionRecorder,
		});
		if (!pass) return null;
		this.compactionUndo.remember(this.messageHistory, pass.entryId, pass.messages.length);
		this.messageHistory = pass.messages;
		this.events.onCompaction?.(pass.result);
		return pass.result;
	}

	/**
	 * Put the history back as it was before the latest compaction (/compact undo),
	 * keeping every turn added since: the conversation does not rewind, only the
	 * summary is swapped for the messages it replaced. One level, in memory.
	 * Returns the restored size in tokens, or null when there is nothing to undo.
	 */
	undoCompaction(): { tokens: number } | null {
		const back = this.compactionUndo.take(this.messageHistory);
		if (!back) return null;
		this.messageHistory = back.messages;
		try {
			if (back.entryId) this.compactionRecorder?.store.undoCompaction(back.entryId);
		} catch {
			// The file's record is a courtesy; the in-memory history is what the next turn reads.
		}
		return { tokens: estimateMessageTokens(back.messages) };
	}

	/** Record this agent's compactions in `store` (a host that owns the session file). */
	attachCompactionStore(store: SessionStore | null): void {
		this.compactionRecorder = store ? new CompactionRecorder(store) : null;
	}

	/** Tell the UI a different model serves this turn (#3102). A listener
	 *  that throws must never change which model runs, so it is contained. */
	/**
	 * The failover for this turn. Flag off: a fresh one per turn, as before. Flag
	 * on: one per session so the affinity map survives between turns, with last
	 * turn's down marks cleared so the preferred backend is tried again.
	 */
	private turnFailover(): ModelFailover {
		if (!this.affinityFailover) {
			const fresh = new ModelFailover(undefined, {
				hasCredentials: (p) => getProviderManager().hasCredentials(p),
			});
			if (!fresh.affinityEnabled) return fresh;
			this.affinityFailover = fresh;
		}
		for (const e of this.affinityDown.splice(0)) this.affinityFailover.markUp(e.model, e.provider);
		return this.affinityFailover;
	}

	/** A mid-turn failover moved the turn to another model: tell the UI (#4363). Reason unset = it did not answer. */
	private announceFailover(asked: FailoverEntry, next: FailoverEntry): void {
		if (asked.model === next.model && asked.provider === next.provider) return;
		this.emitModelRouted(asked.model, next.model, next.provider);
	}

	private emitRetry(e: AgentRetryEvent): void {
		try {
			this.events.onRetry?.(e);
		} catch {
			// Display only.
		}
	}

	private emitGuard(e: AgentGuardEvent): void {
		try {
			this.events.onGuard?.(e);
		} catch {
			// Display only.
		}
	}

	private emitModelRouted(
		requested: string,
		used: string,
		provider: string,
		reason?: "capability" | "missing",
	): void {
		try {
			this.events.onModelRouted?.({ requested, used, provider, reason });
		} catch {
			// Display only.
		}
	}

	private getLanguageInstruction(): string {
		try {
			const { getLanguageManager } = require("../i18n/index.js");
			return getLanguageManager().getLanguageInstruction();
		} catch {
			return "";
		}
	}

	// ── Infinite Mode ─────────────────────────────────────────────────

	/**
	 * Enable infinite/autonomous execution mode.
	 * The agent will loop until the task is complete, recovering from errors automatically.
	 */
	enableInfiniteMode(
		task: string,
		config?: { maxIterations?: number; maxTimeMs?: number },
	): InfiniteRunner {
		this.infiniteModeActive = true;
		this.infiniteRunner = createInfiniteRunner(task, {
			maxIterations: config?.maxIterations ?? 100,
			maxTimeMs: config?.maxTimeMs ?? 30 * 60 * 1000,
			model: this.config.model,
			workingDirectory: this.config.workingDirectory || process.cwd(),
		});
		this.heartbeat.updateContext({ currentTask: `[INFINITE] ${task}` });
		console.log(`[8gent] Infinite mode enabled for task: ${task}`);
		return this.infiniteRunner;
	}

	/**
	 * Disable infinite mode
	 */
	disableInfiniteMode(): void {
		this.infiniteModeActive = false;
		if (this.infiniteRunner) {
			this.infiniteRunner.abort();
			this.infiniteRunner = null;
		}
		this.heartbeat.updateContext({ currentTask: "Infinite mode disabled" });
		console.log("[8gent] Infinite mode disabled");
	}

	/** The chat is over (#220). */
	stopInfiniteLoops(): void {
		this.executor.stopInfiniteLoops();
	}

	isInfiniteModeActive(): boolean {
		return this.infiniteModeActive;
	}

	getOnboardingManager(): OnboardingManager {
		return this.onboarding;
	}

	getHeartbeat(): HeartbeatAgents {
		return this.heartbeat;
	}

	// ── Config Helpers ──────────────────────────────────────────────

	/**
	 * Read the syncToConvex flag from .8gent/config.json.
	 * Returns true by default if the db section exists, false if config is missing.
	 */
	private _readSyncToConvex(): boolean {
		try {
			const fs = require("node:fs");
			const path = require("node:path");
			const cwd = this.config.workingDirectory || process.cwd();
			const configPath = path.join(cwd, ".8gent", "config.json");
			const raw = fs.readFileSync(configPath, "utf-8");
			const config = JSON.parse(raw);
			// Check explicit syncToConvex flag first, then fall back to db.offlineMode
			if (typeof config.syncToConvex === "boolean") return config.syncToConvex;
			if (config.db?.offlineMode === false) return true;
			return false;
		} catch {
			return false; // No config = no sync
		}
	}

	/**
	 * Time-travel interval policy (#2757): count executed tool calls and cut
	 * a content-addressed checkpoint every EIGHT_CHECKPOINT_EVERY calls
	 * (default 8, 0 disables). Deduped blobs make repeat saves near-free.
	 * Never throws into the agent loop: a failed checkpoint is logged and
	 * the turn continues.
	 */
	private recordToolCallsForTimeTravel(count: number): void {
		const every = checkpointEveryFromEnv();
		if (every === 0) return;
		this.timeTravelToolCallsSinceCheckpoint += count;
		this.timeTravelTotalToolCalls += count;
		if (this.timeTravelToolCallsSinceCheckpoint < every) return;
		this.timeTravelToolCallsSinceCheckpoint = 0;
		try {
			if (!this.timeTravelStore) this.timeTravelStore = new TimeTravelStore();
			const meta = this.timeTravelStore.save(this.sessionId, this.getMessageHistory(), {
				reason: "interval",
				toolCallCount: this.timeTravelTotalToolCalls,
				readSyncedNotes: this.importedNotes.held,
				staysHere: this.importedNotes.staysHere,
			});
			console.log(
				`  [TIME_TRAVEL] checkpoint ${meta.id} at ${meta.toolCallCount} tool calls (${meta.newBlobs} new blobs)`,
			);
		} catch (err) {
			console.error("  [TIME_TRAVEL] checkpoint failed:", (err as Error).message);
		}
	}

	/** Time-travel store for this session (rewind/fork verbs build on this). */
	getTimeTravelStore(): TimeTravelStore {
		if (!this.timeTravelStore) this.timeTravelStore = new TimeTravelStore();
		return this.timeTravelStore;
	}

	/** The session id this agent's time-travel checkpoints are stored under. */
	getTimeTravelSessionId(): string {
		return this.sessionId;
	}

	/** All time-travel checkpoints for this agent's session, oldest first. */
	listTimeTravelCheckpoints(): CheckpointMeta[] {
		return this.getTimeTravelStore().list(this.sessionId);
	}

	/**
	 * Time-travel rewind verb (#2757, step 2). Goes back `steps` checkpoints
	 * from the latest (steps=0 restores the latest checkpoint itself) and
	 * replaces the live message history with that state. Returns the restored
	 * checkpoint, or null when the session has no checkpoint that far back.
	 */
	rewindTimeTravel(steps = 1): RestoredCheckpoint | null {
		const restored = this.getTimeTravelStore().rewind(this.sessionId, steps);
		if (!restored) return null;
		if (restored.meta.staysHere) this.importedNotes.stayHere();
		this.restoreFromCheckpoint(restored.messages, checkpointReadNotes(restored.meta));
		console.log(
			`  [TIME_TRAVEL] rewound ${steps} step(s) to checkpoint ${restored.meta.id} (${restored.meta.messageCount} messages)`,
		);
		return restored;
	}

	/**
	 * Time-travel fork verb (#2757, step 2). Starts this agent's lineage from
	 * a checkpoint of another session (zero blobs copied - content-addressed)
	 * and restores that state into the live message history. The two sessions
	 * then diverge independently: explore two fixes from the same state.
	 */
	adoptTimeTravelFork(
		sourceSessionId: string,
		checkpointId: string,
		/** What a checkpoint saved before `staysHere` existed counts as (#141). */
		unknownStaysHere = false,
	): RestoredCheckpoint {
		const store = this.getTimeTravelStore();
		const meta = store.fork(sourceSessionId, checkpointId, this.sessionId);
		const { messages } = store.load(this.sessionId, meta.id);
		if (meta.staysHere ?? unknownStaysHere) this.importedNotes.stayHere();
		this.restoreFromCheckpoint(messages, checkpointReadNotes(meta));
		console.log(
			`  [TIME_TRAVEL] forked from ${sourceSessionId}/${checkpointId} into ${this.sessionId} (${messages.length} messages)`,
		);
		return { meta, messages };
	}

	/** This session's packed tool outputs, saved under ~/.8gent/sessions/<session id> (#3477). */
	private observationStore(): ObservationStore {
		this.observations ??= new ObservationStore(
			path.join(resolveHome(), ".8gent", "sessions", this.sessionId),
		);
		return this.observations;
	}

	/**
	 * Crash resume (#3653): run one tool outside a model turn, through the
	 * same executor (permissions, secret scrub) as a normal call. The caller
	 * only uses it for tools whose replay class is "replay".
	 */
	async runToolForResume(toolName: string, args: Record<string, unknown>): Promise<string> {
		// The same gate as a model's call: mode, PreToolUse, then (G1) extensions.
		const refusal = await this.refuseToolCall(toolName, args);
		if (refusal) return refusal;
		// Outside a model turn, so it joins this session's read scope here (#4901).
		return runInReadScope(this.readScope, () => this.executor.execute(toolName, args));
	}

	/** Crash resume (#3653): add a harness note the model sees next turn. */
	addHarnessNote(body: string): void {
		this.messageHistory.push({ role: "user", content: harnessNote(body) });
	}

	/**
	 * Restore conversation from a checkpoint.
	 * Injects historical messages into the agent context.
	 * `readSyncedNotes`: what the saved conversation says (#148). A caller that does not know gets
	 * the safe answer: it did, if notes were ever synced on this computer.
	 */
	restoreFromCheckpoint(
		messages: Array<{ role: string; content: string }>,
		readSyncedNotes = messages.length > 0 && couldHaveReadSyncedNotes(),
	): void {
		if (readSyncedNotes) this.importedNotes.held = true;
		// Keep the system prompt, replace conversation history
		// Only a system message is kept: the first entry of a used agent is a user turn.
		const systemMsg = this.messageHistory.find((m) => m.role === "system");
		this.messageHistory = systemMsg ? [systemMsg] : [];

		for (const msg of messages) {
			if (msg.role !== "system") {
				this.messageHistory.push(msg);
			}
		}
	}

	/**
	 * Get the session sync manager (for checkpoint/resume operations).
	 */
	getSessionSync(): SessionSyncManager {
		return this.sessionSync;
	}

	/**
	 * Get current message history (for checkpointing).
	 */
	getRanCommands(): readonly string[] {
		return this.ranCommands;
	}

	getMessageHistory(): Array<{ role: string; content: string }> {
		return [...this.messageHistory];
	}

	/**
	 * Replace the newest assistant message's text, only when it is still
	 * `expectedOriginal`, the reply the caller's turn produced. Heard-only voice
	 * memory (#3428) uses it so a cut-off spoken reply keeps only what was
	 * played. Returns false, changing nothing, on no match or no assistant message.
	 */
	amendLastAssistantMessage(content: string, expectedOriginal: string): boolean {
		for (let i = this.messageHistory.length - 1; i >= 0; i--) {
			const msg = this.messageHistory[i];
			if (msg?.role === "assistant") {
				if (msg.content !== expectedOriginal) return false;
				this.messageHistory[i] = { ...msg, content };
				return true;
			}
		}
		return false;
	}

	/**
	 * Get the orchestrator bus for multi-agent coordination.
	 */
	getOrchestratorBus(): OrchestratorBus {
		return this.orchestratorBus;
	}

	async cleanup(): Promise<void> {
		this.affinityFailover?.forgetSession(this.sessionId);
		removeSessionScratch(this.sessionScratchDir);
		// Inspect-only (#4779): nothing was started, so nothing to stop or record.
		if (this.config.inspectOnly) return;
		// The record first: the awaits below can be cut short by a hard exit at quit.
		try {
			// One friction line, ahead of session_end so session_end stays the last line (#4511).
			if (!this.frictionWritten) {
				this.frictionWritten = true;
				this.sessionWriter.writeFriction(this.friction.record());
			}
			this.sessionWriter.writeSessionEnd("user_exit", null, readCardsShown(this.readScope));
		} catch {
			// Session writer may already be closed
		}

		// Flush and end Convex session sync
		await this.sessionSync.endSession().catch(() => {});
		// Stop kernel pipeline
		await this.kernel.stop().catch(() => {});
		// Shutdown orchestrator bus and all sub-agents
		await this.orchestratorBus.shutdown().catch(() => {});
		// Stop heartbeat agents
		this.heartbeat.stop();

		// Stop Telegram bot if running
		const telegramBot = getActiveTelegramBot();
		if (telegramBot) {
			telegramBot.stop();
		}

		// Abort infinite mode if active
		this.stopInfiniteLoops();
		if (this.infiniteRunner) {
			this.infiniteRunner.abort();
			this.infiniteRunner = null;
		}

		// Write session to Knowledge Graph (fire-and-forget, best-effort)
		const allModified = [
			...this.sessionWriter.getFilesCreated(),
			...this.sessionWriter.getFilesModified(),
		];
		// Every later chat in this folder gets the summary in its prompt, whatever its model (#148).
		if (!this.importedNotes.noCopies)
			writeSessionToKG({
				sessionId: this.sessionId,
				summary: generateSessionSummary(this.messageHistory, allModified),
				cwd: this.config.workingDirectory || process.cwd(),
				filesCreated: this.sessionWriter.getFilesCreated(),
				filesModified: this.sessionWriter.getFilesModified(),
				durationMs: Date.now() - this.sessionStartTime,
				branch: null,
			}).catch(() => {});

		const manager = getLSPManager();
		await manager.stopAll();
	}

	/**
	 * Pre-Tool Router (issue #2471) — model-agnostic deterministic routing.
	 *
	 * Classifies the user's request and, if confidence > 0.6, runs the
	 * implied retrieval through the existing tool dispatch path so the
	 * SecretScanner (and Wave 2 Cache + ArtifactStore wrappers) apply.
	 * The result is injected as a harness note before the LLM turn (#3260).
	 *
	 * Failures are swallowed: routing is a best-effort optimisation, not
	 * a hard dependency of the agent loop.
	 */
	private async tryRunPreToolRouter(userMessage: string): Promise<void> {
		// A no-tool scope (classroom) never pre-fetches: that would run a tool on untrusted text.
		if (isNoToolScope(this.config.agentScope)) return;
		const cwd = this.config.workingDirectory || process.cwd();
		let decision: RouterDecision;
		try {
			decision = this.preToolRouter.classify(userMessage, { cwd });
		} catch {
			return;
		}
		if (decision.strategy === "none" || decision.confidence <= 0.6) return;

		const dispatch = mapStrategyToTool(decision);
		if (!dispatch || (await this.refuseToolCall(dispatch.tool, dispatch.args))) return;

		try {
			const result = await this.executor.execute(dispatch.tool, dispatch.args);
			if (!result || result.length === 0) return;
			this.messageHistory.push({
				role: "user",
				content: harnessNote(formatPreFetchedContext(decision, result)),
			});
		} catch {
			// Silent: pre-fetch is best-effort.
		}
	}
}

/**
 * Map a router decision to a tool name + args understood by ToolExecutor.
 * Centralised here so the strategy taxonomy stays in pre-tool-router.ts and
 * the dispatch concerns stay in agent.ts.
 */
function mapStrategyToTool(
	decision: RouterDecision,
): { tool: string; args: Record<string, unknown> } | null {
	switch (decision.strategy) {
		case "ast": {
			const symbol = String(decision.args.symbol ?? "");
			if (!symbol) return null;
			return { tool: "search_symbols", args: { query: symbol } };
		}
		case "grep": {
			const pattern = String(decision.args.pattern ?? "");
			if (!pattern) return null;
			// Quote the pattern; rely on rg if present, else grep -RIn.
			const safe = pattern.replace(/(["\\$`])/g, "\\$1");
			const cmd = `command -v rg >/dev/null 2>&1 && rg -n --no-heading "${safe}" || grep -RInE "${safe}" .`;
			return { tool: "run_command", args: { command: cmd } };
		}
		case "glob": {
			const pattern = String(decision.args.pattern ?? "");
			if (!pattern) return null;
			return { tool: "list_files", args: { pattern } };
		}
		case "vector": {
			const query = String(decision.args.query ?? "");
			if (!query) return null;
			return { tool: "recall", args: { query } };
		}
		case "fileread": {
			const filePath = String(decision.args.path ?? "");
			if (!filePath) return null;
			return { tool: "read_file", args: { path: filePath } };
		}
		default:
			return null;
	}
}

/**
 * Synchronously load `~/.8gent/settings.json` for use in the Agent constructor.
 *
 * The sibling Settings View PR owns the canonical `loadSettings()` reader.
 * Until that lands, we read the file directly here so the agent stays
 * decoupled from `packages/settings`. Returns `null` on any failure - the
 * caller falls back to the env-var-based detection.
 */
function readSettingsFileSync(): Settings | null {
	try {
		const file = path.join(os.homedir(), ".8gent", "settings.json");
		if (!fs.existsSync(file)) return null;
		const raw = fs.readFileSync(file, "utf8");
		const parsed = JSON.parse(raw) as Settings;
		// Minimal shape check - avoid throwing on partially-written files.
		if (
			parsed &&
			typeof parsed === "object" &&
			parsed.performance &&
			typeof parsed.performance.mode === "string" &&
			typeof parsed.performance.introBanner === "string" &&
			parsed.voice &&
			typeof parsed.voice.silenceThresholdMs === "number"
		) {
			return parsed;
		}
		return null;
	} catch {
		return null;
	}
}

/** "provider/model" of the next usable hop, or "none configured"; read-only, for log lines. */
function nextConfiguredLabel(
	failover: ModelFailover,
	current: FailoverEntry,
	channel: FailoverChannel,
): string {
	const next = failover.nextHop(current.model, current.provider, channel);
	return next ? `${next.provider}/${next.model}` : "none configured";
}

/** How long the warm backend gets to recover before the turn leaves it (cache affinity). */
const AFFINITY_GRACE_MS = 2000;

/** 5xx, connection resets and DNS/socket failures; 4xx and bad requests are not worth a retry. */
function isTransientProviderError(msg: string): boolean {
	return /\b5\d\d\b|ECONN|ETIMEDOUT|ENOTFOUND|EPIPE|fetch failed|socket hang up|network/i.test(msg);
}

/**
 * The failover chain's next entry, or `current` when no allowed provider can
 * serve the model: with hosted providers off (#3710) or an allowlist set,
 * resolve() throws rather than sending the turn to a provider nobody chose.
 */
function tryResolve(
	failover: ModelFailover,
	current: FailoverEntry,
	channel: FailoverChannel,
	sessionId?: string,
): FailoverEntry {
	try {
		return failover.resolve(current.model, channel, sessionId);
	} catch (err) {
		if (err instanceof NoAllowedProviderError || err instanceof NoCredentialedProviderError) {
			return current;
		}
		throw err;
	}
}

/**
 * True when the model runs on this machine: modelOnDevice (a local provider,
 * not a host CLI, an Ollama cloud tag or 8gent with its cloud opt-in, #131)
 * with no base URL, or one on loopback.
 * Decides whether the operator's user-global instructions may be sent (#3236).
 */
export function runsOnBox(runtime: string, baseUrl?: string, model?: string | null): boolean {
	// An explicit base URL is the endpoint actually used and wins over the env (#135).
	return modelOnDevice(runtime, model, process.env, baseUrl);
}

// ── /stack (#4779) ───────────────────────────────────────────────────

export interface StackRow {
	source: string;
	bytes: number;
	tokens: number;
}
export interface StackTool {
	name: string;
	kind: "built-in" | "extension" | "mcp";
	bytes: number;
}
export interface StackReport {
	provider: string;
	model: string;
	permission: string;
	mode: string;
	path: "text-tool" | "native";
	/** Largest first; their sum is totalBytes. */
	rows: StackRow[];
	tools: StackTool[];
	/** Hooks run on this machine and add nothing to the prompt. */
	hooks: number;
	totalBytes: number;
	totalTokens: number;
}

const utf8Bytes = (text: string) => Buffer.byteLength(text, "utf8");

function stackRow(source: string, text: string): StackRow {
	const bytes = utf8Bytes(text);
	return { source, bytes, tokens: Math.ceil(bytes / 4) };
}

function sizeLabel(bytes: number): string {
	return bytes >= 1024 ? `${(bytes / 1024).toFixed(1)}K` : `${bytes}B`;
}

/** The report as plain text, at most `width` columns (a phone is about 60). */
export function formatStackReport(r: StackReport, width = 60): string {
	const line = (left: string, right: string) => {
		const room = Math.max(8, width - right.length - 1);
		const l = left.length > room ? `${left.slice(0, room - 1)}~` : left;
		return `${l.padEnd(room)} ${right}`;
	};
	const cost = (bytes: number, tokens: number) =>
		`${sizeLabel(bytes).padStart(7)} ~${String(tokens).padStart(6)} tok`;
	const out = [
		"8gent stack: what the next turn sends",
		`${r.provider} / ${r.model}`.slice(0, width),
		`${r.path} path, permission ${r.permission}, mode ${r.mode}`.slice(0, width),
		"",
		...r.rows.filter((x) => x.bytes > 0).map((x) => line(x.source, cost(x.bytes, x.tokens))),
		"-".repeat(width),
		line("total", cost(r.totalBytes, r.totalTokens)),
	];
	const top = r.tools.slice(0, 5);
	if (top.length > 0) {
		out.push("", "largest tools:");
		for (const t of top) out.push(line(`  ${t.name}`, cost(t.bytes, Math.ceil(t.bytes / 4))));
	}
	out.push(
		"",
		"skills: listed on demand by use_skill, 0B per turn".slice(0, width),
		`hooks: ${r.hooks}, run locally, 0B per turn`.slice(0, width),
		"not shown: your message, and a clarify note if vague".slice(0, width),
		"a greeting alone (hi) is sent with no tools".slice(0, width),
		"tokens ~ bytes/4 (compaction's estimate)".slice(0, width),
	);
	return out.join("\n");
}
