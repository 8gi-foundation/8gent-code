/**
 * 8gent Code - Main App Component
 *
 * Fully animated TUI with:
 * - Gradient headers
 * - Typing animations
 * - Progress indicators
 * - Sound effects
 * - Rainbow borders
 * - Ghost text suggestions (Tab to accept)
 * - Slash commands (/kanban, /predict, /avenues)
 * - Proactive planning engine
 * - Multi-avenue tracking
 */

import { Box, type DOMElement, useApp, useInput, useStdout } from "ink";
import React, { useState, useEffect, useCallback, useRef, useMemo } from "react";
import pkgInfo from "../../../package.json" with { type: "json" };
import {
	type TaskCategory,
	getRouterStats,
	getTaskRouter,
} from "../../../packages/ai/task-router.js";
import { resolveOllamaBaseUrl } from "../../../packages/ai/text-tool-endpoint.js";
import { dropOllamaCloudNames } from "../../../packages/core/ollama-cloud.js";
import { answerFromLine } from "../../../packages/eight/android-setup.js";
import { sanitizeForDisplay } from "../../../packages/eight/changelog-view.js";
import { resolveBaseUrl as ollamaBaseUrl } from "../../../packages/eight/clients/ollama.js";
import { dayBrief, isDayQuestion } from "../../../packages/eight/day-brief.js";
import { killLiveShells } from "../../../packages/eight/live-shells.js";
import { markOpen } from "../../../packages/eight/open-sessions.js";
import { SessionManager } from "../../../packages/eight/session-manager.js";
import { chatMessages } from "../../../packages/eight/session-messages.js";
import {
	type SessionListItem,
	SessionStore,
	type TreeNode,
	listSessions,
	trashSession,
} from "../../../packages/eight/session-store.js";
import { setVisualiserTokenSink } from "../../../packages/eight/visualiser-bridge.js";
import {
	createLlamaRouter,
	createLlamaServer,
	isLlamaServerSelected,
	resolveLlamaServerUrl,
} from "../../../packages/local-model-server/index.js";
import { critiqueResponse } from "../../../packages/orchestration/sequential-pipeline.js";
import { tabVoices } from "../../../packages/tools/speak.js";
import {
	ActivityMonitor,
	clearActivity,
	completeActivity,
	pushActivity,
} from "./components/ActivityMonitor.js";
import { CommandPalette } from "./components/CommandPalette.js";
import { HeaderBar } from "./components/HeaderBar.js";
import { IntroBanner, stopIntroMusic } from "./components/IntroBanner.js";
import { KeysUpTitleRow } from "./components/KeysUpTitleRow.js";
import { SessionPicker } from "./components/SessionPicker.js";
import { SessionTree } from "./components/SessionTree.js";
import { TabBar } from "./components/TabBar.js";
import { ThinkingView } from "./components/ThinkingView.js";
import { pushVisualiserToken } from "./components/ThinkingVisualizer.js";
import { VoiceIndicator } from "./components/VoiceIndicator.js";
import { AgentIndicator } from "./components/agent-panel/AgentIndicator.js";
import { AgentSidebar } from "./components/agent-panel/AgentSidebar.js";
import { SpawnRequestCard } from "./components/agent-panel/SpawnRequestCard.js";
import {
	AnimationList,
	AnimationShowcase,
	type AnimationType,
	isValidAnimation,
} from "./components/animation-showcase.js";
import { BackgroundPanel } from "./components/background-panel.js";
import {
	ADHDModeContext,
	ADHD_MODE_DISABLED_MSG,
	ADHD_MODE_ENABLED_MSG,
	ADHD_MODE_SUGGESTION,
} from "./components/bionic-text.js";
import { CommandInput, slashMenuCompact } from "./components/command-input.js";
import { FixedFrame } from "./components/fixed-frame/FixedFrame.js";
import {
	ImageBadge,
	consumeIfWholeValueIsImagePath,
	useImageInput,
} from "./components/image-input.js";
import { MessageList, StreamingMessage } from "./components/message-list.js";
import {
	AutoMiniKanban,
	AutoPlanKanban,
	AvenueDisplay,
	MiniKanban,
	PlanKanban,
	PredictedSteps,
} from "./components/plan-kanban.js";
import { AppText, Heading, Label, MutedText } from "./components/primitives/AppText.js";
import { Divider } from "./components/primitives/Divider.js";
import { Inline } from "./components/primitives/Inline.js";
import { ShortcutHint } from "./components/primitives/ShortcutHint.js";
import { Spacer } from "./components/primitives/Spacer.js";
import { Stack } from "./components/primitives/Stack.js";
import { ProcessBadge } from "./components/process-panel/ProcessBadge.js";
import { ProcessDetailView } from "./components/process-panel/ProcessDetailView.js";
import { ProcessSidebar } from "./components/process-panel/ProcessSidebar.js";
import {
	ModelSelector,
	type ProviderOption,
	ProviderSelector,
	SelectInput,
	type SelectOption,
} from "./components/select-input.js";
import { playSound, soundManager } from "./components/sound-effects.js";
import { AnimatedStatusVerb } from "./components/status-verb.js";
import type { TaskItem } from "./components/task-card/TaskCardList.js";
import { useAgentOrchestration } from "./hooks/useAgentOrchestration.js";
import { useAutoKanban } from "./hooks/useAutoKanban.js";
import { chatRowBudget, useMeasuredHeight } from "./hooks/useMeasuredHeight.js";
import { resolveSpecForRole, usePerTabAgents } from "./hooks/usePerTabAgents.js";
import { useProcessPanel } from "./hooks/useProcessPanel.js";
import { writeToTerminal } from "./hooks/useTerminal.js";
import { useUpdateCheck } from "./hooks/useUpdateCheck.js";
import { useViewport } from "./hooks/useViewport.js";
import { useVoiceChat } from "./hooks/useVoiceChat.js";
import { useVoiceInput } from "./hooks/useVoiceInput.js";
import { type TabType, takeNameScrubNotice, useWorkspaceTabs } from "./hooks/useWorkspaceTabs.js";
import { type ADHDSoundscape, getADHDAudio } from "./lib/adhd-audio.js";
import {
	autoAttachAllowed,
	daemonHealthUrl,
	hasTypedTurn,
	probeDaemon,
} from "./lib/daemon-autoattach.js";
import {
	DaemonSessionClient,
	LIVE_VIEW_OPEN_NOTICE,
	liveViewUrl,
	openLiveView,
	surfaceLabel,
} from "./lib/daemon-sessions.js";
import {
	composePrompt,
	ensureInstalled,
	getPreset,
	isInstalled,
	listPresetIds,
	resolvePresetBinary,
	runExternalAgent,
} from "./lib/external-agent-runner.js";
import {
	type FirstOutputWait,
	probeModelLoaded,
	startFirstOutputWait,
} from "./lib/first-output-wait.js";
import { GoalClient } from "./lib/goal-client.js";
import { InProcessGoalTransport } from "./lib/in-process-goal-transport.js";
import { markIntroSeen, readSeenVersion, shouldShowIntro } from "./lib/intro-gate.js";
import { useIntroWatchdog } from "./lib/intro-watchdog.js";
import { messageId } from "./lib/message-id.js";
import { motionEnabled } from "./lib/motion.js";
import {
	SETUP_SKIP_HINT,
	SETUP_WELCOME_ID,
	answerFromInput,
	isSetupAnswer,
	placeholderFor,
	providerCheckLine,
	questionForChat,
	settleSetupTranscript,
	setupDoneLine,
} from "./lib/onboarding-chat.js";
import {
	ESC_RETURNS_LINE,
	KEYBOARD_VIEWS,
	mayAutoOpenProviderPicker,
	promptIsLive,
} from "./lib/prompt-focus.js";
import { startProviderHealthPolling } from "./lib/provider-health-schedule.js";
import { probeProviders } from "./lib/provider-health.js";
import { TelegramTab, type TelegramTabHost } from "./lib/telegram-tab.js";
import { isUserThemeId } from "./lib/user-themes.js";
import { createWaitNoticeGate } from "./lib/wait-notice.js";
import {
	type ThemeChoice,
	applyDesignSystem,
	reloadUserThemes,
	saveThemeChoice,
	t,
	themeChoices,
	themeStatus,
	userThemeProblems,
} from "./theme.js";
import { findDesignSystem } from "./theme/design-systems.js";

/** How setup names the local engines it checks. */
const SETUP_PROVIDER_NAMES: Record<string, string> = {
	ollama: "Ollama",
	lmstudio: "LM Studio",
	apfel: "apfel (Apple Foundation Model)",
};
import { findPlanFile } from "../../../packages/ai/plan-file.js";
import { safeBunFlags } from "../../../packages/core/bun-flags.js";
import {
	autoSwitchTarget,
	hostedKeyedProviders,
	persistProviderChoice,
} from "../../../packages/eight/auto-provider.js";
import { runBugCommand } from "../../../packages/eight/bug-command.js";
import { safeSpawn } from "../../../packages/eight/safe-spawn.js";
import { noticeMayReach, openAndAnnounce } from "../../../packages/eight/term-session-list.js";
import { openOwnedSession } from "../../../packages/eight/term-tools.js";
import {
	dotenvKeyIsAllowed,
	onRunCommandUnsandboxed,
	projectDotenvCandidates,
	runCommandSandboxStatus,
	sandboxFooterReason,
} from "../../../packages/permissions/run-command-sandbox.js";
import {
	setSystemOneNoticeSink,
	startSystemOneWarmup,
	systemOneJudgeWarm,
} from "../../../packages/permissions/system-one-gate.js";
import { ModelFailover } from "../../../packages/providers/failover.js";
import { getProviderManager } from "../../../packages/providers/index.js";
import type { ThinkingLevel } from "../../../packages/providers/thinking-level.js";
import { setKeyOwner } from "../../../packages/secrets/key-vault.js";
import {
	SECRET_NAME_REFUSAL,
	getVoiceForRole,
	loadSettings as loadAppSettings,
	looksLikeSecret,
} from "../../../packages/settings/index.js";
import { getTaskManager } from "../../../packages/tasks/index.js";
// Cross-workspace import of a package's public entrypoint (packages/*/index.ts).
// These are the canonical surface for inter-package use; deep imports would
// bypass each package's documented API. Suppressed by design.
// react-doctor-disable-next-line react-doctor/no-barrel-import
import {
	checkNodePty,
	isTmuxAvailable,
	ptyFixLine,
	resolveTermCommand,
	spawnInWindow,
} from "../../../packages/terminal-tab/index.js";
import { ActivityRail } from "./components/ActivityRail.js";
import { BottomBar } from "./components/BottomBar.js";
import { djHasTrack, setDjDeckOpen } from "./components/DjDeck.js";
import { InlineApprovalPrompt } from "./components/InlineApprovalPrompt.js";
import { LiveFocalStrip, LiveFocalStripWithGoal } from "./components/LiveFocalStrip.js";
import { MessageBubbleStrip } from "./components/MessageBubbleStrip.js";
import { MessageViewer } from "./components/MessageViewer.js";
import { PlanEmpty, PlanPanel, planColumnOpen, usePlanPref } from "./components/PlanPanel.js";
import { PlanRail, useManagerTasks } from "./components/PlanRail.js";
import type { JudgeState } from "./components/StatusFooter.js";
import { isApprovalKeyClaimed, useApprovalCard } from "./hooks/useApprovalCard.js";
import { useBodyParts } from "./hooks/useBodyParts.js";
import { gitView, useGitSync } from "./hooks/useGitSync.js";
import {
	type OrchestrationAgentSnapshot,
	deriveActiveTasks,
	deriveAgents,
	deriveProviders,
	deriveTools,
	fallbackFromChain,
	planStepsFromText,
	routeSnapshot,
} from "./lib/activity-rail-derivation.js";
import * as bgPool from "./lib/background-pool.js";
import {
	BANG_ID_PREFIX,
	BANG_USAGE,
	type BangRun,
	MODE_USAGE,
	bangChatLine,
	bangContextBlock,
	bangRunningLine,
	killBangsOnExit,
	parseBang,
	parseModeArgs,
	planModeRefusal,
	sendRefusal,
	startBang,
	withShellContext,
	withoutBangLines,
} from "./lib/bang-command.js";
import { detectBuildIntent } from "./lib/build-intent.js";
import { chatColumnWidth } from "./lib/chat-layout.js";
import { chromeTier } from "./lib/chrome-tier.js";
import { clearSelection, onCopied } from "./lib/click-targets.js";
import {
	COMPACT_NOTHING,
	COMPACT_USAGE,
	type CompactionNote,
	UNDO_NOTHING,
	compactReport,
	undoReport,
} from "./lib/compaction-view.js";
import { runConsultCommand } from "./lib/consult-command.js";
import { classifyContext, formatContextReport } from "./lib/context-view.js";
import { SessionChanges } from "./lib/session-changes.js";
import {
	type ContextWindow,
	UNKNOWN_WINDOW,
	contextMeter,
	stepContextUsed,
} from "./lib/context-window.js";
import { copyReply, copyText, lastAnswer } from "./lib/copy-answer.js";
import {
	type Notice,
	errorNotice,
	guardNoticeOf,
	noticeText,
	retryNoticeOf,
} from "./lib/error-row.js";
import { showStepsWhileWorking } from "./lib/folded-trace.js";
import {
	formatSessionTime,
	formatTokens,
	hudContextTokens,
	msUntilSessionTimeChanges,
} from "./lib/format.js";
import { openInHerdrPane } from "./lib/herdr-open.js";
import { altDigitKeys, formatHotkeyRows, formatHotkeys } from "./lib/keybindings.js";
import { computeProcessSidebarWidth, tuiChatContentWidth } from "./lib/layout-breakpoints.js";
import { probeLocalEndpoints } from "./lib/local-probe.js";
import { narratePlan, narrateStep, narrateToolEnd, narrateToolStart } from "./lib/narrator.js";
import { guidanceText, providerKeyStatus, unreachableLine } from "./lib/no-provider-guidance.js";
import {
	type PlanFileTally,
	type PlanStep,
	applyPlanUpdate,
	holdOpenBoxes,
	mergePlanText,
	planFileTally,
	replyPlan,
	settlePlan,
} from "./lib/plan-state.js";
import { buildResumeCommand } from "./lib/program-resume-command.js";
import { createProgramResumeReporter } from "./lib/program-resume.js";
import {
	createProgramStatusEmitter,
	deriveProgramState,
	installProgramStatusCleanup,
} from "./lib/program-status.js";
import { expandPromptSlashCommand } from "./lib/prompt-slash.js";
import { orderProviders, statusFirstLine } from "./lib/provider-order.js";
import {
	PROBE_TIMEOUT_MS,
	READINESS_RETRY_MS,
	createReadinessCache,
	localProviderEndpoints,
	shouldGateOnReadiness,
	waitForTabAgent,
	withTimeout,
} from "./lib/provider-readiness.js";
import {
	buildProviderOptions,
	emptyModelIsFinal,
	keyRejectedNotice,
	listBelongsToProvider,
	listModelsWithReason,
	loadModelListWithin,
	modelAfterProviderSwitch,
	modelListFailureNotice,
	registryKeyNotice,
} from "./lib/provider-truth.js";
import { quitNow } from "./lib/quit.js";
import {
	type TurnError,
	buildResultFor,
	deriveReadiness,
	readinessBuildKey,
	turnEndFacts,
} from "./lib/readiness.js";
import { describeScope, nextModel, resolveScope } from "./lib/scoped-models.js";
import {
	flushSession,
	initSessionLogger,
	logError,
	logMessage,
	logStep,
	logStepStart,
	logTabSwitch,
	logToolEnd,
	logToolStart,
} from "./lib/session-logger.js";
import { expandSkillSlashCommand } from "./lib/skill-slash.js";
import {
	NARROW_HELP_COLUMNS,
	type SlashCommand,
	builtInCommandsCoreFirst,
	formatSlashHelp,
	isAndroidEnv,
} from "./lib/slash-commands.js";
import { getSkillSummary, getSlashRegistry } from "./lib/slash-registry.js";
import { STEERING_LINE, liveSteerLines } from "./lib/steer-line.js";
import { programResumeToken } from "./lib/strip-program-resume-token.js";
import { effectiveWindow, loadOverrides, saveOverride } from "./lib/tab-context-window.js";
import { approvalTab, nextUnread } from "./lib/tab-lamps.js";
import { resolveTabWindow } from "./lib/tab-window-resolve.js";
import { detectTermPresetIntent } from "./lib/term-intent.js";
import { copiedNotice, notCopiedNotice } from "./lib/text-selection.js";
import { truncate } from "./lib/text.js";
import {
	THINKING_USAGE,
	type ThinkingChoice,
	describeThinking,
	nextThinkingChoice,
	parseThinkingChoice,
	sessionThinkingLevel,
	visibleMessages,
} from "./lib/thinking.js";
import { outCommand, toggleLatestOutput } from "./lib/tool-output-state.js";
import { type ToolTrailEntry, toTrailEntry } from "./lib/tool-trail.js";
import { turnEndedInError } from "./lib/turn-outcome.js";
import { refreshSlashNames, voiceTranscriptText } from "./lib/voice-transcript.js";
import { BTWView } from "./screens/BTWView.js";
import { ControlView } from "./screens/ControlView.js";
import { type ConversationEntry, HistoryScreen } from "./screens/HistoryScreen.js";
import { IdeasView } from "./screens/IdeasView.js";
import { KeyVaultScreen } from "./screens/KeyVaultScreen.js";
import { MusicPlayerView } from "./screens/MusicPlayerView.js";
import { NarratorView } from "./screens/NarratorView.js";
import { NotesView } from "./screens/NotesView.js";
import { OnboardingScreen } from "./screens/OnboardingScreen.js";
import { ProjectsView } from "./screens/ProjectsView.js";
import { QuestionsView } from "./screens/QuestionsView.js";
import { SettingsView } from "./screens/SettingsView.js";
import { TerminalView } from "./screens/TerminalView.js";
import { WindowTerminalView } from "./screens/WindowTerminalView.js";

// The rail's fallback row, per configured route. The chain is read the way
// the agent reads it (a fresh ModelFailover per route, so ~/.8gent/failover.json
// wins over the built-ins), once per provider/model rather than every render.
const railFallbackCache = new Map<string, { name: string } | null>();
function railFallback(provider: string, model: string): { name: string } | null {
	const key = `${provider}::${model}`;
	if (!railFallbackCache.has(key)) {
		let hop: { name: string } | null = null;
		try {
			hop = fallbackFromChain(new ModelFailover(), provider, model);
		} catch {
			// An unreadable chain means no known fallback, so no row.
		}
		railFallbackCache.set(key, hop);
	}
	return railFallbackCache.get(key) ?? null;
}

// Import auth + DB systems (lazy, non-blocking)
let authManager: any = null;
let convexClient: any = null;

async function initAuthSystem() {
	try {
		const { getAuthManager, initAuth } = await import("../../../packages/auth/index.js");
		const state = await initAuth();
		authManager = getAuthManager();

		// If authenticated, wire up Convex
		if (state.state === "authenticated") {
			try {
				const { getConvexClient } = await import("../../../packages/db/client.js");
				convexClient = getConvexClient();
				convexClient.setAuth(async () => authManager?.getAccessToken?.() ?? null);
			} catch {}
		}

		return state;
	} catch {
		// Auth packages not available — anonymous mode
		return { state: "anonymous" as const };
	}
}

import { isLocalProvider } from "../../../packages/eight/registry.js";
import { LOCAL_PROVIDERS } from "../../../packages/permissions/command-policy";
// The process-wide infinite flag (CLI --infinite) seeds each tab's starting mode.
import { getPermissionManager, isInfiniteMode } from "../../../packages/permissions/index.js";
import {
	type PermissionMode,
	type PermissionModeHolder,
	createPermissionHolder,
	nextPermissionMode,
	permissionModeLabel,
	setHolderMode,
	systemOneEnvFor,
} from "../../../packages/permissions/permission-mode.js";
import { runAllowReadCommand } from "../../../packages/permissions/read-allow.js";
import {
	UNREADABLE_DENIALS_NOTICE,
	denialNotice,
	resumeLaunchMode,
	resumeReturnQuestion,
} from "../../../packages/permissions/resume-safety.js";
import {
	parseYoloArgs,
	readYoloChoice,
	writeYoloChoice,
} from "../../../packages/permissions/yolo-pref.js";
import { usePermToast } from "./hooks/usePermToast.js";
import { HERDR_ID_PREFIX, runHerdrCommand } from "./lib/herdr.js";
import {
	type PermView,
	isPermissionCycleKey,
	permSwitchLine,
	permView,
} from "./lib/perm-modes-design.js";

import { formatStackReport } from "../../../packages/eight/agent.js";
// Import the actual Agent for real execution
import { sessionApiKey } from "../../../packages/eight/failover-provider-config.js";
import { Agent } from "../../../packages/eight/index.js";
import type {
	AgentEventCallbacks,
	AgentEvidenceEvent,
	AgentEvidenceSummaryEvent,
	AgentStepEvent,
	AgentToolEndEvent,
	AgentToolStartEvent,
} from "../../../packages/eight/index.js";
import { providerRouteNotice, shouldShowRouteNotice } from "../../../packages/eight/run.js";
import { thinkingStatusLabel } from "../../../packages/eight/thinking-decider.js";
import { isReadOnlyTool } from "../../../packages/eight/tool-registry.js";
import {
	closeTurn,
	continuePrompt,
	cutOffNotice,
	flushText,
	interruptedCalls,
	isCutOffError,
	isDurableEnabled,
	lastTurn,
	noteTurnEnd,
	planResume,
	resolveInterrupted,
	retryPrompt,
	setDurableEnabled,
	setDurableSession,
	wasInterrupted,
} from "../../../packages/specifications/session/durable-ledger.js";
import {
	durableResumeNotice,
	setDurableRoot,
} from "../../../packages/specifications/session/durable-verify.js";

// Load .env file if present
import * as fs from "node:fs";
import * as os from "node:os";
import * as pathMod from "node:path";
import { bootTrace } from "./lib/boot-trace.js";
import {
	HISTORY_USAGE,
	forgetTrashedSession,
	formatHits,
	parseHistoryArgs,
	runHistorySearch,
	withHistoryIndex,
} from "./lib/history-search.js";
import { createFallbackNoticeGate } from "./lib/fallback-notice-once.js";
import {
	type CliTabPin,
	type ModelSpec,
	autoSelectModel,
	canReuseTabAgent,
	checkModelSwitch,
	filterChatCapable,
	isLikelyEmbeddingModelId,
	listsInstalledOllamaModels,
	missingModelNotice,
	normalizeProviderId,
	pickBestChatModel,
	planAgentBuild,
	providerToRuntime,
	savedChoiceIsPinned,
	specForActivatedTab,
	startupModelSeed,
	tabAgentRole,
} from "./lib/model-selection.js";
import { routeOnScreen } from "./lib/model-truth.js";
import { PACKAGE_ROOT, packageBinScript } from "./lib/package-scripts.js";
import { voiceReplyMessage, voiceReplyText } from "./lib/voice-reply.js";

let firstShellTraced = false;

function loadEnvFile() {
	// Check multiple locations: cwd first, then the 8gent repo root
	const candidates = [
		pathMod.join(process.cwd(), ".env"),
		pathMod.resolve(import.meta.dirname, "../../../.env"), // 8gent-code repo root
		// USERPROFILE: Windows shells usually have no HOME, which read .8gent/.env from the cwd.
		pathMod.join(process.env.HOME || process.env.USERPROFILE || "", ".8gent", ".env"), // ~/.8gent/.env
	];
	const projectFiles = new Set(
		[...projectDotenvCandidates(), candidates[0], candidates[1]].map((f) => pathMod.resolve(f)),
	);
	const isProjectEnv = (f: string) => projectFiles.has(pathMod.resolve(f));
	let keyEnvNames: Set<string>;
	try {
		keyEnvNames = new Set(
			getProviderManager()
				.listProviders()
				.map((p) => p.apiKeyEnv)
				.filter(Boolean),
		);
	} catch {
		keyEnvNames = new Set();
	}
	for (const envPath of candidates) {
		try {
			if (fs.existsSync(envPath)) {
				const content = fs.readFileSync(envPath, "utf-8");
				for (const line of content.split("\n")) {
					const trimmed = line.trim();
					if (trimmed && !trimmed.startsWith("#")) {
						// String.indexOf for first-occurrence of a single char in a string,
						// not Array.indexOf membership test — Set conversion does not apply.
						// react-doctor-disable-next-line react-doctor/js-set-map-lookups
						const eqIdx = trimmed.indexOf("=");
						if (eqIdx > 0) {
							const key = trimmed.slice(0, eqIdx).trim();
							const val = trimmed.slice(eqIdx + 1).trim();
							// A project .env (cwd, repo root) is a cloned repo's: only provider
							// key variables are copied, never a proxy, TLS, EIGHT_* or endpoint
							// override (#4622). ~/.8gent/.env is the user's own.
							if (isProjectEnv(envPath) && !dotenvKeyIsAllowed(key, keyEnvNames)) continue;
							if (!process.env[key]) {
								process.env[key] = val;
							}
						}
					}
				}
			}
		} catch {}
	}
}

function loadProviderSettings(): { provider: string; model: string } {
	try {
		const settingsPath = pathMod.join(
			process.env.HOME || process.env.USERPROFILE || "",
			".8gent",
			"providers.json",
		);
		if (fs.existsSync(settingsPath)) {
			const data = JSON.parse(fs.readFileSync(settingsPath, "utf-8"));
			return {
				provider: data.activeProvider || "",
				model: data.activeModel || "",
			};
		}
	} catch {}
	// Leave empty so `detectBestLocalProvider()` runs and picks an actually
	// installed runtime instead of forcing ollama on machines without it.
	return { provider: "", model: "" };
}

/**
 * Probe all local providers at startup and return the best available chat model + provider.
 * Priority: LM Studio → Ollama → Apfel (Apple Intelligence) → empty
 * Embedding-only providers are skipped.
 */
async function detectBestLocalProvider(): Promise<{ provider: string; model: string }> {
	bootTrace("provider-probe-start");
	const result = await detectBestLocalProviderUntraced();
	bootTrace("provider-probe-end", `provider=${result.provider} model=${result.model}`);
	return result;
}

async function detectBestLocalProviderUntraced(): Promise<{ provider: string; model: string }> {
	const isAppleSilicon = process.arch === "arm64" && process.platform === "darwin";
	// With llama-server selected (#3149) Ollama is off: its slot probes llama-server instead.
	const llamaServer = isLlamaServerSelected();
	const urls = [
		// The same host the readiness gate asks (LM_STUDIO_HOST), not a fixed port.
		`${(process.env.LM_STUDIO_HOST || "http://localhost:1234").replace(/\/+$/, "")}/v1/models`,
		// The configured ollama (OLLAMA_BASE_URL / OLLAMA_HOST), not a hardcoded localhost (#3080).
		llamaServer
			? createLlamaServer({ baseUrl: resolveLlamaServerUrl() }).modelsUrl
			: `${resolveOllamaBaseUrl()}/api/tags`,
		// Apfel (Apple Intelligence, macOS 26+, Apple Silicon only): apfel --serve --port 11435
		...(isAppleSilicon ? ["http://localhost:11435/v1/models"] : []),
	];

	// In this process, never a second runtime (#4682): process.execPath is 8gent in a
	// compiled binary (#4671) and node running the TUI bundle on the Node build, and a
	// synchronous child here froze the TUI. Every server is asked at once, each bounded
	// at 2 s, so a down OLLAMA_HOST costs 2 s before the first frame (#3115).
	const answers: any[] = await probeLocalEndpoints(urls);
	function chatModels(data: any, extract: (data: any) => string[]): string[] {
		if (!data) return [];
		try {
			return extract(data)
				.flatMap((s: string) => {
					const trimmed = s.trim();
					return trimmed ? [trimmed] : [];
				})
				.filter((id: string) => !isLikelyEmbeddingModelId(id));
		} catch {
			return [];
		}
	}
	const openAiIds = (d: any) => (d.data || []).map((m: any) => String(m.id ?? ""));

	// The selected llama-server comes first: choosing it is the user's say-so.
	if (llamaServer) {
		const models = chatModels(answers[1], openAiIds);
		if (models.length > 0) return { provider: "llama-server", model: pickBestChatModel(models) };
	}

	// Priority: LM Studio, then Ollama, then Apfel.
	const lmModels = chatModels(answers[0], openAiIds);
	if (lmModels.length > 0) {
		return { provider: "lmstudio", model: pickBestChatModel(lmModels) };
	}
	const ollamaModels = llamaServer
		? []
		: chatModels(answers[1], (d) =>
				// Cloud tags are forwarded to ollama.com: never the startup default.
				dropOllamaCloudNames((d.models || []).map((m: any) => String(m.name ?? ""))),
			);
	if (ollamaModels.length > 0) {
		return { provider: "ollama", model: pickBestChatModel(ollamaModels) };
	}
	const apfelModels = chatModels(answers[2], openAiIds);
	if (apfelModels.length > 0) {
		return { provider: "apfel", model: pickBestChatModel(apfelModels) };
	}

	// No local provider answered. With exactly one hosted key, that provider is the
	// only choice (#4720); its model comes from its live list once the TUI is up.
	const _onlyKeyed = hostedKeyedProviders();
	if (_onlyKeyed.length === 1) return { provider: _onlyKeyed[0], model: "" };

	// Nothing local answered and no hosted key exists. Stay on the local provider with
	// no model: no request goes to any hosted service until the person adds a key or
	// picks one. The readiness gate then shows the first-run message.
	return { provider: "ollama", model: "" };
}

loadEnvFile();
const _savedProviderSettings = loadProviderSettings();
// What was on disk at launch, before auto-detection below fills gaps. Only this is the
// person's choice; a detected default is not (break 10).
const _launchSavedChoice = {
	provider: _savedProviderSettings.provider,
	model: _savedProviderSettings.model,
};
// If no saved provider/model, auto-detect the best available local provider. Awaited
// here, once, so the first frame still knows it; computeCliOverrides reuses the answer.
// A saved HOSTED provider whose key is present wins over the local default, even
// when no model was saved with it (#4720): its live list picks the model.
const _savedHostedWithKey =
	Boolean(_savedProviderSettings.provider) &&
	hostedKeyedProviders().includes(_savedProviderSettings.provider);
const _startupDetected =
	_savedProviderSettings.model || _savedHostedWithKey ? null : await detectBestLocalProvider();
if (_startupDetected?.model) {
	_savedProviderSettings.provider = _startupDetected.provider;
	_savedProviderSettings.model = _startupDetected.model;
} else if (_startupDetected?.provider) {
	// Nothing local answered and exactly one hosted provider has a key: that one, no model yet.
	_savedProviderSettings.provider = _startupDetected.provider;
}

/** Merge saved ~/.8gent/providers.json with optional CLI --provider / --model. */
function computeCliOverrides(
	cliProvider?: string,
	cliModel?: string,
): { provider: string; model: string } {
	const norm = normalizeProviderId(cliProvider);
	const savedP = _savedProviderSettings.provider;
	const savedM = _savedProviderSettings.model;
	const provider = norm ?? savedP;
	const cliModelTrim = cliModel?.trim() ?? "";
	const model = startupModelSeed({
		cliProvider: norm,
		cliModel: cliModelTrim,
		savedProvider: savedP,
		savedModel: savedM,
	});
	// A --provider launch with no usable model is resolved from that provider's live
	// model list once the TUI is up (never a model saved for another provider, never
	// the OpenRouter alias). Only a launch with no explicit provider auto-detects.
	// An empty model with no --provider means nothing was saved, so the startup probe
	// above already ran: its answer is reused rather than probing again.
	if (!model && !norm) {
		return { provider, model: _startupDetected?.model ?? "" };
	}
	return { provider, model };
}

// Import onboarding system
import { OnboardingManager } from "../../../packages/self-autonomy/index.js";
import { missingKeyNotice } from "../../../packages/self-autonomy/local-servers.js";
import {
	describeMissingVoiceSetup,
	describeTranscriberBackend,
	formatMicLabel,
	resolveInputDevice,
} from "../../../packages/voice/input-device.js";
import {
	ANDROID_DICTATION_LINE,
	ANDROID_VOICE_LINE_SUBS,
	ANDROID_VOICE_LISTEN_SUBS,
	androidMicStateLine,
	isAndroidHost,
} from "../../../packages/voice/termux.js";
import { KittenTTSProvider, installTermuxTTSEngine } from "../../../packages/voice/tts-engine.js";
import { VoiceReplyTracker } from "../../../packages/voice/voice-chat.js";
import {
	FALLBACK_SYSTEM_VOICE,
	listInstalledSystemVoices,
	resolveSpeechVoice,
} from "../../../packages/voice/voice-resolver.js";

// ----------------------------------------------------------------------------
// TTS helper — speak agent replies via macOS `say` when voice.outputEnabled.
// Picks the per-agent voice from settings (Daniel / Karen / Moira by default)
// and falls back to voice.ttsVoice. Fully fire-and-forget so TUI never blocks
// on audio. macOS-only; silently no-ops on other platforms.
// ----------------------------------------------------------------------------
function speakAgentReply(role: string | undefined, text: string): void {
	if (process.platform !== "darwin") return;
	const trimmed = (text ?? "").trim();
	if (!trimmed) return;
	let s: ReturnType<typeof loadAppSettings>;
	try {
		s = loadAppSettings();
	} catch {
		return;
	}
	if (!s.voice?.outputEnabled) return;
	const voice = getVoiceForRole(role || "engineer", s);
	// Cap utterance length so we don't tie up `say` on long answers.
	// macOS `say` handles long text fine, but anything past ~600 chars is
	// just noise for the user.
	const safe = trimmed.replace(/"/g, '\\"').slice(0, 600);
	try {
		const { spawn } = require("node:child_process");
		const proc = spawn("say", ["-v", voice, safe], {
			stdio: "ignore",
			detached: true,
		});
		proc.on("error", () => {
			// Voice unavailable on this machine. Stay silent.
		});
		proc.unref();
	} catch {
		// Spawn failed (no shell, restricted env). Fail silently.
	}
}

// ----------------------------------------------------------------------------
// Onboarding TTS helper. Speaks ONLY the first sentence/line of an onboarding
// prompt so the auto-detect block + tagline body don't get read aloud. Gated
// by voice.outputEnabled so users who turn TTS off don't hear startup banter.
//
// Engine and voice come from resolveSpeechVoice (packages/voice/voice-resolver):
// macOS `say` with the onboarding pick, else settings.json voice.ttsVoice, else
// the most natural installed voice. KittenTTS only on an explicit opt-in.
// Normal rate and pitch: an earlier `[[pbas 35]]` pitch drop at 150 wpm made
// the greeting sound slurred, and is gone. Off macOS the resolver returns
// "none" and we stay silent, as before.
// ----------------------------------------------------------------------------
function speakOnboardingLine(
	rawText: string,
	preference?: { engine?: string | null; voiceId?: string | null } | null,
): void {
	if (process.platform !== "darwin") return;
	// Skip TTS entirely in non-TTY/CI so the smoke harness and piped
	// invocations don't fork off background `say` processes.
	if (!process.stdout.isTTY) return;
	if (process.env.CI) return;
	const trimmed = (rawText ?? "").trim();
	if (!trimmed) return;
	let s: ReturnType<typeof loadAppSettings>;
	try {
		s = loadAppSettings();
	} catch {
		return;
	}
	if (!s.voice?.outputEnabled) return;
	// First non-empty line only. Splitting on a real newline (not the literal
	// "\n" string) keeps multi-paragraph prompts (auto-detect summary, voice
	// pick descriptions) from being read aloud whole.
	const firstLine =
		trimmed
			.split("\n")
			.map((l) => l.trim())
			.find((l) => l.length > 0) ?? trimmed;
	// Strip quotes and inline `[[ ]]` speech-command tags from raw text so
	// users can't accidentally inject speech commands.
	const safe = firstLine
		.replace(/"/g, "")
		.replace(/\[\[[^\]]*\]\]/g, "")
		.slice(0, 120);
	void (async () => {
		try {
			const installed = await listInstalledSystemVoices();
			const settingsVoice = s.voice?.ttsVoice;
			const resolved = resolveSpeechVoice({
				platform: process.platform,
				settingsVoice,
				preference,
				installed,
			});
			if (resolved.engine === "none") return;
			if (resolved.engine === "kitten") {
				const proc = await new KittenTTSProvider().speak(safe, { voice: resolved.voice });
				if ((await proc.exited) === 0) return;
			}
			// System voice, or the fallback when KittenTTS is missing or failed.
			const voice =
				resolved.engine === "system"
					? resolved.voice
					: (resolveSpeechVoice({ platform: process.platform, settingsVoice, installed }).voice ??
						FALLBACK_SYSTEM_VOICE);
			const { spawn } = require("node:child_process");
			const proc = spawn("say", ["-v", voice, safe], {
				stdio: "ignore",
				detached: true,
			});
			proc.on("error", () => {});
			proc.unref();
		} catch {
			// Fail silently
		}
	})();
}

import { refuseIfUnattended } from "../../../packages/core/one-yes.js";
// Import design agent
import {
	DesignAgent,
	type DesignSuggestion,
	createDesignAgent,
} from "../../../packages/design-agent/index.js";
import { DesignSuggestionPanel } from "./components/design-selector.js";

// ============================================
// Types
// ============================================

interface AppProps {
	initialCommand: string;
	args: string[];
	sessionName?: string;
	sessionResume?: string;
	cliProvider?: string;
	cliModel?: string;
	/** Non-interactive: skip onboarding when --yes / -y */
	cliAutoApprove?: boolean;
}

/**
 * A stored session as chat bubbles. Each bubble keeps the time its message was
 * written; the resume time is only a fallback for a file that has none.
 */
export function storedToBubbles(
	stored: ReadonlyArray<{ role: string; content: unknown }>,
	times?: ReadonlyArray<string>,
): Message[] {
	const stamp = Date.now();
	return stored.map((m, i) => {
		const written = times?.[i] ? new Date(times[i]) : null;
		return {
			id: `restored-${stamp}-${i}`,
			role: (m.role === "user" || m.role === "assistant" ? m.role : "system") as Message["role"],
			content: typeof m.content === "string" ? m.content : JSON.stringify(m.content),
			timestamp: written && !Number.isNaN(written.getTime()) ? written : new Date(),
		};
	});
}

export interface Message {
	id: string;
	role: "user" | "assistant" | "system" | "tool";
	content: string;
	timestamp: Date;
	/** For tool messages: whether the tool succeeded */
	toolSuccess?: boolean;
	/** For tool-end messages: the one-line trail entry shown in chat (lib/tool-trail.ts) */
	toolTrail?: ToolTrailEntry;
	/** For assistant messages: total ms from request to last token (footer) */
	latencyMs?: number;
	/** For assistant messages: total tokens used by this turn (footer) */
	tokens?: number;
	/** For a turn's reply: the plan the PLAN column held when it landed, settled.
	 *  The DONE block reads its steps from here, so the two never disagree. */
	plan?: PlanStep[];
	/** An error, a retry or a loop guard: drawn as its own row, not as a bubble or a grey card (lib/error-row.ts). */
	notice?: Notice;
	/** A compaction row (#4958): what was kept and how big it got. Role is "system". */
	compaction?: CompactionNote;
	/** An assistant reply that came back empty: drawn as the muted "No reply." chat uses. */
	noReply?: boolean;
}

type ProcessingStage = "planning" | "toolshed" | "executing" | "complete";
type AgentMode = "Planning" | "Researching" | "Implementing" | "Testing" | "Debugging";
type AppStatus = "idle" | "thinking" | "executing" | "success" | "error";
type ViewMode =
	| "chat"
	| "kanban"
	| "avenues"
	| "predict"
	| "model-select"
	| "provider-select"
	| "keys"
	| "onboarding"
	| "animations"
	| "design"
	| "history"
	| "music"
	| "message-viewer"
	| "theme-select"
	| "session-picker"
	| "session-tree";

/** Width of the PLAN column, matching the old PlanRail (24) plus its gap. */
const PLAN_COLUMN_WIDTH = 24;
// Pickers drawn over the chat, above the input, as the palette is. Since #2350
// no other viewMode is drawn, so /model, /provider, /theme, Ctrl+L and
// Ctrl+Shift+M set a view nobody saw (#3918 D3).
const PICKER_VIEWS: ReadonlySet<ViewMode> = KEYBOARD_VIEWS as ReadonlySet<ViewMode>;
// These two read their own keys (Ctrl+N, Ctrl+S, Ctrl+R, Ctrl+D, Tab, Esc),
// so the App's global key handler stays out while they are open (#3918 E3, E4).
const SESSION_VIEWS: ReadonlySet<ViewMode> = new Set<ViewMode>(["session-picker", "session-tree"]);

// Honest empty states for the plan surfaces. Both fill only from a real
// source; neither is ever padded with placeholder rows.
const PLAN_EMPTY_LINE =
	"No plan steps yet. They appear when the 8gent writes a PLAN: with numbered steps while working on a request.";
const AVENUES_EMPTY_LINE =
	"No avenues in this session. Nothing produces them yet, so this stays empty rather than showing guesses.";

// Inline types for planning (to avoid import issues)
interface ProactiveStep {
	id: string;
	description: string;
	tool: string;
	input: Record<string, unknown>;
	priority: number;
	confidence: number;
	category: string;
	predictedAt: Date;
	basedOn: string[];
}

interface KanbanBoard {
	backlog: ProactiveStep[];
	ready: ProactiveStep[];
	inProgress: ProactiveStep[];
	done: ProactiveStep[];
}

interface Avenue {
	id: string;
	name: string;
	description: string;
	probability: number;
	category: string;
	triggers: string[];
	plan: {
		goal: string;
		steps: Array<{
			id: string;
			description: string;
			tool: string;
		}>;
		estimatedTime: number;
	};
}

// ============================================
// Settings -> environment migration
// ============================================
//
// Applies persisted settings from ~/.8gent/settings.json to the process
// environment exactly once, BEFORE any subsystem (agent, providers, IntroBanner)
// reads its env vars. Existing env vars take precedence over settings only
// for the performance.mode = "auto" case; explicit "lite" / "full" / "on" /
// "off" values always override env vars.
//
// Provider baseURLs only set the env var when settings hold a non-empty value
// AND the env var isn't already present, so users can still override per-shell.
//
// This runs once at module import time.
function applySettingsToEnv(): void {
	try {
		const s = loadAppSettings();
		// Performance mode
		if (s.performance.mode === "lite") {
			process.env["8GENT_LITE"] = "1";
			delete process.env["8GENT_FULL"];
		} else if (s.performance.mode === "full") {
			process.env["8GENT_FULL"] = "1";
			process.env["8GENT_LITE"] = "0";
		}
		// Intro banner: explicit on/off overrides env vars
		if (s.performance.introBanner === "off") {
			process.env["8GENT_NO_INTRO"] = "1";
		} else if (s.performance.introBanner === "on") {
			delete process.env["8GENT_NO_INTRO"];
		}
		// Provider baseURLs - only set when env var is not already present
		const setIfMissing = (key: string, value: string) => {
			if (value && !process.env[key]) process.env[key] = value;
		};
		setIfMissing("APFEL_BASE_URL", s.providers.apfel.baseURL);
		// OLLAMA_HOST is Ollama's own env var. Seeding OLLAMA_BASE_URL from the
		// settings default (localhost) would outrank it and silently send every
		// step to this machine, so a shell OLLAMA_HOST suppresses the seed (#3076).
		if (!process.env.OLLAMA_HOST) setIfMissing("OLLAMA_BASE_URL", s.providers.ollama.baseURL);
		setIfMissing("LMSTUDIO_BASE_URL", s.providers.lmstudio.baseURL);
		setIfMissing("OPENROUTER_BASE_URL", s.providers.openrouter.baseURL);
	} catch {
		// Best-effort: if settings are unreadable, fall through to existing defaults
	}
}
applySettingsToEnv();

// ============================================
// Main App
// ============================================

/**
 * The footer line after Ctrl+U: what was copied, in lines, and plainly when it was not.
 * Every line fits 38 columns, so a 40-column pane shows it whole, warning and reason included.
 */
function copyLastNotice(
	text: string | null,
	sent: { osc52: boolean; native: string | null },
): string {
	if (!text) return "Nothing to copy yet";
	const n = text.split("\n").length;
	const size = `${n} line${n === 1 ? "" : "s"}`;
	if (sent.native) return `Copied the last message (${size})`;
	if (sent.osc52) return `Sent ${size} (terminal may block)`;
	return `Not copied: ${size}, too long`;
}

// Splitting this component changes prop surface and file structure; tracked separately from the lint sweep.
// react-doctor-disable-next-line react-doctor/no-giant-component
export function App({
	initialCommand,
	args,
	sessionName,
	sessionResume,
	cliProvider,
	cliModel,
	cliAutoApprove,
	// Multiple useState calls model independent slices with different update sources; a reducer would conflate orthogonal events.
	// react-doctor-disable-next-line react-doctor/prefer-useReducer
}: AppProps) {
	const { exit } = useApp();
	// Raw stdout, for terminal sequences such as /copy's OSC 52.
	const { stdout: inkStdout } = useStdout();

	// Personality greetings (inline for independence)
	const GREETINGS = [
		"Good day. What shall we build?",
		"Ah, a new task. Excellent.",
		"Ready to craft something magnificent?",
		"At your service. What's the mission?",
		"Splendid to see you. Where shall we begin?",
	];
	const randomGreeting = GREETINGS[Math.floor(Math.random() * GREETINGS.length)];

	// Core state
	// Per-tab message storage (tab-aware logic wired after workspaceTabs hook below)
	const tabMessagesRef = useRef<Map<string, Message[]>>(new Map());
	// Files each tab's turns changed, for the inline diff and /diff.
	const sessionChangesRef = useRef<Map<string, SessionChanges>>(new Map());
	// Stable goal-loop client (one per app instance). Uses the in-process
	// transport so /goal works without a separately-running daemon. When
	// a real WebSocket transport ships, swap the constructor here.
	const goalClientRef = useRef<GoalClient | null>(null);
	if (!goalClientRef.current) {
		goalClientRef.current = new GoalClient(new InProcessGoalTransport());
	}
	const goalClient = goalClientRef.current;
	// Singleton task manager handle for the living-plan rail. Lives in
	// ~/.8gent/tasks.json and survives across sessions.
	const taskManagerRef = useRef(getTaskManager());
	const [messages, setMessagesRaw] = useState<Message[]>([
		{
			id: "welcome",
			role: "system",
			content: `\u221E ${randomGreeting}\n/help for commands, Tab for suggestions, or just ask.`,
			timestamp: new Date(),
		},
	]);
	// Per-tab processing state lives in usePerTabAgents below. We still keep a
	// stable derived `isProcessing` for the *active* tab so the rest of the UI
	// (header, input gating, status verb) reads from a single boolean. A second
	// helper `isTabProcessing(tabId)` is passed to TabBar for the inline busy
	// indicator on background tabs.
	// (perTabAgents declared after workspaceTabs so it can react to the active
	//  tab id; processing helpers are then assigned to module-level closures.)

	// Background task pool (Ctrl+G to background current, Ctrl+J to open panel)
	// react-doctor-disable-next-line react-doctor/rerender-state-only-in-handlers
	const [bgPanelOpen, setBgPanelOpen] = useState(false);
	// State value is read in render or feeds a derived value used in render — useRef would break visible output.
	// react-doctor-disable-next-line react-doctor/rerender-state-only-in-handlers
	const [bgTasks, setBgTasks] = useState<bgPool.BgTask[]>(() => bgPool.list());
	// State value is read in render or feeds a derived value used in render — useRef would break visible output.
	// react-doctor-disable-next-line react-doctor/rerender-state-only-in-handlers
	const [bgBanner, setBgBanner] = useState<string | null>(null);
	// State value is read in render or feeds a derived value used in render — useRef would break visible output.
	// react-doctor-disable-next-line react-doctor/rerender-state-only-in-handlers
	const [bgRunning, setBgRunning] = useState(0);
	// `checked` stays false until the first probe lands, so the first-run
	// "no model" card (T5) never flashes on a machine where a model is up.
	const [providerHealth, setProviderHealth] = useState<{
		live: number;
		total: number;
		checked: boolean;
		/** The latest probe per engine, for lib/readiness.ts (#3290). */
		engines: Record<string, boolean>;
	}>({
		live: 0,
		total: 1,
		checked: false,
		engines: {},
	});
	// Bumped when a turn fails to reach its engine, so the probe runs now
	// rather than on its next backed-off tick (#3290, #4904).
	const [probeNonce, setProbeNonce] = useState(0);
	const probeInFlightRef = useRef(false);
	// Launch splash, about 1.5 s, skippable with any key. Shown on the first
	// run and once after each update only (lib/intro-gate.ts); the
	// performance.introBanner setting ("on" / "off") and 8GENT_NO_INTRO=1 /
	// 8GENT_LITE=1 override that.
	// react-doctor-disable-next-line react-doctor/rerender-state-only-in-handlers
	const [introVisible, setIntroVisible] = useState(() => {
		let setting: "on" | "off" | "auto" | undefined;
		try {
			setting = loadAppSettings()?.performance?.introBanner;
		} catch {
			// Fall through to the version check
		}
		const show = shouldShowIntro({
			setting,
			env: process.env,
			seenVersion: readSeenVersion(),
			version: pkgInfo.version,
		});
		if (show) markIntroSeen(pkgInfo.version);
		return show;
	});
	// Hard stop for the splash, armed here and not inside it, so a splash that
	// never mounts or never reads a key cannot hold startup (#4662).
	useIntroWatchdog(introVisible, () => setIntroVisible(false));
	// Legacy foreground refs migrated into perTabAgents.{trackPromise,
	// getPromise, getLabel, clearPromise} - see Ctrl+G handler. Kept these
	// names removed to make accidental cross-tab leaks compile-fail.

	const [processingStage, setProcessingStage] = useState<ProcessingStage>("planning");
	// #133: live "waiting for model, N s" / "loading model, N s" while a turn is silent.
	const [waitLine, setWaitLine] = useState<string | null>(null);
	const waitRef = useRef<FirstOutputWait | null>(null);
	const [status, setStatus] = useState<AppStatus>("idle");

	// Real-time agent progress (replaces fake simulateProcessing)
	const [activeTool, setActiveTool] = useState<string | null>(null);
	const [stepCount, setStepCount] = useState(0);
	const [toolCount, setToolCount] = useState(0);
	const [totalTokens, setTotalTokens] = useState(0);
	// "92% local today" (#4607). Null until a model call has been measured today.
	const [localChip, setLocalChip] = useState<string | null>(null);
	const refreshLocalChip = useCallback(() => {
		import("../../../packages/providers/locality.js")
			.then((m) => setLocalChip(m.chipText(m.readLedger())))
			.catch(() => {});
	}, []);
	useEffect(() => {
		refreshLocalChip();
	}, [refreshLocalChip]);
	// Body-parts visual indicators (hands / eyes / handeyes). Session-scoped,
	// in-memory only. Defaults detect cliclick + 8gent-ax-bridge on first
	// render. Pulse driven by onToolStart / onToolEnd below. The mark*/toggle
	// methods are referentially stable so they're safe in callback deps.
	const bodyParts = useBodyParts();
	const {
		markStart: markBodyPartStart,
		markEnd: markBodyPartEnd,
		toggle: toggleBodyPart,
	} = bodyParts;
	// Smoothed output tok/s from the most recent agent step. Resets to 0
	// when the next prompt fires, so the bottom bar always reflects the
	// turn the user just saw stream rather than a stale figure from
	// hours ago.
	const [tokensPerSecond, setTokensPerSecond] = useState(0);
	// tokensSaved removed — using real totalTokens from agent events
	const [startTime] = useState(new Date());
	// Session clock tick. It sleeps until the clock text next changes (each
	// second in the first minute, then each minute), so an idle App is not
	// re-rendered every second to draw the same "12m".
	// react-doctor-disable-next-line react-doctor/rerender-state-only-in-handlers
	const [sessionTick, setSessionTick] = useState(0);
	useEffect(() => {
		const wait = msUntilSessionTimeChanges(Date.now() - startTime.getTime());
		const id = setTimeout(() => setSessionTick((v) => v + 1), wait);
		return () => clearTimeout(id);
	}, [sessionTick, startTime]);
	const [recentCommands, setRecentCommands] = useState<string[]>([]);

	// Auth state (non-blocking)
	const [authStatus, setAuthStatus] = useState<"unknown" | "anonymous" | "authenticated" | "error">(
		"unknown",
	);
	const [authUser, setAuthUser] = useState<{
		displayName: string;
		plan: string;
	} | null>(null);
	const [projectCwd, setProjectCwd] = useState(() => process.cwd());

	// Voice input — transcript goes to input field for review, NOT auto-send
	const [voiceTranscript, setVoiceTranscript] = useState<string | null>(null);
	const voice = useVoiceInput({
		onAndroidMic: () => void androidListen(),
		onTranscript: (spoken) => {
			// A spoken "slash" types "/" so slash commands can be voice typed (#4949).
			const text = voiceTranscriptText(spoken);
			setVoiceTranscript(text);
			addSystemMessage(`Transcribed: "${text}". Edit it or press Enter to send.`);
			void refreshSlashNames();
		},
	});
	// Warm the skill and prompt-command names once, so a transcript never waits on a scan.
	useEffect(() => {
		void refreshSlashNames();
	}, []);

	// Mic name for the recording indicator: re-resolved at the start of every recording.
	const [micName, setMicName] = useState<string | null>(null);
	const [micChecking, setMicChecking] = useState(false);
	const [voiceBackendLabel, setVoiceBackendLabel] = useState<string>("");
	useEffect(() => {
		if (voice.state !== "recording") return;
		// Never show a stale name: reset, then take the engine's per-recording lookup.
		setMicName(null);
		const cur = voice.engine.getInputDeviceName();
		setMicChecking(!cur.resolved);
		if (cur.resolved) setMicName(cur.name);
		const onDevice = ({ name }: { name: string | null }) => {
			setMicName(name);
			setMicChecking(false);
		};
		voice.engine.on("input-device", onDevice);
		let cancelled = false;
		voice.engine
			.checkDependencies()
			.then((deps) => {
				if (cancelled) return;
				setVoiceBackendLabel(
					describeTranscriberBackend({
						whisperBinaryPath: deps.whisperBinaryPath,
						downloadedModels: deps.downloadedModels,
						model: voice.engine.getConfig().model,
						mode: voice.engine.getConfig().mode,
					}),
				);
			})
			.catch(() => {});
		return () => {
			cancelled = true;
			voice.engine.off("input-device", onDevice);
		};
	}, [voice.state]);

	// Voice chat — adds messages to screen AND calls agent directly
	// Heard-only memory (#3428): only amend the reply this voice turn produced.
	const voiceReplyRef = useRef(new VoiceReplyTracker());
	const voiceChat = useVoiceChat({
		onError: (msg) => addSystemMessage(`Voice chat: ${msg}`),
		onAgentMessage: async (transcript) => {
			voiceReplyRef.current.begin(agent && agentReady ? agent : null);
			if (!agent || !agentReady) return "8gent not ready.";
			const clean = transcript
				.replace(/\[_EOT_\]/g, "")
				.replace(/<\|.*?\|>/g, "")
				.trim();
			if (!clean) return "";

			// Show the user's voice message on screen
			setMessages((prev) => [
				...prev,
				{
					id: `voice-user-${Date.now()}`,
					role: "user" as const,
					content: `🎤 ${clean}`,
					timestamp: new Date(),
				},
			]);

			try {
				// Run D critic loop: Gemma 4 generates, qwen3:32b critiques, one retry if rejected
				agent.allowReadsFromPerson(clean);
				let response = await agent.chat(clean);
				const { approved, feedback } = await critiqueResponse(clean, response || "");
				if (!approved && feedback) {
					response = await agent.chat(
						`${clean}\n\n[Your previous response was critiqued: ${feedback}. Please address the flaws and try again.]`,
					);
				}
				voiceReplyRef.current.commit(agent, response || "");
				const cleanResponse = voiceReplyText(response);
				// Show the agent's response on screen; an empty one reads the muted "No reply.".
				setMessages((prev) => [
					...prev,
					voiceReplyMessage(cleanResponse, `voice-agent-${Date.now()}`, new Date()),
				]);
				// An empty reply is returned empty: the voice loop speaks nothing for it.
				return cleanResponse;
			} catch (err) {
				const msg = err instanceof Error ? err.message : String(err);
				return `Error: ${msg}`;
			}
		},
		voice: "Daniel",
		silenceMs: 1500,
		// Heard-only voice memory (#3428): only fires with EIGHT_VOICE_HEARD_ONLY=1.
		onAgentHeard: (heard) => {
			voiceReplyRef.current.amend(agent, heard);
		},
		onActiveChange: (active) => {
			if (active) {
				addSystemMessage(
					"🎙️ Voice chat active. Speak naturally. ESC to stop, ESC during speech to interrupt.",
				);
			} else {
				addSystemMessage("Voice chat ended.");
			}
		},
	});

	// Wire the agent's token stream to the Thinking-box visualiser so live
	// LLM tokens perturb the param vector. Sink registers once on mount,
	// detaches on unmount. The bridge (packages/eight/visualiser-bridge.ts)
	// is a no-op when no sink is registered, so harness/CLI modes are
	// unaffected.
	useEffect(() => {
		setVisualiserTokenSink(pushVisualiserToken);
		return () => {
			setVisualiserTokenSink(null);
		};
	}, []);

	// Initialize auth on mount (fire-and-forget, never blocks)
	// react-doctor-disable-next-line react-doctor/no-cascading-set-state
	useEffect(() => {
		initAuthSystem()
			.then((state) => {
				setAuthStatus(state.state === "authenticated" ? "authenticated" : "anonymous");
				if (state.state === "authenticated") {
					// Provider keys follow the signed-in user (packages/secrets/key-vault).
					setKeyOwner(state.user.clerkId);
					setAuthUser({
						displayName: state.user.displayName || "User",
						plan: state.user.plan,
					});
				}
			})
			.catch(() => setAuthStatus("anonymous"));
	}, []);

	// Named session management
	const sessionMgr = React.useMemo(() => new SessionManager(), []);
	// "Update available" notice: one background check per 24 h, silent on any error, off with
	// EIGHT_NO_UPDATE_CHECK=1 (packages/eight/update-notice.ts). It never blocks startup.
	useEffect(() => {
		let cancelled = false;
		void (async () => {
			try {
				const [
					{ maybeUpdateNotice, realNoticeDeps },
					{ launcherContext },
					{ getSettingsFilePath },
				] = await Promise.all([
					import("../../../packages/eight/update-notice.js"),
					import("./lib/update-command.js"),
					import("../../../packages/settings/store.js"),
				]);
				const line = await maybeUpdateNotice(
					realNoticeDeps({ ...launcherContext(), settingsFile: getSettingsFilePath() }),
				);
				if (line && !cancelled) addSystemMessage(line);
			} catch {}
		})();
		return () => {
			cancelled = true;
		};
	}, []);
	// Model ledger (#4609): pin the local model on first use, say so when it changed under the same name.
	useEffect(() => {
		let cancelled = false;
		void (async () => {
			try {
				if (!currentProvider || !currentModel) return;
				const { checkModel } = await import("../../../packages/local-model-server/model-ledger.js");
				const r = await checkModel(currentProvider, currentModel);
				if (!cancelled) for (const line of r.lines) addSystemMessage(line);
			} catch {}
		})();
		return () => {
			cancelled = true;
		};
	}, []);
	// The daemon session this TUI is linked to, if any (#3929, see linkDaemonSession).
	const daemonLinkRef = useRef<{ client: DaemonSessionClient; off: () => void } | null>(null);
	/** Mirrors daemonLinkRef for the footer chip (#4829). Set by link and unlink only. */
	const [daemonAttached, setDaemonAttached] = useState(false);
	/** The latest chat, for the auto-attach guard that must not replace a typed turn (#4829). */
	const messagesLatest = useRef<Message[]>([]);
	messagesLatest.current = messages;
	/** Whether the history picker is showing daemon sessions (/sessions) or local ones. */
	const historyPickDaemonRef = useRef(false);
	const updateConfirmRef = useRef<((q: string) => Promise<boolean>) | null>(null);
	/** Set while /dj waits for the one yes to install a missing tool (#4810); the next line typed answers it. */
	const djInstallAnswerRef = useRef<((yes: boolean) => void) | null>(null);
	// Android (#4833): the mic key and /voice record. Setup is the same one-yes offer as first launch;
	// pressing the key is the intent, so it asks only when something is missing. Then one listen.
	const androidListeningRef = useRef(false);
	// On-phone recording in progress (#4905): the next Ctrl+R stops it.
	const androidRecordingRef = useRef<{ stop(): void; abort(): void } | null>(null);
	// Leftover recordings from a run that was killed, swept once at startup; and if this
	// screen unmounts mid-recording, the mic is stopped and the audio deleted (#4910).
	useEffect(() => {
		if (!isAndroidHost()) return;
		void import("../../../packages/voice/termux-local-stt.js").then((m) => m.sweepVoiceDirs());
		return () => androidRecordingRef.current?.abort();
	}, []);
	// What an empty answer means for the pending question: true for /dj, false for the mic.
	const djInstallDefaultRef = useRef(true);
	async function androidListen(): Promise<void> {
		if (androidRecordingRef.current) {
			androidRecordingRef.current.stop();
			return;
		}
		if (androidListeningRef.current) return;
		// A /dj question is waiting: never replace its resolver.
		if (djInstallAnswerRef.current) {
			addSystemMessage("Answer the pending question first.");
			return;
		}
		androidListeningRef.current = true;
		try {
			const { offerAndroidSetup } = await import("../../../packages/eight/android-setup.js");
			const outcome = await offerAndroidSetup("command", {
				ask: (line, defaultYes) =>
					refuseIfUnattended("android-mic-setup")
						? Promise.resolve(false)
						: new Promise<boolean>((resolve) => {
								djInstallDefaultRef.current = defaultYes;
								djInstallAnswerRef.current = resolve;
								addSystemMessage(line);
							}),
				say: addSystemMessage,
			});
			if (outcome !== "ready" && outcome !== "installed") return;
			const { readSetup, voiceEngine } = await import("../../../packages/eight/android-setup.js");
			let heard: { text: string } | { error: string };
			if (voiceEngine(readSetup()) === "cloud") {
				const { listenOnce } = await import("../../../packages/voice/termux-stt.js");
				addSystemMessage("Listening through Android's speech service. Speak now.");
				heard = await listenOnce();
			} else {
				const local = await import("../../../packages/voice/termux-local-stt.js");
				const whisperBin = local.findWhisperBin();
				const modelPath = local.findPhoneModel();
				if (!whisperBin || !modelPath) {
					addSystemMessage(
						"whisper.cpp or its speech model is missing. Press Ctrl+R to set it up.",
					);
					return;
				}
				const rec = await local.startRecording({ whisperBin, modelPath });
				if ("error" in rec) {
					addSystemMessage(rec.error);
					return;
				}
				androidRecordingRef.current = rec;
				addSystemMessage(
					`Recording on this phone. Press Ctrl+R again to stop (${local.RECORD_LIMIT_S} s max).`,
				);
				// Released before the wait, so the next Ctrl+R reaches the stop above.
				androidListeningRef.current = false;
				try {
					heard = await rec.done;
				} finally {
					androidRecordingRef.current = null;
				}
			}
			if ("text" in heard) {
				const text = voiceTranscriptText(heard.text);
				setVoiceTranscript(text);
				addSystemMessage(`Transcribed: "${text}". Edit it or press Enter to send.`);
				void refreshSlashNames();
			} else addSystemMessage(heard.error);
		} catch (err) {
			addSystemMessage(`Voice error: ${err instanceof Error ? err.message : String(err)}`);
		} finally {
			androidListeningRef.current = false;
		}
	}
	/** One no per session: after it, /dj play stops asking and shows the command as before. */
	const djInstallDeclinedRef = useRef(false);
	const [activeSessionId, setActiveSessionId] = useState<string | null>(null);
	// The next start offers to bring back whatever session was open here (#196).
	useEffect(() => {
		if (activeSessionId) markOpen(activeSessionId);
	}, [activeSessionId]);
	// OSC 7577: tell the terminal how to bring this session back. The command is
	// read at report time, so a session switch replaces the old command, and the
	// flags the session was started with are repeated as typed - a terminal must
	// not be able to resume a session with more access than it had.
	const programResumeReporter = React.useMemo(
		() =>
			createProgramResumeReporter({
				token: programResumeToken,
				command: () => {
					const argv = buildResumeCommand({
						sessionId: activeSessionId ?? undefined,
						argv: process.argv.slice(2),
					});
					if (!argv) return undefined;
					return { argv, cwd: process.cwd() };
				},
				write: (text: string) => process.stdout.write(text),
			}),
		[],
	);
	React.useEffect(() => {
		programResumeReporter.report();
	}, [activeSessionId, programResumeReporter]);

	// State value is read in render or feeds a derived value used in render — useRef would break visible output.
	// react-doctor-disable-next-line react-doctor/rerender-state-only-in-handlers
	const [historyConversations, setHistoryConversations] = useState<ConversationEntry[]>([]);

	// Initialize session logger on mount
	// react-doctor-disable-next-line react-doctor/no-cascading-set-state
	useEffect(() => {
		const sessionId = `session-${Date.now()}`;
		initSessionLogger(sessionId, currentModel, currentProvider);

		// Resume existing session or create a new one
		if (sessionResume) {
			const resumed = sessionMgr.resume(sessionResume);
			if (resumed) {
				setActiveSessionId(resumed.id);
				if (resumed.messages.length > 0) {
					setMessages(storedToBubbles(resumed.messages, resumed.times));
					seedAgentHistory(activeTabIdRef.current, resumed.messages);
				}
				addSystemMessage(
					`Resumed session: "${resumed.name || resumed.id}" (${resumed.messageCount} messages)`,
				);
				if (process.env.EIGHT_UPDATE_NOTE) {
					addSystemMessage(sanitizeForDisplay(process.env.EIGHT_UPDATE_NOTE));
					delete process.env.EIGHT_UPDATE_NOTE;
				}
			} else {
				addSystemMessage(`Session "${sessionResume}" not found.`);
			}
		} else {
			const created = sessionMgr.create({
				name: sessionName,
				model: currentModel,
				provider: currentProvider,
			});
			setActiveSessionId(created.id);
			if (sessionName) {
				addSystemMessage(`Session named: "${sessionName}"`);
			}
		}

		return () => {
			flushSession();
		};
	}, []);

	// Animation settings
	const [showAnimations, setShowAnimations] = useState(true);
	const [soundEnabled, setSoundEnabled] = useState(false);
	const [showEnhancedStatus, setShowEnhancedStatus] = useState(true);
	// Performance metrics
	// react-doctor-disable-next-line react-doctor/rerender-state-only-in-handlers
	const [lastResponseTime, setLastResponseTime] = useState<number | undefined>();
	const [contextSize, setContextSize] = useState<number | undefined>();

	// Context window tracking
	const [contextUsed, setContextUsed] = useState(0);
	// A compaction just ran and no turn has measured since: the meter reads ? (#4956).
	const [contextStale, setContextStale] = useState(false);
	// Window of the model that ran the turn (#3321). Null until resolved; the
	// HUD shows "unknown", never a guessed number.
	// Null while the resolver runs: the slot shows "--", not "? unknown".
	const [contextWindow, setContextWindow] = useState<ContextWindow | null>(null);
	// The model whose window is shown: the asked one, or the one a reroute ran.
	const [windowTarget, setWindowTarget] = useState<{ provider: string; model: string } | null>(
		null,
	);
	// #5035: each tab's own window. Overrides are the owner's, per tab id, kept on disk;
	// tabDetected is what each chat tab's provider answered for that tab's model.
	const [tabOverrides, setTabOverrides] = useState<Record<string, number>>(() => loadOverrides());
	const [tabDetected, setTabDetected] = useState<
		Record<string, { provider: string; model: string; window: ContextWindow }>
	>({});

	// Expanded view state (Ctrl+O)
	// react-doctor-disable-next-line react-doctor/rerender-state-only-in-handlers
	const [expandedView, setExpandedView] = useState(false);

	// Git state is derived from useGitSync below (isGitRepo / currentBranch
	// are never hardcoded - the header used to read "main" whatever branch
	// was checked out, #2921).

	// The /resume picker's rows and the /tree view's data (#3918 E3, E4). The
	// session of record is the JSONL tree store (packages/eight/session-store.ts),
	// written through sessionMgr; nothing is kept in a second in-memory tree.
	const [pickerSessions, setPickerSessions] = useState<SessionListItem[]>([]);
	const [treeView, setTreeView] = useState<{ tree: TreeNode[]; leafId: string | null } | null>(
		null,
	);

	// Planning state (legacy predicted-step board)
	const [kanbanBoard, setKanbanBoard] = useState<KanbanBoard>({
		backlog: [],
		ready: [],
		inProgress: [],
		done: [],
	});

	// The PLAN column: this turn's plan, written by the agent (PLAN: text and
	// update_plan calls, see lib/plan-state.ts). Saved tasks from the task
	// manager show there when no turn plan exists. Ctrl+X opens and closes it.
	const [planSteps, setPlanSteps] = useState<PlanStep[]>([]);
	// The project's checklist plan file, if any (#4161): the record the column mirrors.
	const [planFile, setPlanFile] = useState<PlanFileTally | null>(null);
	// The reply stamps the plan it closes (Message.plan); the send path reads
	// it here because its closure holds the plan from when the turn began.
	const planStepsRef = useRef<PlanStep[]>([]);
	useEffect(() => {
		planStepsRef.current = planSteps;
	}, [planSteps]);
	const planStartedAtRef = useRef<number | null>(null);
	const [planElapsedMs, setPlanElapsedMs] = useState<number | null>(null);
	const savedTasks = useManagerTasks(taskManagerRef.current);
	const [planPref, togglePlanColumn] = usePlanPref(planSteps.length > 0 || savedTasks.length > 0);

	// Auto-populating kanban from real agent events
	const autoKanban = useAutoKanban();
	// The hook returns a fresh object every render; only these two callbacks
	// are stable. buildEventsForTab must depend on them, not on the object,
	// or the agent-init effect re-runs on every render (#3087).
	const { onTaskStart: kanbanTaskStart, onTaskComplete: kanbanTaskComplete } = autoKanban;
	// No real source produces avenues yet (packages/planning AvenueTracker is
	// keyword triggers with invented probabilities). Stays empty until one does;
	// /avenues says so in one line instead of showing placeholder paths.
	const [avenues] = useState<Avenue[]>([]);
	// State value is read in render or feeds a derived value used in render — useRef would break visible output.
	// react-doctor-disable-next-line react-doctor/rerender-state-only-in-handlers
	const [predictedSteps, setPredictedSteps] = useState<ProactiveStep[]>([]);
	const [planNextStep, setPlanNextStep] = useState<string | null>(null);

	// View state — now driven by workspace tabs
	const [viewMode, setViewMode] = useState<ViewMode>("chat");

	// Bubble navigation state. No key enters it: the bubble strip is not drawn
	// since #2350, so its old Ctrl+L only took focus from the input (#3918).
	const [isBubbleNavMode, setIsBubbleNavMode] = useState(false);
	// State value is read in render or feeds a derived value used in render — useRef would break visible output.
	// react-doctor-disable-next-line react-doctor/rerender-state-only-in-handlers
	const [selectedBubbleIndex, setSelectedBubbleIndex] = useState(0);
	// State value is read in render or feeds a derived value used in render — useRef would break visible output.
	// react-doctor-disable-next-line react-doctor/rerender-state-only-in-handlers
	const [messageViewerIndex, setMessageViewerIndex] = useState(0);

	// Workspace tabs
	const workspaceTabs = useWorkspaceTabs();
	const activeTabType = workspaceTabs.activeTab?.type || "chat";
	const activeTabId = workspaceTabs.activeTab?.id || "default";

	// Per-tab agents (one Agent + processing flag per chat tab). This is the
	// core of "feat/per-tab-concurrent": each chat tab can hold its own
	// in-flight agent.chat() call simultaneously. The active tab still drives
	// the foreground UI; other tabs' work continues in the background and
	// shows up in tabMessagesRef when their chat() resolves.
	const perTabAgents = usePerTabAgents();
	// A resumed chat is painted AND handed to the model. The agent may not exist yet
	// (launch with --resume builds it after this runs, or a model switch rebuilds it),
	// so the history waits here for the tab's agent and is applied the moment it exists.
	const restoredHistoryRef = useRef<{
		tabId: string;
		messages: Array<{ role: string; content: string }>;
	} | null>(null);
	const seedAgentHistory = (
		tabId: string,
		stored: ReadonlyArray<{ role: string; content: unknown }>,
	) => {
		restoredHistoryRef.current = { tabId, messages: chatMessages([...stored]) };
		applyRestoredHistory(tabId, perTabAgents.getAgent(tabId));
	};
	const applyRestoredHistory = (tabId: string, target: Agent | null | undefined) => {
		const pending = restoredHistoryRef.current;
		if (!pending || pending.tabId !== tabId || !target) return;
		restoredHistoryRef.current = null;
		target.restoreFromCheckpoint(pending.messages);
	};
	const isProcessing = perTabAgents.isTabProcessing(activeTabId);
	// Folded trace (#5170): while a turn runs, its steps sit behind one status row.
	// The setting is read when a turn starts or a view changes, not on every render.
	// biome-ignore lint/correctness/useExhaustiveDependencies: re-read on these triggers
	const stepsShown = useMemo(
		() => showStepsWhileWorking(),
		[isProcessing, viewMode, activeTabType],
	);
	const [traceOpen, setTraceOpen] = useState(false);
	// The status row is up: a turn runs, steps are folded, and a call has landed this turn.
	const traceRowUp = (() => {
		if (!isProcessing || stepsShown) return false;
		for (let i = messages.length - 1; i >= 0; i--) {
			const m = messages[i];
			if (m.role === "user") return false;
			if (m.role === "tool" && m.toolTrail) return true;
		}
		return false;
	})();
	useEffect(() => {
		if (!isProcessing) setTraceOpen(false);
	}, [isProcessing]);
	const setIsProcessing = useCallback(
		(val: boolean) => {
			perTabAgents.setTabProcessing(activeTabId, val);
		},
		[activeTabId, perTabAgents.setTabProcessing],
	);

	// Background pool subscription: snapshot tasks + surface non-modal banner on settle
	// react-doctor-disable-next-line react-doctor/no-cascading-set-state
	useEffect(() => {
		const unsub = bgPool.onChange((task) => {
			setBgTasks(bgPool.list());
			setBgRunning(bgPool.runningCount());
			if (task.status === "done" || task.status === "error") {
				setBgBanner(
					task.status === "done"
						? `Background task complete: ${task.label}. Ctrl+J to review.`
						: `Background task failed: ${task.label}. Ctrl+J to review.`,
				);
			}
		});
		return () => {
			unsub();
		};
	}, []);

	// Per-tab message sync: save current tab's messages, load new tab's messages on switch
	const prevTabIdRef = useRef(activeTabId);
	// Cascading set-state is intentional sequencing across distinct event classes; consolidating to a reducer would lose per-event identity.
	// react-doctor-disable-next-line react-doctor/no-cascading-set-state
	useEffect(() => {
		if (prevTabIdRef.current !== activeTabId) {
			// Log tab switch for session debugger
			logTabSwitch(prevTabIdRef.current, activeTabId, workspaceTabs.activeTab?.title || "Chat");

			// Save outgoing tab's messages. The updater may run after this effect
			// has moved prevTabIdRef on (React queues it when a render is already
			// pending, as a key press does), so capture the outgoing id now or the
			// messages are saved under the incoming tab and lost.
			const outgoingId = prevTabIdRef.current;
			setMessagesRaw((currentMsgs) => {
				tabMessagesRef.current.set(outgoingId, currentMsgs);
				return currentMsgs;
			});
			// Load incoming tab's messages (or create fresh welcome)
			const incoming = tabMessagesRef.current.get(activeTabId);
			if (incoming) {
				setMessagesRaw(incoming);
			} else {
				const fresh: Message[] = [
					{
						id: `welcome-${activeTabId}`,
						role: "system",
						content: "\u221E New thread. What shall we work on?",
						timestamp: new Date(),
					},
				];
				tabMessagesRef.current.set(activeTabId, fresh);
				setMessagesRaw(fresh);
			}
			prevTabIdRef.current = activeTabId;
		}
	}, [activeTabId]);

	// Per-tab model: when the active tab is a chat tab tied to a role, swap the
	// currentProvider/currentModel to whatever the role registry says. Each
	// agent tab (Orchestrator / Engineer / QA) gets its own backing inference
	// engine - one model per agent.
	// react-doctor-disable-next-line react-doctor/no-cascading-set-state
	useEffect(() => {
		const tab = workspaceTabs.activeTab;
		if (!tab || tab.type !== "chat") return;
		const role = (tab.data as { role?: string } | undefined)?.role;
		if (!role) return;
		// CLI override guard: a --provider/--model passed on launch is authoritative
		// for the tab that was active at launch. Without this guard the role-registry
		// default (e.g. orchestrator -> ollama) overwrites currentProvider, so the
		// turn-serving agent is built with runtime=ollama even though the user asked
		// for lmstudio. The pin remembers the launch spec so re-entering that tab
		// restores it; returning early instead left the previous tab's model live.
		// A saved hosted provider with its key present is pinned the same way (#4720):
		// without this the role registry's default for the Orchestrator tab replaced
		// the saved choice at every launch.
		if (
			(cliProviderRequestedRef.current ||
				cliModelRequestedRef.current ||
				savedChoiceIsPinned({
					savedProvider: _launchSavedChoice.provider,
					savedModel: _launchSavedChoice.model,
					savedHostedWithKey: _savedHostedWithKey,
					currentProvider,
				})) &&
			cliPinRef.current === null
		) {
			cliPinRef.current = {
				tabId: tab.id,
				spec: { provider: currentProvider, model: currentModel },
			};
			return;
		}
		const next = specForActivatedTab(tab.id, cliPinRef.current, resolveSpecForRole(role));
		if (!next) return;
		setCurrentProvider(next.provider);
		setCurrentModel(next.model);
	}, [activeTabId]);

	// Provider health probe: count how many of the 3 local inference engines
	// (Apple Foundation, LM Studio, Ollama) are currently up. Drives the
	// status bar `X/Y agents` slot - reflects "all three inferences live".
	useEffect(() => {
		let cancelled = false;
		const tick = async () => {
			probeInFlightRef.current = true;
			try {
				const { live, total, statuses } = await probeProviders();
				const engines = Object.fromEntries(statuses.map((s) => [s.name, s.live]));
				// Same results keep the same object, so the probe only
				// re-renders App when an engine actually comes or goes.
				if (!cancelled)
					setProviderHealth((prev) =>
						prev.checked &&
						prev.live === live &&
						prev.total === total &&
						statuses.every((s) => prev.engines[s.name] === s.live)
							? prev
							: { live, total, checked: true, engines },
					);
			} catch {
				// best-effort - status bar can stay stale rather than crash
			} finally {
				probeInFlightRef.current = false;
			}
		};
		// Once now, then backing off (#4904): a phone idling on an 8 s poll woke Ollama constantly.
		const stopPolling = startProviderHealthPolling(tick);
		return () => {
			cancelled = true;
			stopPolling();
		};
	}, [probeNonce]);

	// setMessages wrapper that also updates the ref map for current tab
	const setMessages: React.Dispatch<React.SetStateAction<Message[]>> = useCallback(
		(action) => {
			setMessagesRaw((prev) => {
				const next = typeof action === "function" ? action(prev) : action;
				tabMessagesRef.current.set(activeTabId, next);
				return next;
			});
		},
		[activeTabId],
	);

	// Permission modes (#3170). Each tab owns one holder and every Agent the
	// tab builds shares it, so Shift+Tab changes this tab's next tool call and
	// never another tab's. Tabs start in the launch mode: Infinite when the
	// CLI turned the process-wide flag on (--infinite), else Ask.
	// A saved yes to the one yolo question (yolo-pref.ts) also starts tabs in
	// Infinite, held for the session. Read once; a change lives in this ref.
	const yoloRef = useRef(readYoloChoice());
	const [launchPermMode] = useState<PermissionMode>(() =>
		isInfiniteMode() || yoloRef.current === "yes" ? "infinite" : "ask",
	);
	// A resume after an interrupted turn drops the tab to Ask and asks once to go
	// back (#4821). Decided from the resolved session id, in the effect on
	// activeSessionId, so every resume path (id, name, prefix, picker, /session
	// resume, continue-last, import) goes through it.
	// Bound to the tab that was clamped: only that tab is offered the way back.
	const resumeAskRef = useRef<{ tab: string; mode: PermissionMode; yolo: boolean } | null>(null);
	const permHoldersRef = useRef(new Map<string, PermissionModeHolder>());
	const permHolderFor = useCallback(
		(tabId: string): PermissionModeHolder => {
			let holder = permHoldersRef.current.get(tabId);
			if (!holder) {
				holder = createPermissionHolder(
					launchPermMode,
					undefined,
					Date.now(),
					yoloRef.current === "yes",
				);
				permHoldersRef.current.set(tabId, holder);
			}
			return holder;
		},
		[launchPermMode],
	);
	const [, setPermTick] = useState(0);
	const setTabPermMode = useCallback(
		(tabId: string, mode: PermissionMode, yolo = false) => {
			setHolderMode(permHolderFor(tabId), mode, Date.now(), yolo);
			setPermTick((n) => n + 1);
		},
		[permHolderFor],
	);
	// The true mode of the focused tab (an expired Infinite reads as Ask), and
	// whether a parent agent holds it below the mode that was set (#3174).
	const activePermView = permView(permHolderFor(activeTabId));
	const activePermMode = activePermView.mode;
	// The footer toast after a switch: 3 s, Infinite 5 s, one self-clearing timer (#3174).
	const [permToast, showPermToast] = usePermToast(activeTabId);
	// Each chat tab's mode for its tab tag. A tab never focused yet has no
	// holder; it starts in the launch mode, so that is what it shows.
	const tabPermView = useCallback(
		(tabId: string): PermView | undefined => {
			const tab = workspaceTabs.tabs.find((tb) => tb.id === tabId);
			if (tab?.type !== "chat") return undefined;
			const holder = permHoldersRef.current.get(tabId);
			return holder ? permView(holder) : { mode: launchPermMode, held: false };
		},
		[workspaceTabs.tabs, launchPermMode],
	);
	const infiniteModeActive = activePermMode === "infinite";

	// Model/Provider state (must be before agent init)
	const cliModelRequestedRef = useRef((cliModel ?? "").trim());
	// A normalized CLI --provider, if one was passed. When set, it is authoritative
	// for the initial active tab and must not be clobbered by the role-registry
	// default effect (which would otherwise reset an explicit --provider=lmstudio
	// back to the orchestrator's ollama default, routing the turn to the wrong
	// engine). Cleared once the user explicitly switches provider/tab.
	const cliProviderRequestedRef = useRef(normalizeProviderId(cliProvider));
	// A launch --provider naming a local provider pins it: every network command
	// then asks before it runs (#3748).
	useEffect(() => {
		const pinned = cliProviderRequestedRef.current;
		if (pinned) getPermissionManager().setPinnedLocalProvider(LOCAL_PROVIDERS.has(pinned));
	}, []);
	// The tab that is active at launch. A CLI --provider/--model override pins
	// THIS tab only; switching to or opening other tabs uses their role defaults.
	const cliPinRef = useRef<CliTabPin | null>(null);
	const [currentProvider, setCurrentProvider] = useState(
		() => computeCliOverrides(cliProvider, cliModel).provider,
	);
	// Whether the active provider needs a key and has one. Keys load at start
	// (loadEnvFile), so this only changes when the provider does.
	const providerKeyState = React.useMemo(
		() => providerKeyStatus(currentProvider),
		[currentProvider],
	);

	const [currentModel, setCurrentModel] = useState(
		() => computeCliOverrides(cliProvider, cliModel).model,
	);
	// A provider or model the person picked (or the one-choice rule made) is saved
	// to providers.json once its model is known, so the next launch starts there
	// (#4720). A fallback made for one session is never flagged, so never saved.
	// Holds WHICH provider was chosen, so a change to some other provider in the same
	// breath (the router's own model assignment) is never saved as the choice.
	const userChoseRef = useRef<string | null>(null);
	useEffect(() => {
		if (userChoseRef.current !== currentProvider || !currentModel.trim()) return;
		userChoseRef.current = null;
		persistProviderChoice(currentProvider, currentModel);
		// Coming back to the launch tab restores what was chosen, not the launch spec.
		const pin = cliPinRef.current;
		if (pin && pin.tabId === activeTabId)
			cliPinRef.current = {
				tabId: pin.tabId,
				spec: { provider: currentProvider, model: currentModel },
			};
	}, [currentProvider, currentModel]);
	useEffect(() => {
		setWindowTarget((prev) =>
			prev?.provider === currentProvider && prev.model === currentModel
				? prev
				: { provider: currentProvider, model: currentModel },
		);
	}, [currentProvider, currentModel]);
	useEffect(() => {
		if (!windowTarget) return;
		let cancelled = false;
		const inFlight = new AbortController();
		setContextWindow(null);
		resolveTabWindow(windowTarget.provider, windowTarget.model, inFlight.signal)
			.then((w) => {
				if (!cancelled) setContextWindow(w);
			})
			.catch(() => {
				if (!cancelled) setContextWindow(UNKNOWN_WINDOW);
			});
		return () => {
			cancelled = true;
			inFlight.abort();
		};
	}, [windowTarget]);
	// #5035: what the focused tab shows and compacts at: its override, else its detected window.
	const shownWindow = effectiveWindow(contextWindow, tabOverrides[activeTabId]) ?? contextWindow;
	// Every chat tab keeps its own detected window, resolved from that tab's own provider and
	// model (the resolver caches per provider and model, so a repeat costs nothing). A model
	// change on one tab changes that tab's entry only.
	const chatTabsKey = workspaceTabs.tabs
		.filter((t) => t.type === "chat")
		.map((t) => t.id)
		.join("|");
	const tabDetectedRef = useRef(tabDetected);
	tabDetectedRef.current = tabDetected;
	useEffect(() => {
		let cancelled = false;
		const inFlight = new AbortController();
		for (const tab of workspaceTabs.tabs) {
			if (tab.type !== "chat") continue;
			const prev = tabDetectedRef.current[tab.id];
			const role = (tab.data as { role?: string } | undefined)?.role;
			const target =
				tab.id === activeTabId
					? windowTarget
					: prev
						? { provider: prev.provider, model: prev.model }
						: role
							? resolveSpecForRole(role)
							: null;
			if (!target?.model) continue;
			if (
				prev &&
				prev.provider === target.provider &&
				prev.model === target.model &&
				prev.window.window !== null
			)
				continue;
			resolveTabWindow(target.provider, target.model, inFlight.signal).then((window) => {
				if (cancelled) return;
				setTabDetected((p) => ({
					...p,
					[tab.id]: { provider: target.provider, model: target.model, window },
				}));
			});
		}
		return () => {
			cancelled = true;
			inFlight.abort();
		};
		// biome-ignore lint/correctness/useExhaustiveDependencies: tabs are keyed by chatTabsKey
	}, [chatTabsKey, activeTabId, windowTarget]);
	const [availableModels, setAvailableModels] = useState<string[]>([]);
	// Which provider availableModels was fetched for. A list from the previous
	// provider must never be matched against the new one (#4598).
	const [modelsOwner, setModelsOwner] = useState(currentProvider);
	// Why the active provider's live model list could not be had (#4598).
	const modelListErrorRef = useRef<unknown>(undefined);
	// The few models Alt+M cycles between (#3918 D3); empty = all listed.
	const [scopedModels, setScopedModels] = useState<string[]>([]);
	// Only the live list of the active provider counts: a list fetched for another
	// provider is never cycled or matched (#4598), and a scope entry the provider no
	// longer lists is skipped.
	const liveModels = listBelongsToProvider(modelsOwner, currentProvider) ? availableModels : [];
	const liveScope = scopedModels.filter((m) => liveModels.includes(m));
	// The thinking level asked for (#3918 D4). "auto" lets the 8gent pick each
	// turn; any other choice is the fixed level, handed to the session before
	// every turn (#5040). The provider clamps what it can take; see supportedThinking().
	const [thinkingLevel, setThinkingLevel] = useState<ThinkingChoice>("auto");
	// Whether the model's intermediate thinking bubbles are drawn (#3918 D10).
	const [showThinking, setShowThinking] = useState(true);
	// Latest values for the key handler. Ink re-subscribes it after a render, so a
	// second press that lands first (a held key, a slow runner) sees the old closure.
	const thinkingKeyRef = useRef({ level: thinkingLevel, show: showThinking });
	thinkingKeyRef.current = { level: thinkingLevel, show: showThinking };
	// Text Esc hands back to the input: steers and follow-ups the stopped task never took (D1).
	const [restoreInput, setRestoreInput] = useState<{ text: string; seq: number } | null>(null);
	const supportedThinking = useCallback((): readonly ThinkingLevel[] => {
		try {
			return getProviderManager().getProvider(currentProvider).supportedThinkingLevels ?? [];
		} catch {
			return [];
		}
	}, [currentProvider]);
	// Ollama's full /api/tags list before chat filtering, so a model that is
	// installed but cannot chat is not reported as missing (#3548).
	const installedOllamaModelsRef = useRef<string[]>([]);
	// State value is read in render or feeds a derived value used in render — useRef would break visible output.
	// react-doctor-disable-next-line react-doctor/rerender-state-only-in-handlers
	const [modelsLoading, setModelsLoading] = useState(false);
	// An empty model is final only once this provider's own list has loaded; until then
	// the agent-init effect waits for autoSelectModel instead of saying "no models" (#4682).
	const emptyModelFinal =
		!currentModel.trim() &&
		emptyModelIsFinal({
			loading: modelsLoading,
			owner: modelsOwner,
			provider: currentProvider,
			listed: availableModels.length,
		});

	// Auto-save session every 30 seconds when messages change
	const lastSaveCount = useRef(0);
	useEffect(() => {
		if (!activeSessionId) return;
		const timer = setInterval(() => {
			// A linked session is saved by the daemon after every turn (#3929).
			if (daemonLinkRef.current || telegramTab.owns(activeTabIdRef.current)) return;
			if (messages.length > lastSaveCount.current) {
				lastSaveCount.current = messages.length;
				const serializable = withoutBangLines(messages).map((m) => ({
					role: m.role,
					content: m.content,
				}));
				sessionMgr.update(activeSessionId, serializable, {
					model: currentModel,
					provider: currentProvider,
				});
			}
		}, 5_000);
		return () => clearInterval(timer);
	}, [activeSessionId, messages, currentModel, currentProvider]);

	// Fetch models dynamically based on selected provider
	// react-doctor-disable-next-line react-doctor/no-cascading-set-state
	useEffect(() => {
		let cancelled = false;
		const fetchModels = async () => {
			setModelsLoading(true);
			// The last provider's list error never speaks for this one.
			modelListErrorRef.current = undefined;
			// Bounded as a whole (#4683): some branches below fetch without a signal, and a
			// request that never answers left the list loading and the reason never shown.
			const load = async () => {
				if (listsInstalledOllamaModels(currentProvider)) {
					// Fetch locally installed Ollama models - filter embedding models at source.
					// The 8gent provider is this same Ollama, so it lists what is installed
					// too, not the registry's declared default that may be absent (#3332).
					// The configured ollama, which may be remote (#3080). Bounded: a
					// down host left the model list loading for as long as TCP took (#3115).
					const ollamaRoot = resolveOllamaBaseUrl();
					const res = await fetch(`${ollamaRoot}/api/tags`, {
						signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
					});
					if (res.ok) {
						const data = await res.json();
						const allModels = dropOllamaCloudNames(
							(data.models || []).flatMap((m: any) => {
								const id = String(m.name ?? "").trim();
								return id.length > 0 ? [id] : [];
							}),
						);
						// What each model reports it can do decides first, so decision-only
						// models are never offered for chat; the name filter is the fallback (#3548).
						const chatModels = await filterChatCapable(ollamaRoot, allModels);
						if (!cancelled) {
							installedOllamaModelsRef.current = allModels;
							setAvailableModels(chatModels);
						}
					}
				} else if (currentProvider === "llama-server") {
					// llama-server lists the model(s) it serves (#3149). The router's GET /models
					// lists unloaded presets too, so /models use can pick one (#4206).
					const listed = await createLlamaRouter({
						baseUrl: resolveLlamaServerUrl(),
						timeoutMs: PROBE_TIMEOUT_MS,
					}).models();
					const ids = listed.map((m) => m.id);
					if (!cancelled) setAvailableModels(ids);
				} else if (currentProvider === "lmstudio") {
					// Fetch LM Studio models — filter embedding models at source so they
					// never pollute the model list or get auto-selected as chat models
					const res = await fetch("http://localhost:1234/v1/models", {
						signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
					});
					if (res.ok) {
						const data = await res.json();
						const allModels = (data.data || []).flatMap((m: any) => {
							const id = String(m.id ?? "").trim();
							return id.length > 0 ? [id] : [];
						});
						const chatModels = allModels.filter((id: string) => !isLikelyEmbeddingModelId(id));
						if (!cancelled) setAvailableModels(chatModels.length > 0 ? chatModels : allModels);
					}
				} else if (currentProvider === "openrouter-free" && !process.env.OPENROUTER_API_KEY) {
					if (!cancelled) setAvailableModels([]);
				} else if (currentProvider === "openrouter-free") {
					// Fetch free models from OpenRouter API
					const apiKey = process.env.OPENROUTER_API_KEY || "";
					const res = await fetch("https://openrouter.ai/api/v1/models", {
						headers: apiKey ? { Authorization: `Bearer ${apiKey}` } : {},
					});
					if (res.ok) {
						const data = await res.json();
						const freeModels = (data.data || [])
							.flatMap((m: any) => (m.id?.endsWith(":free") ? [m.id as string] : []))
							.toSorted();
						if (!cancelled)
							setAvailableModels(
								freeModels.length > 0 ? freeModels : ["google/gemini-2.5-flash:free"],
							);
					}
				} else if (currentProvider === "openrouter" && !process.env.OPENROUTER_API_KEY) {
					// No key: nothing is sent to openrouter.ai. Add a key to list its models.
					if (!cancelled) setAvailableModels([]);
				} else if (currentProvider === "openrouter") {
					// Fetch all OpenRouter models (top 20 by context length)
					const apiKey = process.env.OPENROUTER_API_KEY || "";
					const res = await fetch("https://openrouter.ai/api/v1/models", {
						headers: apiKey ? { Authorization: `Bearer ${apiKey}` } : {},
					});
					if (res.ok) {
						const data = await res.json();
						const models = (data.data || [])
							.flatMap((m: any) => (m.id?.endsWith(":free") ? [] : [m.id as string]))
							.slice(0, 30);
						if (!cancelled) setAvailableModels(models);
					}
				} else if (currentProvider === "apfel") {
					// apfel exposes Apple Foundation as an OpenAI-compatible HTTP server.
					// Default port 11500 (override via APFEL_BASE_URL).
					const baseUrl = process.env.APFEL_BASE_URL || "http://localhost:11500/v1";
					const res = await fetch(`${baseUrl}/models`);
					if (res.ok) {
						const data = await res.json();
						const allModels = (data.data || []).flatMap((m: any) => {
							const id = String(m.id ?? "").trim();
							return id.length > 0 ? [id] : [];
						});
						const chatModels = allModels.filter((id: string) => !isLikelyEmbeddingModelId(id));
						if (!cancelled) setAvailableModels(chatModels.length > 0 ? chatModels : allModels);
					} else if (!cancelled) {
						setAvailableModels(["apple-foundationmodel"]);
					}
				} else {
					// Every other provider: ask its endpoint (the /provider models path), else
					// the models the registry already records.
					const { models: listed, error } = await listModelsWithReason(
						getProviderManager(),
						currentProvider,
					);
					if (!cancelled) {
						modelListErrorRef.current = error;
						setAvailableModels(listed);
					}
				}
			};
			try {
				await loadModelListWithin(load());
			} catch (error) {
				// Provider not reachable or too slow: show fallback, and say why.
				if (!cancelled) {
					modelListErrorRef.current = error;
					setAvailableModels([]);
				}
			}
			if (!cancelled) {
				setModelsOwner(currentProvider);
				setModelsLoading(false);
			}
		};
		fetchModels();
		return () => {
			cancelled = true;
		};
	}, [currentProvider]);

	// Each fallback line is said once per session, not once per turn (#4754).
	const fallbackNoticeGateRef = useRef(createFallbackNoticeGate());
	// One "model has gone quiet" line per quiet spell per tab (break 12).
	const waitNoticeGateRef = useRef(createWaitNoticeGate());
	// After model list loads: ensure currentModel is valid for the active provider.
	// If the model isn't in the fetched list (e.g. Ollama model on OpenRouter), auto-select.
	// react-doctor-disable-next-line react-doctor/no-effect-chain
	useEffect(() => {
		if (modelsLoading || availableModels.length === 0) return;
		// The list is another provider's: not a source for this provider's model (#4598).
		if (!listBelongsToProvider(modelsOwner, currentProvider)) return;
		// An explicit --provider/--model launch choice is never swapped for the
		// provider's declared default (#3084).
		const explicit: ModelSpec | null =
			((cliProviderRequestedRef.current || cliModelRequestedRef.current) &&
				cliPinRef.current?.spec) ||
			(cliModelRequestedRef.current
				? {
						provider: cliProviderRequestedRef.current ?? currentProvider,
						model: cliModelRequestedRef.current,
					}
				: null);
		const next = autoSelectModel({
			current: currentModel,
			currentProvider,
			available: availableModels,
			explicit,
		});
		if (!next) return;
		// Say so when the swapped-out model is simply not installed (#3332).
		const notice = missingModelNotice({
			provider: currentProvider,
			from: currentModel,
			to: next,
			available: availableModels,
			installed: installedOllamaModelsRef.current,
			// Setup has not asked which server to use yet (#4220).
			duringSetup: onboardingManager.needsOnboarding(),
		});
		if (notice && fallbackNoticeGateRef.current(`${currentProvider}:${currentModel}`, next))
			addSystemMessage(notice);
		setCurrentModel(next);
	}, [modelsLoading, availableModels, modelsOwner, currentProvider, currentModel]);

	const oneKeyNoModelNotedRef = useRef(false);
	// If models have loaded and there's still no valid chat model, show provider selector
	// so the user can pick a provider / download a model without the app crashing.
	// react-doctor-disable-next-line react-doctor/no-effect-chain
	useEffect(() => {
		if (modelsLoading) return;
		// Right after a switch the list on hand is the PREVIOUS provider's (empty for a
		// down Ollama). Reading it as "no chat model anywhere" reopened the picker the
		// person had just closed (#4720).
		if (!listBelongsToProvider(modelsOwner, currentProvider)) return;
		if (currentModel && !isLikelyEmbeddingModelId(currentModel)) return;
		// A --provider launch stays on its provider: planAgentBuild tells the user to
		// pick a model with /model instead of this screen taking over.
		if (!currentModel && cliProviderRequestedRef.current === currentProvider) return;
		if (availableModels.some((m) => !isLikelyEmbeddingModelId(m))) return;
		// One keyed provider is not a choice: no picker, one line saying what is wrong.
		if (!mayAutoOpenProviderPicker(hostedKeyedProviders())) {
			if (viewMode === "chat" && !oneKeyNoModelNotedRef.current) {
				oneKeyNoModelNotedRef.current = true;
				addSystemMessage(
					`${currentProvider} listed no chat model. Check the key with /apikeys, or pick one with /provider.`,
				);
			}
			return;
		}
		// No chat model anywhere — guide user to provider setup
		if (viewMode === "chat") setViewMode("provider-select");
	}, [modelsLoading, availableModels, currentModel, viewMode, modelsOwner, currentProvider]);

	// Built from the provider registry, so every registered provider shows and
	// "key configured" is true only when its key is present (#4598).
	const [availableProviders] = useState<ProviderOption[]>(() =>
		buildProviderOptions(getProviderManager()),
	);

	// Active-tab Agent instance for real execution. Per-tab agents live in
	// perTabAgents.agentsRef; this state mirrors the agent for the currently
	// focused tab so voice-chat / ESC / status reads stay tab-correct.
	const [agent, setAgent] = useState<Agent | null>(null);
	const [agentReady, setAgentReady] = useState(false);

	// Evidence tracking (real-time display)
	// react-doctor-disable-next-line react-doctor/rerender-state-only-in-handlers
	const [evidenceSummary, setEvidenceSummary] = useState<AgentEvidenceSummaryEvent | null>(null);

	// Check for updates on launch (non-blocking)
	const updateInfo = useUpdateCheck();

	// TV Mode state — task cards + narrator
	const viewport = useViewport();
	// The / menu is open: in a short terminal the focal strip steps aside for it.
	const [slashMenuOpen, setSlashMenuOpen] = useState(false);
	// Real rows of the chat box after layout (#3019). The viewport guess
	// overestimated it and messages overprinted.
	const chatBoxRef = useRef<DOMElement>(null);
	const chatBoxRows = useMeasuredHeight(chatBoxRef);
	// State value is read in render or feeds a derived value used in render — useRef would break visible output.
	// react-doctor-disable-next-line react-doctor/rerender-state-only-in-handlers
	const [tvTasks, setTvTasks] = useState<TaskItem[]>([]);
	// State value is read in render or feeds a derived value used in render — useRef would break visible output.
	// react-doctor-disable-next-line react-doctor/rerender-state-only-in-handlers
	const [narratorText, setNarratorText] = useState("");

	// Image attachment (paste image paths or drag-drop)
	const imageInput = useImageInput();

	const transformChatInput = useCallback(
		(v: string) => consumeIfWholeValueIsImagePath(v, imageInput.attachImage),
		[imageInput.attachImage],
	);

	// Background process panel
	const processPanel = useProcessPanel();

	// Auto-open the sidebar when the agent starts running so the tool log is visible
	const autoOpenedSidebarRef = useRef(false);
	useEffect(() => {
		if (isProcessing && !processPanel.sidebarOpen && !autoOpenedSidebarRef.current) {
			processPanel.toggleSidebar();
			autoOpenedSidebarRef.current = true;
		}
		if (!isProcessing) {
			autoOpenedSidebarRef.current = false;
		}
	}, [isProcessing, processPanel.sidebarOpen]);

	// Turn boundaries for the NOW strip's DONE state. Both update only on
	// real transitions (true -> false). The Lil Eight badge and its activity
	// clock left the header in #3238.
	const [lastTurnEndedAt, setLastTurnEndedAt] = useState<number | null>(null);
	const [lastTurnSuccess, setLastTurnSuccess] = useState<boolean | null>(null);
	// The transport failure the last turn ended on, a readiness fact (#3290).
	// A turn that ends cleanly clears it.
	const [turnError, setTurnError] = useState<TurnError | null>(null);
	// Read by the init effect without re-running it on every turn error.
	const turnErrorRef = useRef<TurnError | null>(null);
	turnErrorRef.current = turnError;
	// The provider the running turn started on: a switch mid-turn must not
	// pin this turn's failure on the new provider.
	const turnProviderRef = useRef(currentProvider);

	// V2 chrome: approval-pending state. When non-null, the V2 layout renders
	// InlineApprovalPrompt above CommandInput, flips the LiveFocalStrip border,
	// and lights the ASK chip in HeaderBar. The hook registers the approval
	// handler and routes Y/N/E/S to the card, never to the chat input (#3055).
	// Headless callers see no handler and PermissionManager falls back to stdin.
	const activeTabIdRef = useRef(activeTabId);
	activeTabIdRef.current = activeTabId;
	const approvalPending = useApprovalCard(
		undefined,
		{
			needed: () => yoloRef.current === undefined && !isInfiniteMode(),
			answer: (yes) => {
				yoloRef.current = yes ? "yes" : "no";
				writeYoloChoice(yoloRef.current);
				if (yes) setTabPermMode(activeTabIdRef.current, "infinite", true);
			},
		},
		{
			question: resumeReturnQuestion(resumeAskRef.current?.yolo ?? false),
			// Not asked when the person already moved this tab off the clamped mode themselves.
			needed: () => {
				const ask = resumeAskRef.current;
				return (
					ask !== null &&
					ask.tab === activeTabIdRef.current &&
					permHolderFor(ask.tab).mode === ask.mode
				);
			},
			// The saved yolo preference is never rewritten by this answer.
			answer: (yes) => {
				const ask = resumeAskRef.current;
				resumeAskRef.current = null;
				if (ask && yes) setTabPermMode(ask.tab, "infinite", ask.yolo);
			},
		},
	);

	// Tab lamps (#4928). The approval card is one global surface, so the bar is
	// told which tab it belongs to; a turn that ends on a background tab leaves
	// it done or failed until the tab is opened.
	const processingTabIds = workspaceTabs.tabs
		.filter((tb) => perTabAgents.isTabProcessing(tb.id))
		.map((tb) => tb.id);
	const processingKey = processingTabIds.join(",");
	const [unreadTabs, setUnreadTabs] = useState<Record<string, "done" | "failed">>({});
	const lastProcessingRef = useRef<ReadonlySet<string>>(new Set());
	useEffect(() => {
		const now = new Set(processingTabIds);
		const before = lastProcessingRef.current;
		lastProcessingRef.current = now;
		setUnreadTabs((prev) => {
			const next = nextUnread(prev, before, now, activeTabId, (id) =>
				turnEndedInError(tabMessagesRef.current.get(id) ?? []),
			);
			const same =
				Object.keys(next).length === Object.keys(prev).length &&
				Object.entries(next).every(([k, v]) => prev[k] === v);
			return same ? prev : next;
		});
	}, [processingKey, activeTabId]);
	const approvalTabId =
		approvalPending !== null
			? (approvalTab(
					approvalPending.holder,
					permHoldersRef.current,
					// The resume question is about the tab that was clamped; the yolo question, the focused one.
					resumeAskRef.current?.tab ?? activeTabId,
				) ?? null)
			: null;
	const tabLampFor = useCallback(
		(tabId: string) => ({ needsYou: tabId === approvalTabId, unread: unreadTabs[tabId] ?? null }),
		[approvalTabId, unreadTabs],
	);

	// A short confirmation in the footer's hint slot for 2 s: a mouse
	// selection copied text (#3239), or a toggle that draws nothing else
	// changed (^A motion, ^S sound), so its key cap never looks dead.
	const [copyNotice, setCopyNotice] = useState<string | null>(null);
	const noticeTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
	const flashNotice = useCallback((text: string) => {
		setCopyNotice(text);
		if (noticeTimer.current) clearTimeout(noticeTimer.current);
		noticeTimer.current = setTimeout(() => setCopyNotice(null), 2000);
	}, []);
	useEffect(() => {
		const off = onCopied((chars, ok) =>
			flashNotice(ok ? copiedNotice(chars) : notCopiedNotice(chars)),
		);
		return () => {
			off();
			if (noticeTimer.current) clearTimeout(noticeTimer.current);
		};
	}, [flashNotice]);

	// Completion hook — fires when agent finishes (isProcessing true → false).
	// Plays a chime + speaks a short summary in the configured TTS voice.
	const wasProcessingRef = useRef(false);
	// Cascading set-state is intentional sequencing across distinct event classes; consolidating to a reducer would lose per-event identity.
	// react-doctor-disable-next-line react-doctor/no-cascading-set-state
	useEffect(() => {
		const justFinished = wasProcessingRef.current && !isProcessing;
		if (isProcessing && !wasProcessingRef.current) turnProviderRef.current = currentProvider;
		wasProcessingRef.current = isProcessing;
		if (justFinished) {
			setLastTurnEndedAt(Date.now());
			// The turn failed only if it ended on a failure. A tool that failed
			// or was blocked mid-turn, then recovered from, is not an error.
			const hadError = turnEndedInError(messages);
			setLastTurnSuccess(!hadError);
			const facts = turnEndFacts(
				hadError ? messages[messages.length - 1] : undefined,
				turnProviderRef.current,
				probeInFlightRef.current,
			);
			setTurnError(facts.turnError);
			if (facts.probeNow) setProbeNonce((n) => n + 1);
			if (facts.retryBuild) setInitRetry((n) => n + 1);
			// The plan settles: nothing is still in progress, and the turn's
			// wall time goes into the summary line.
			setPlanSteps((prev) => (prev.length > 0 ? settlePlan(prev) : prev));
			if (planStartedAtRef.current != null) setPlanElapsedMs(Date.now() - planStartedAtRef.current);
		}
		if (!justFinished) return;
		if (process.platform !== "darwin") return;

		// Chime: play macOS Glass sound as a non-intrusive "done" ping
		if (soundEnabled) {
			try {
				const played = safeSpawn("afplay", ["/System/Library/Sounds/Glass.aiff"], {
					stdio: "ignore",
					detached: true,
				});
				if (played.ok) played.child.unref();
			} catch {}
		}
	}, [isProcessing, soundEnabled]);

	// OSC 7501 program status: tell the host terminal working / blocked / done /
	// error / idle. TTY-only, off with EIGHT_NO_PROGRAM_STATUS=1 (lib/program-status.ts).
	const programStatus = useRef<ReturnType<typeof createProgramStatusEmitter> | null>(null);
	const hasRunTurnRef = useRef(false);
	useEffect(() => {
		programStatus.current ??= createProgramStatusEmitter(process.stdout);
		if (isProcessing) hasRunTurnRef.current = true;
		programStatus.current.set(
			deriveProgramState({
				isProcessing,
				approvalPending: approvalPending !== null,
				lastTurn: hasRunTurnRef.current ? (turnEndedInError(messages) ? "error" : "ok") : null,
			}),
		);
	}, [isProcessing, approvalPending, messages]);
	useEffect(() => {
		programStatus.current ??= createProgramStatusEmitter(process.stdout);
		const emitter = programStatus.current;
		const uninstall = installProgramStatusCleanup(emitter);
		return () => {
			uninstall();
			emitter.clear();
		};
	}, []);

	const processSidebarWidth = computeProcessSidebarWidth(processPanel.sidebarOpen, viewport.width);
	const chatContentWidth = tuiChatContentWidth(viewport.width, processSidebarWidth);
	const tokenMeterColWidth = viewport.width < 52 ? 6 : viewport.width < 72 ? 9 : 12;

	// Steers typed after a turn was submitted but before its model call began
	// (the task router and memory run first), per tab. The engine stamps a
	// steer with the running turn and drops stale ones when a turn starts, so
	// these wait here and are handed over right after chat() is called (D1).
	const pendingSteersRef = useRef<Map<string, string[]>>(new Map());
	const chatStartedTabsRef = useRef<Set<string>>(new Set());
	// Per-tab message queue — each tab has its own pending-submission queue so
	// typing on tab A while tab A's agent is busy stacks A's queue without
	// affecting tab B's parallel submissions.
	const messageQueuesRef = useRef<Map<string, string[]>>(new Map());
	// Output of `!cmd` lines waiting to go to the model with the tab's next
	// message, keyed by tab id (#3918 D5).
	const shellContextRef = useRef<Map<string, string[]>>(new Map());
	// Running `!cmd` processes per tab, so Esc, tab close and exit can stop them.
	const bangRunsRef = useRef<Map<string, Set<BangRun>>>(new Map());
	const bangSeq = useRef(0);
	const stopBangRuns = useCallback((tabId?: string) => {
		for (const [id, runs] of bangRunsRef.current) {
			if (tabId !== undefined && id !== tabId) continue;
			for (const run of runs) run.cancel();
			runs.clear();
		}
	}, []);
	// Never leave a shell command behind: unmount, exit, SIGTERM and SIGHUP kill them.
	useEffect(() => {
		const uninstall = killBangsOnExit(() => {
			stopBangRuns();
			// A signal death never fires "exit", so the SIGKILL sweep there is not enough.
			killLiveShells("SIGKILL");
		});
		return () => {
			uninstall();
			stopBangRuns();
		};
	}, [stopBangRuns]);
	// Per-tab "a turn is running" guard. It is the same state the status row
	// shows (usePerTabAgents), so submit routing and the row cannot disagree (#178).
	const isAgentRunningOnTab = perTabAgents.isTabRunning;
	const setAgentRunningOnTab = perTabAgents.setTabProcessing;

	// Multi-agent orchestration
	const orchestration = useAgentOrchestration();

	// V2 chrome data sources powering HeaderBar.
	const gitSync = useGitSync(process.cwd(), 30_000);
	const isGitRepo = gitSync.status !== "no-repo";
	const currentBranch = gitSync.branch || null;
	// One view of git for the header, the rail and the footer (audit #10).
	const git = gitView(gitSync);

	// Onboarding system
	const [onboardingManager] = useState(() => new OnboardingManager(process.cwd()));
	const [showOnboarding, setShowOnboarding] = useState(false);
	// Phone first launch: the safety judge download question is asked here, once, after the shell has
	// drawn and the launch music and voice questions are done, never before the first render. A
	// recorded choice (declined included) ends the asking; /judge install always works.
	const judgeOfferedRef = useRef(false); // latched only once the question is actually posted
	const judgeInFlightRef = useRef(false);
	const introVisibleRef = useRef(introVisible);
	introVisibleRef.current = introVisible;
	const showOnboardingRef = useRef(showOnboarding);
	showOnboardingRef.current = showOnboarding;
	useEffect(() => {
		// Why each guard: showOnboarding is still false on the first commit and flips later in the
		// mount flush, so the onboarding manager itself is asked; a pending answer ref belongs to
		// another question (/dj, mic, /voice cloud) and must not be replaced; no TTY or an
		// auto-approve run has no person to ask (the same guard as bin/8gent.ts).
		const busy = () =>
			introVisibleRef.current ||
			showOnboardingRef.current ||
			onboardingManager.needsOnboarding() ||
			djInstallAnswerRef.current !== null;
		if (judgeOfferedRef.current || judgeInFlightRef.current || busy()) return;
		if (cliAutoApprove || !process.stdin.isTTY || !process.stdout.isTTY) return;
		judgeInFlightRef.current = true;
		void (async () => {
			try {
				const { offerJudge, judgeUsesLlama } = await import(
					"../../../packages/eight/judge-install.js"
				);
				if (!judgeUsesLlama()) {
					judgeOfferedRef.current = true;
					return;
				}
				await offerJudge("auto", {
					ask: (line, defaultYes) => {
						// Re-checked after the awaits: onboarding may have started while we loaded.
						if (busy()) return Promise.resolve(null);
						judgeOfferedRef.current = true;
						if (refuseIfUnattended("judge-install")) return Promise.resolve(null);
						return new Promise<boolean>((resolve) => {
							djInstallDefaultRef.current = defaultYes;
							djInstallAnswerRef.current = resolve;
							addSystemMessage(line);
						});
					},
					say: addSystemMessage,
					progress: () => {},
				});
			} catch {
			} finally {
				judgeInFlightRef.current = false;
			}
		})();
	}, [introVisible, showOnboarding]);
	// First run: offer to bring setups from other tools home, once, after setup and the judge offer.
	// No TTY or an auto-approve run has no person to ask, so it asks nothing (#5037).
	const bringHomeOfferedRef = useRef(false);
	useEffect(() => {
		const busy = () =>
			introVisibleRef.current ||
			showOnboardingRef.current ||
			onboardingManager.needsOnboarding() ||
			djInstallAnswerRef.current !== null ||
			judgeInFlightRef.current;
		if (bringHomeOfferedRef.current || busy()) return;
		if (cliAutoApprove || !process.stdin.isTTY || !process.stdout.isTTY) return;
		bringHomeOfferedRef.current = true;
		void (async () => {
			try {
				const { offerBringItHome } = await import("../../../packages/skills/import/ask.js");
				const outcome = await offerBringItHome("first-run", {
					home: os.homedir(),
					ask: (line, defaultYes) => {
						// Re-checked after the awaits: another question may have started while we loaded.
						if (busy()) return Promise.resolve(null);
						return new Promise<boolean>((resolve) => {
							djInstallDefaultRef.current = defaultYes;
							djInstallAnswerRef.current = resolve;
							addSystemMessage(line);
						});
					},
					say: addSystemMessage,
				});
				// Nobody answered (another question was open): try again on the next pass.
				if (outcome === "unanswered") bringHomeOfferedRef.current = false;
			} catch {
				bringHomeOfferedRef.current = false;
			}
		})();
	}, [introVisible, showOnboarding]);
	// State value is read in render or feeds a derived value used in render — useRef would break visible output.
	// react-doctor-disable-next-line react-doctor/rerender-state-only-in-handlers
	const [currentOnboardingQuestion, setCurrentOnboardingQuestion] = useState<string | null>(null);
	// What the input says while a question waits for a typed answer: the
	// onboarding step's own placeholder, or "Your name" while the chat's name
	// question is open (#3026). Null means the normal placeholder.
	const [onboardingPlaceholder, setOnboardingPlaceholder] = useState<string | null>(null);
	const [nameQuestionOpen, setNameQuestionOpen] = useState(false);
	// State value is read in render or feeds a derived value used in render — useRef would break visible output.
	// react-doctor-disable-next-line react-doctor/rerender-state-only-in-handlers
	const [onboardingSteps, setOnboardingSteps] = useState<
		Array<{
			question: string;
			answer?: string;
			status: "pending" | "active" | "done";
		}>
	>([]);
	// State value is read in render or feeds a derived value used in render — useRef would break visible output.
	// react-doctor-disable-next-line react-doctor/rerender-state-only-in-handlers
	const [onboardingStepIndex, setOnboardingStepIndex] = useState(0);
	// Choices for the active onboarding question when kind === "select".
	// null = current question is free-text (CommandInput owns input).
	const [onboardingSelectChoices, setOnboardingSelectChoices] = useState<Array<{
		label: string;
		value: string;
		description?: string;
	}> | null>(null);
	// kind === "providerCheck" payload: which engine to probe + install hint.
	// The OnboardingScreen probes once on entry, shows status, and emits
	// "live" or "skip" via onProviderResolve which we route into processAnswer.
	// react-doctor-disable-next-line react-doctor/rerender-state-only-in-handlers
	const [onboardingProviderCheck, setOnboardingProviderCheck] = useState<{
		provider: "ollama" | "lmstudio" | "apfel";
		installHint: string;
	} | null>(null);
	// kind === "agentName" payload: default value to show as a hint and accept
	// on empty Enter. The actual input still goes through CommandInput.
	// react-doctor-disable-next-line react-doctor/rerender-state-only-in-handlers
	const [onboardingAgentDefault, setOnboardingAgentDefault] = useState<string | null>(null);
	// kind === "secret": the input shows nothing of what is typed (a pasted key).
	const [onboardingSecret, setOnboardingSecret] = useState(false);
	// Live total step count - set on first onboarding render so the
	// "Step X of N" indicator reflects whatever the question list is.
	// react-doctor-disable-next-line react-doctor/rerender-state-only-in-handlers
	const [onboardingTotalSteps, setOnboardingTotalSteps] = useState<number>(0);

	/**
	 * Apply an OnboardingQuestion to local screen state. Centralizes the
	 * "set question text + select choices + providerCheck payload + agentName
	 * default" logic so all four call sites (initial load, /onboarding, /skip,
	 * processAnswer) stay in sync. Without this helper it's easy to miss
	 * resetting one of the new kinds when transitioning between steps.
	 */
	const applyOnboardingQuestion = useCallback(
		(q: {
			question: string;
			kind?: "text" | "select" | "providerCheck" | "agentName" | "secret";
			choices?: Array<{ label: string; value: string; description?: string }>;
			provider?: "ollama" | "lmstudio" | "apfel";
			installHint?: string;
			default?: string;
			placeholder?: string;
		}) => {
			setOnboardingSecret(q.kind === "secret");
			setCurrentOnboardingQuestion(q.question);
			setOnboardingPlaceholder(placeholderFor(q));
			setOnboardingSelectChoices(q.kind === "select" && q.choices ? q.choices : null);
			setOnboardingProviderCheck(
				q.kind === "providerCheck" && q.provider
					? { provider: q.provider, installHint: q.installHint ?? "" }
					: null,
			);
			setOnboardingAgentDefault(
				q.kind === "agentName" && typeof q.default === "string" ? q.default : null,
			);
		},
		[],
	);

	// Provider checks in setup: probe, say what was found in one line, and
	// record it, so the chat never asks a question the machine can answer.
	// Returns the next question that needs a person, or null when done.
	const resolveSetupChecks = useCallback(
		async <
			Q extends { kind?: string; provider?: "ollama" | "lmstudio" | "apfel"; installHint?: string },
		>(
			q: Q,
		): Promise<Q | null> => {
			let next: Q | null = q;
			while (next && next.kind === "providerCheck" && next.provider) {
				let live = false;
				try {
					const probe = await probeProviders();
					live = probe.statuses.find((s) => s.name === next?.provider)?.live ?? false;
				} catch {
					live = false;
				}
				const name = SETUP_PROVIDER_NAMES[next.provider] ?? next.provider;
				setMessages((prev) => [
					...prev,
					{
						id: messageId(`setup-check-${next?.provider}`),
						role: "system" as const,
						content: providerCheckLine(name, live, live ? undefined : next?.installHint),
						timestamp: new Date(),
					},
				]);
				const r = onboardingManager.processAnswer(live ? "live" : "skip");
				next = (r.nextQuestion as Q | null) ?? null;
			}
			return next;
		},
		[onboardingManager],
	);

	// Animation showcase
	// react-doctor-disable-next-line react-doctor/rerender-state-only-in-handlers
	const [currentAnimation, setCurrentAnimation] = useState<AnimationType>("all");

	// Agent mode (Tab to cycle)
	const [agentMode, setAgentMode] = useState<AgentMode>("Planning");

	// ADHD/Bionic reading mode
	const [adhdMode, setAdhdMode] = useState(false);
	const [adhdSuggested, setAdhdSuggested] = useState(false);

	// Command palette overlay (Ctrl+P).
	const [paletteOpen, setPaletteOpen] = useState(false);
	// The DJ deck has the keyboard (^D, #3188): plain keys drive it, the chat input waits.
	const [djKeys, setDjKeys] = useState(false);
	const endDjKeys = useCallback(() => setDjKeys(false), []);
	// An approval card owns Y/N/E/S; S must never skip a tool AND stop the music.
	const approvalUp = approvalPending !== null;
	useEffect(() => {
		if (approvalUp) setDjKeys(false);
	}, [approvalUp]);

	// Design agent state
	const [designAgent] = useState(() => createDesignAgent({ workingDirectory: process.cwd() }));
	// State value is read in render or feeds a derived value used in render — useRef would break visible output.
	// react-doctor-disable-next-line react-doctor/rerender-state-only-in-handlers
	const [designSuggestions, setDesignSuggestions] = useState<DesignSuggestion[]>([]);
	// State value is read in render or feeds a derived value used in render — useRef would break visible output.
	// react-doctor-disable-next-line react-doctor/rerender-state-only-in-handlers
	const [designIntro, setDesignIntro] = useState<string>("");
	// Rows for the /theme picker, computed when it opens (#3754).
	// react-doctor-disable-next-line react-doctor/rerender-state-only-in-handlers
	const [themeRows, setThemeRows] = useState<ThemeChoice[]>([]);
	// State value is read in render or feeds a derived value used in render — useRef would break visible output.
	// react-doctor-disable-next-line react-doctor/rerender-state-only-in-handlers
	const [selectedDesign, setSelectedDesign] = useState<DesignSuggestion | null>(null);

	// Handle keyboard shortcuts
	useInput((input, key) => {
		// A pending approval card owns Y/N/E/S; useApprovalCard settles it.
		if (isApprovalKeyClaimed(input, key)) return;
		// The session picker and the tree read their own keys; only Ctrl+C passes.
		if (SESSION_VIEWS.has(viewMode) && !(key.ctrl && input === "c")) return;

		// Ctrl+P: toggle the command palette overlay.
		// Palette has its own useInput listener so we early-return for
		// every other key while it is open and let it own the input stream.
		if (key.ctrl && input === "p") {
			setPaletteOpen((o) => !o);
			return;
		}
		if (paletteOpen) {
			return;
		}

		// Ctrl+D: give the DJ deck the keyboard while a track is loaded, or take it
		// back. While the deck has it, only Esc and ^C reach the app; the deck's
		// own useInput takes Space, N, B, S, -, + and M (#3188).
		if (key.ctrl && input === "d") {
			if (djKeys || djHasTrack()) setDjKeys((v) => !v);
			return;
		}
		if (djKeys && !(key.ctrl && input === "c")) {
			if (key.escape) setDjKeys(false);
			return;
		}

		// Ctrl+N: toggle Notes tab
		if (key.ctrl && input === "n") {
			const notesTab = workspaceTabs.tabs.find((t) => t.type === "notes");
			if (notesTab && workspaceTabs.activeTab?.id === notesTab.id) {
				// Already on notes — go back to most recent chat tab
				const prevChat = [...workspaceTabs.tabs].reverse().find((t) => t.type === "chat");
				if (prevChat) workspaceTabs.switchTab(prevChat.id);
			} else if (notesTab) {
				workspaceTabs.switchTab(notesTab.id);
				setViewMode("chat");
			} else {
				workspaceTabs.addTab("notes");
				setViewMode("chat");
			}
			return;
		}

		// Bubble navigation mode: intercept Up/Down/Enter/Esc before anything else
		if (isBubbleNavMode && viewMode === "chat") {
			const chatMsgs = messages.filter((m) => m.role !== "tool");
			if (key.upArrow) {
				setSelectedBubbleIndex((prev) => Math.max(0, prev - 1));
				return;
			}
			if (key.downArrow) {
				setSelectedBubbleIndex((prev) => Math.min(chatMsgs.length - 1, prev + 1));
				return;
			}
			if (key.return) {
				setMessageViewerIndex(selectedBubbleIndex);
				setViewMode("message-viewer");
				setIsBubbleNavMode(false);
				return;
			}
			if (key.escape) {
				setIsBubbleNavMode(false);
				return;
			}
			// Any printable char exits bubble nav so the user can type
			if (input && !key.ctrl && !key.meta) {
				setIsBubbleNavMode(false);
			}
		}

		if (key.ctrl && input === "c") {
			if (soundEnabled) playSound("notification");
			// Save session and finalize before exiting
			if (
				activeSessionId &&
				messages.length > 0 &&
				!daemonLinkRef.current &&
				!telegramTab.owns(activeTabIdRef.current)
			) {
				const serializable = withoutBangLines(messages).map((m) => ({
					role: m.role,
					content: m.content,
				}));
				sessionMgr.update(activeSessionId, serializable, {
					model: currentModel,
					provider: currentProvider,
				});
			}
			flushSession();
			stopBangRuns();
			// Stop the turn first, then unmount, then a hard exit backstop: a turn
			// waiting on a slow model must not hold the process open (break 13).
			quitNow({
				onQuit: () => programResumeReporter.clear(),

				abortAll: () => {
					agent?.abort();
					perTabAgents.abortAll();
					// A command the model started outlives the TUI otherwise (live-shells.ts).
					killLiveShells("SIGTERM");
					agent?.cleanup().catch(() => {});
				},
				unmount: exit,
			});
		}

		// Toggle animations with Ctrl+A
		if (key.ctrl && input === "a") {
			setShowAnimations((prev) => {
				flashNotice(prev ? "motion off" : "motion on");
				return !prev;
			});
		}

		// Toggle sound with Ctrl+S
		if (key.ctrl && input === "s") {
			setSoundEnabled((prev) => {
				const next = !prev;
				soundManager.setEnabled(next);
				if (next) playSound("success");
				flashNotice(next ? "sound on" : "sound off");
				return next;
			});
		}

		// Toggle kanban with Ctrl+K (overlay, not a tab)
		if (key.ctrl && input === "k") {
			setViewMode((prev) => (prev === "kanban" ? "chat" : "kanban"));
		}

		// Toggle predict with Ctrl+E.  Was Ctrl+P, but that collided with
		// the HUD music player's Ctrl+Shift+P pause: terminals don't
		// always set key.shift consistently for that combo, so plain
		// Ctrl+P could accidentally trigger pause too.  Ctrl+E is free,
		// reads as "expect / estimate next steps".
		if (key.ctrl && input === "e") {
			setViewMode((prev) => (prev === "predict" ? "chat" : "predict"));
		}

		// Toggle expanded view with Ctrl+O (familiar zoom shortcut from peer terminal agents)
		if (key.ctrl && input === "o") {
			setExpandedView((prev) => !prev);
			// The newest tool call that has output opens or closes under its row (#4954).
			toggleLatestOutput(messages);
		}

		// Ctrl+L: open the model picker overlay (#3918 D3). Ctrl+M stays bound,
		// but most terminals, Windows Terminal included, send it as Enter (B4).
		if (key.ctrl && (input === "l" || (input === "m" && !key.shift))) {
			setViewMode("model-select");
			return;
		}

		// Alt+M: the next model in the scoped list, or in every listed model (#3918 D3).
		// Ctrl+F is the live view (#4190), so the cycle key is Alt+M.
		if (key.meta && input === "m") {
			const list = liveScope.length > 0 ? liveScope : liveModels;
			const next = nextModel(list, currentModel);
			if (!next) {
				addSystemMessage("No models listed to cycle. Check /provider.");
			} else if (next === currentModel) {
				addSystemMessage(`Only one model in scope: ${next}. /scoped-models adds more.`);
			} else {
				setCurrentModel(next);
				addSystemMessage(
					`Model switched to: ${next} (${list.indexOf(next) + 1}/${list.length}${liveScope.length > 0 ? " scoped" : ""})`,
				);
			}
			return;
		}

		// Ctrl+Z: cycle the thinking level (#3918 D4).
		if (key.ctrl && input === "z") {
			const next = nextThinkingChoice(thinkingKeyRef.current.level);
			thinkingKeyRef.current.level = next;
			setThinkingLevel(next);
			addSystemMessage(describeThinking(next, currentProvider, supportedThinking()));
			return;
		}

		// Ctrl+V: show or hide the model's thinking (#3918 D10).
		if (key.ctrl && input === "v") {
			const next = !thinkingKeyRef.current.show;
			thinkingKeyRef.current.show = next;
			setShowThinking(next);
			addSystemMessage(
				next ? "Thinking shown. Ctrl+V hides it." : "Thinking hidden. Ctrl+V shows it.",
			);
			return;
		}

		// Ctrl+Shift+M: open provider picker overlay
		if (key.ctrl && input === "M" && key.shift) {
			setViewMode("provider-select");
		}

		// Toggle process panel
		if (key.ctrl && input === "b") {
			processPanel.toggleSidebar();
		}

		// Ctrl+G: background the current foreground task (send to pool).
		// The agent.chat() Promise keeps running; we detach the UI for the
		// active tab. Other tabs' parallel runs are unaffected.
		if (key.ctrl && input === "g") {
			const promise = perTabAgents.getPromise(activeTabId);
			if (promise && isProcessing) {
				const label = perTabAgents.getLabel(activeTabId) || "background task";
				bgPool.track(label, promise);
				perTabAgents.clearPromise(activeTabId);
				addSystemMessage(
					`Sent to background: "${label}". Ctrl+J to review. Starting fresh foreground.`,
				);
				setIsProcessing(false);
				setActiveTool(null);
				setAgentRunningOnTab(activeTabId, false);
				setStatus("idle");
			} else {
				addSystemMessage("No foreground task running to background.");
			}
		}

		// Ctrl+J: toggle background jobs panel. Dismiss banner on open.
		if (key.ctrl && input === "j") {
			setBgPanelOpen((prev) => !prev);
			setBgBanner(null);
		}

		// Ctrl+T: new chat tab
		if (key.ctrl && input === "t") {
			workspaceTabs.addTab("chat");
			setViewMode("chat");
		}

		// Ctrl+F: the live anatomy page (#4190) in 8gent Browser. The URL is
		// always printed, so it works without the browser too.
		if (key.ctrl && input === "f") {
			const url = liveViewUrl();
			addSystemMessage(`Live view: ${url}`);
			openLiveView(url).then((why) => {
				if (why) addSystemMessage(`8gent Browser did not open it (${why}). Open the URL above.`);
				else flashNotice(LIVE_VIEW_OPEN_NOTICE);
			});
			return;
		}

		// Ctrl+Y: cycle agent modes. Y because Ctrl+M = Enter, Ctrl+I = Tab,
		// Ctrl+S = XOFF — most single letters collide with TTY control codes.
		// Ctrl+X: open or close the PLAN column; the chat takes the width back.
		if (key.ctrl && input === "x") {
			togglePlanColumn();
		}

		// Ctrl+U: copy the last message through the terminal's clipboard sequence,
		// for a terminal where the mouse cannot select it (#181).
		if (key.ctrl && input === "u") {
			const text = lastAnswer(messages);
			const sent = text
				? copyText(text, { write: (seq) => inkStdout.write(seq) })
				: { osc52: false, native: null };
			flashNotice(copyLastNotice(text, sent));
		}

		if (key.ctrl && input === "y") {
			const order: AgentMode[] = [
				"Planning",
				"Researching",
				"Implementing",
				"Testing",
				"Debugging",
			];
			setAgentMode((prev) => order[(order.indexOf(prev) + 1) % order.length] ?? "Planning");
		}

		// Ctrl+W: close current tab. Per-tab Agent is aborted and dropped so
		// closing a tab while it's mid-flight does not leak the chat() loop.
		if (key.ctrl && input === "w") {
			if (workspaceTabs.tabs.length > 1) {
				const closingId = workspaceTabs.activeTab.id;
				perTabAgents.removeTabAgent(closingId);
				setAgentRunningOnTab(closingId, false);
				messageQueuesRef.current.delete(closingId);
				shellContextRef.current.delete(closingId);
				stopBangRuns(closingId);
				permHoldersRef.current.delete(closingId);
				tabVoices.release(closingId);
				workspaceTabs.removeTab(closingId);
			}
		}

		// Ctrl+1-9: switch to tab by index. Where the terminal cannot send
		// Ctrl+digit (Termux, #4723) Alt+digit does the same.
		if ((key.ctrl || (key.meta && altDigitKeys())) && input >= "1" && input <= "9") {
			const idx = Number.parseInt(input, 10) - 1;
			if (idx < workspaceTabs.tabs.length) {
				workspaceTabs.switchToIndex(idx);
				// Only set viewMode for legacy views (kanban, music have their own)
				const tab = workspaceTabs.tabs[idx];
				if (tab?.type === "kanban") setViewMode("kanban");
				else if (tab?.type === "music") setViewMode("music");
				else setViewMode("chat");
			}
		}

		// Shift+Tab: cycle this tab's permission mode, Plan -> Ask -> Guarded
		// -> Infinite -> Plan (#3170). It used to cycle tabs backward; terminals
		// send Ctrl+Shift+Tab as the same bytes, so tabs keep Ctrl+1-9. The
		// switch is also one chat line, so a screen reader hears it.
		if (isPermissionCycleKey(key)) {
			const next = nextPermissionMode(activePermMode);
			setTabPermMode(activeTabId, next);
			// What is shown is the mode the tab really has: a parent may hold it lower.
			const shown = permView(permHolderFor(activeTabId));
			addSystemMessage(permSwitchLine(shown.mode, shown.held));
			showPermToast({ tabId: activeTabId, ...shown });
			return;
		}

		// Escape: abort generation if processing, otherwise switch to chat tab or close view.
		// With per-tab agents, ESC aborts ONLY the active tab's loop. Other
		// tabs' in-flight runs keep going.
		if (key.escape) {
			// A highlighted mouse selection goes first (#4602).
			if (clearSelection()) return;
			// An open step list folds before Esc stops the turn (#5170).
			if (traceRowUp && traceOpen) {
				setTraceOpen(false);
				return;
			}
			const bangs = bangRunsRef.current.get(activeTabId);
			if (bangs && bangs.size > 0) {
				stopBangRuns(activeTabId);
				return;
			}
			if (isProcessing) {
				const running = agent ?? perTabAgents.getAgent(activeTabId);
				perTabAgents.abortTab(activeTabId);
				setIsProcessing(false);
				setActiveTool(null);
				setAgentRunningOnTab(activeTabId, false);
				// Steers the turn never took and queued follow-ups go back to the
				// input, to edit or resend (#3918 D1).
				const steers = [
					...(pendingSteersRef.current.get(activeTabId) ?? []),
					...(running?.takeQueuedSteers() ?? []),
				];
				pendingSteersRef.current.delete(activeTabId);
				const queued = messageQueuesRef.current.get(activeTabId) ?? [];
				messageQueuesRef.current.set(activeTabId, []);
				const back = [...steers, ...queued];
				if (back.length > 0) {
					setRestoreInput({ text: back.join("\n"), seq: Date.now() });
					addSystemMessage(
						`Generation interrupted. ${back.length === 1 ? "Your queued message is" : `${back.length} queued messages are`} back in the input.`,
					);
				} else {
					addSystemMessage("Generation interrupted.");
				}
			} else if (imageInput.currentImage && (viewMode === "chat" || viewMode === "onboarding")) {
				imageInput.removeImage();
			} else if (activeTabType !== "chat" && viewMode === "chat") {
				// In a non-chat tab, escape switches back to first chat tab
				const chatTab = workspaceTabs.tabs.find((t) => t.type === "chat");
				if (chatTab) workspaceTabs.switchTab(chatTab.id);
			} else if (viewMode !== "chat") {
				// If escaping from onboarding, also clear onboarding state
				if (viewMode === "onboarding") {
					setShowOnboarding(false);
					setOnboardingSelectChoices(null);
					setOnboardingProviderCheck(null);
					setOnboardingAgentDefault(null);
					onboardingManager.skipAll();
				}
				setViewMode("chat");
			}
		}
	});

	// Add system message helper
	// A setup question, asked by 8gent in the chat (lib/onboarding-chat.ts).
	const addSetupQuestion = useCallback((content: string) => {
		setMessages((prev) => [
			...prev,
			{ id: messageId("setup-q"), role: "assistant" as const, content, timestamp: new Date() },
		]);
	}, []);

	const addSystemMessage = useCallback((content: string) => {
		setMessages((prev) => [
			...prev,
			{
				id: messageId("system"),
				role: "system" as const,
				content,
				timestamp: new Date(),
			},
		]);
	}, []);

	// A saved name that looked like a key was reset at launch (#5098): say so once.
	useEffect(() => {
		const notice = takeNameScrubNotice();
		if (notice) addSystemMessage(notice);
	}, [addSystemMessage]);

	// Durable turns (docs/specs/DURABLE-TURNS.md): the ledger follows the session
	// `8gent --resume` reopens, and a turn a kill cut off mid-tool is reported once.
	const [durableOn, setDurableOn] = useState(isDurableEnabled);
	useEffect(() => {
		setDurableSession(activeSessionId);
		// Checks resolve paths and run git where the session's 8gent works (its Agent uses process.cwd()).
		setDurableRoot(process.cwd());
		if (!durableOn || !activeSessionId) return;
		// Slice 2: a turn cut off with no tool open (killed mid model call, 4G drop
		// mid-stream) is offered "continue where it stopped", its partial text kept.
		// Slice 3: calls already on disk are closed, a build change is said first.
		const notice =
			cutOffNotice(lastTurn(activeSessionId)) ??
			durableResumeNotice(activeSessionId, isReadOnlyTool);
		if (notice) addSystemMessage(notice);
	}, [activeSessionId, durableOn, addSystemMessage]);
	// Denials from before a crash (#4821): shown as denied, asked again in every mode.
	useEffect(() => {
		const pm = getPermissionManager();
		const denied = pm.setDenialSession(activeSessionId);
		if (denied.length > 0) addSystemMessage(denialNotice(denied).join("\n"));
		if (pm.isDenialRecordUnreadable()) addSystemMessage(UNREADABLE_DENIALS_NOTICE);
		// A new session in this tab never inherits the previous session's go-back offer.
		resumeAskRef.current = null;
		// An interrupted turn: the active tab drops to the stricter of its mode and Ask.
		if (!activeSessionId || !wasInterrupted(activeSessionId)) return;
		const tab = activeTabIdRef.current;
		const holder = permHolderFor(tab);
		const start = resumeLaunchMode({ launch: holder.mode, interrupted: true });
		if (!start.clamped) return;
		resumeAskRef.current = { tab, mode: start.mode, yolo: holder.persistent === true };
		setTabPermMode(tab, start.mode);
		addSystemMessage(
			`The last turn in this session was cut off, so this tab resumed in ${permissionModeLabel(start.mode)}. You will be asked once to go back.`,
		);
	}, [activeSessionId, addSystemMessage, permHolderFor, setTabPermMode]);
	const submitRef = useRef<
		((text: string, tabId?: string, mode?: "steer" | "followUp") => Promise<void>) | null
	>(null);

	// Android (#4706): spoken replies via termux-tts-speak; a missing tool says so in the chat, not on stderr.
	useEffect(() => {
		if (isAndroidHost()) installTermuxTTSEngine(addSystemMessage);
	}, [addSystemMessage]);

	// A cloud call is never silent (#4607): one line naming the provider and why.
	useEffect(() => {
		let off = () => {};
		import("../../../packages/providers/locality-wire.js")
			.then((m) => {
				off = m.onCloudNotice((msg) => addSystemMessage(msg));
			})
			.catch(() => {});
		return () => off();
	}, [addSystemMessage]);

	// Shared sessions (#3929). While linked, chat goes to a daemon session that
	// the 8gent Browser panel (or another TUI) can sit on too, and this TUI shows
	// what they send. Unlinked, the TUI runs its own in-process 8gent as before.
	const setMessagesLatest = useRef(setMessages);
	setMessagesLatest.current = setMessages;
	const sharedSeq = useRef(0);
	const pushShared = useCallback((role: "user" | "assistant" | "system", content: string) => {
		const id = `shared-${Date.now()}-${sharedSeq.current++}`;
		setMessagesLatest.current((prev) => [...prev, { id, role, content, timestamp: new Date() }]);
	}, []);

	/**
	 * Leave the shared session. The daemon owns that session's file now, so the
	 * TUI's autosave moves to a fresh local session instead of writing over it
	 * (unless `startFresh` is false: the TUI is closing).
	 */
	const unlinkDaemon = useCallback(
		async (startFresh = true): Promise<string | null> => {
			const link = daemonLinkRef.current;
			if (!link) return null;
			daemonLinkRef.current = null;
			setDaemonAttached(false);
			const sid = link.client.sessionId;
			link.off();
			await link.client.detach().catch(() => {});
			link.client.close();
			if (startFresh) setActiveSessionId(sessionMgr.create().id);
			return sid;
		},
		[sessionMgr],
	);

	/** Join a daemon session (live, or past and restored), replacing the chat with its transcript. */
	const linkDaemonSession = useCallback(
		async (sessionId: string, auto = false): Promise<boolean> => {
			let client = daemonLinkRef.current?.client;
			try {
				if (!client) client = await DaemonSessionClient.connect();
				const attached = await client.attach(sessionId, "tui");
				// The Telegram home session has its own tab (and its own text sanitiser). A link that
				// lands on it here, by any route, would replace this tab's chat with unsanitised
				// Telegram text, so it is undone and sent to the Telegram tab (#4834).
				if (attached.home) {
					if (daemonLinkRef.current?.client === client) await unlinkDaemon();
					else client.close();
					addSystemMessage(
						"That is your 8gent's Telegram conversation: opening it in its own tab.",
					);
					void telegramTab.open();
					return false;
				}
				if (daemonLinkRef.current?.client !== client) {
					const off = client.onEvent((e) => {
						switch (e.kind) {
							case "user":
								pushShared("user", `[${surfaceLabel(e.channel)}] ${e.text}`);
								break;
							case "reply":
								pushShared("assistant", e.text);
								break;
							case "tool":
								pushShared("system", `8gent is using ${e.tool}`);
								break;
							case "error":
								pushShared("system", `8gent: ${e.text}`);
								break;
							case "reconnecting":
								pushShared(
									"system",
									"Reconnecting to your 8gent... Sending is paused until it is back.",
								);
								break;
							case "resynced":
								setMessages(
									e.transcript.map((m, i) => ({
										id: `shared-resynced-${i}`,
										role: (m.role === "user" ? "user" : "assistant") as "user" | "assistant",
										content: m.content,
										timestamp: new Date(),
									})) as Message[],
								);
								pushShared("system", "Reconnected to your 8gent.");
								break;
							case "ended":
								pushShared(
									"system",
									"The shared session ended. Back on this TUI's own 8gent; earlier turns are not in its context.",
								);
								void unlinkDaemon();
								break;
						}
					});
					daemonLinkRef.current = { client, off };
				}
				setDaemonAttached(true);
				setActiveSessionId(attached.sessionId);
				// Auto-attach on a fresh chat keeps what the person already sees (the welcome);
				// a session that has history shows that history, as an explicit attach does.
				if (auto && attached.transcript.length === 0) {
					addSystemMessage(
						"Attached to the 8gent daemon. /sessions detach goes back to this TUI's own 8gent.",
					);
					return true;
				}
				const restored = attached.transcript.map((m, i) => ({
					id: `shared-restored-${i}`,
					role: (m.role === "user" ? "user" : "assistant") as "user" | "assistant",
					content: m.content,
					timestamp: new Date(),
				}));
				setMessages(restored as Message[]);
				addSystemMessage(
					`Shared session ${attached.sessionId} (${surfaceLabel(attached.channel)})` +
						`${attached.restored ? ", restored from history" : ""}` +
						`${attached.truncated ? ", older messages not shown" : ""}.\n` +
						"Messages now go to the shared 8gent session. /sessions detach returns to this TUI's own 8gent.",
				);
				return true;
			} catch (err) {
				if (client && daemonLinkRef.current?.client !== client) client.close();
				if (auto) {
					addSystemMessage(
						`Could not attach to the 8gent daemon: ${err instanceof Error ? err.message : String(err)}. Running on this TUI's own 8gent.`,
					);
					return false;
				}
				addSystemMessage(
					`Could not open shared session ${sessionId}: ${err instanceof Error ? err.message : String(err)}.\nStart the daemon with \`8gent daemon\`, or use /resume for sessions on this machine.`,
				);
				return false;
			}
		},
		[addSystemMessage, pushShared, setMessages, unlinkDaemon],
	);
	useEffect(() => () => void unlinkDaemon(false), [unlinkDaemon]);

	// The Telegram tab (#4834): `/sessions attach home` opens one dedicated tab linked to
	// the 8gent's Telegram conversation. Only that tab is linked; no other tab is touched.
	// The host reads the latest tab functions through a ref, because the link outlives
	// the render that opened it.
	const telegramHostRef = useRef<TelegramTabHost | null>(null);
	const telegramTab = React.useMemo(() => {
		const host = (): TelegramTabHost => telegramHostRef.current as TelegramTabHost;
		return new TelegramTab({
			addTab: (title, data) => host().addTab(title, data),
			hasTab: (id) => host().hasTab(id),
			switchTab: (id) => host().switchTab(id),
			renameTab: (id, title) => host().renameTab(id, title),
			setMessages: (id, msgs) => host().setMessages(id, msgs),
			append: (id, msg) => host().append(id, msg),
			notify: (text) => host().notify(text),
		});
	}, []);
	useEffect(() => () => telegramTab.dispose(), [telegramTab]);
	// Closing the Telegram tab detaches it.
	useEffect(() => {
		telegramTab.tabsChanged();
	}, [workspaceTabs.tabs, telegramTab]);
	// EIGHT_TUI_SHARE=1: share this TUI's session through the daemon from the
	// start, so the 8gent Browser panel can pick "the TUI session" right away.
	const autoSharedRef = useRef(false);
	useEffect(() => {
		if (process.env.EIGHT_TUI_SHARE !== "1" || !activeSessionId || autoSharedRef.current) return;
		autoSharedRef.current = true;
		void linkDaemonSession(activeSessionId);
	}, [activeSessionId, linkDaemonSession]);
	// Auto-attach (#4829, epic #4792): when a local daemon answers, join it, once per run.
	// The first screen is already drawn; the probe is bounded (PROBE_BUDGET_MS) and silent
	// when nothing answers, so a TUI with no daemon behaves exactly as before. A detach
	// is final for the run (autoSharedRef stays true). Opt-in (EIGHT_TUI_DAEMON=auto) and
	// this machine only (8SO, #4830): off by default until approvals for daemon turns land.
	useEffect(() => {
		if (!activeSessionId || autoSharedRef.current) return;
		if (process.env.EIGHT_TUI_SHARE === "1" || !autoAttachAllowed()) return;
		autoSharedRef.current = true;
		const sid = activeSessionId;
		void (async () => {
			if (!(await probeDaemon(daemonHealthUrl()))) return;
			// Someone typed, or linked by hand, while the probe ran: do not replace their chat.
			if (daemonLinkRef.current || hasTypedTurn(messagesLatest.current)) return;
			await linkDaemonSession(sid, true);
		})();
	}, [activeSessionId, linkDaemonSession]);

	// Warn once per run when a provider still carries a plain-text key in
	// providers.json. Names only; the key itself is never read into a message.
	useEffect(() => {
		const pm = getProviderManager();
		for (const p of pm.listProviders()) pm.getApiKey(p.name);
		const plain = pm.takePlainKeyWarnings();
		if (plain.length > 0) {
			addSystemMessage(
				`providers.json holds a plain-text key for: ${plain.join(", ")}. Run /apikeys to move it into the keychain, then remove it from the file.`,
			);
		}
	}, [addSystemMessage]);

	// System One (on by default; EIGHT_SYSTEM_ONE=0 turns it off): its two
	// one-time notices (no judge, so rules and allowlist only; or which judge
	// is loading, and its size) land in the chat once each, not on stderr,
	// which would tear Ink's frame. Everything else about the judge is status.
	useEffect(() => {
		setSystemOneNoticeSink(addSystemMessage);
		return () => setSystemOneNoticeSink(null);
	}, [addSystemMessage]);
	// With the allowlist opted out (EIGHT_S1_ALLOWLIST=0), load the judge in
	// the background at startup so the user's first shell command is not the
	// one that waits for the model load. Otherwise, and with System One off,
	// startSystemOneWarmup returns null and nothing loads here.
	// Its state is status, so it lives in the footer, not the chat (#3090). A
	// failed load's reason reaches the person in the block message of the
	// shell command it refuses, which retries the load.
	const [judgeState, setJudgeState] = useState<JudgeState | undefined>(undefined);
	useEffect(() => {
		const warmup = startSystemOneWarmup();
		if (!warmup) return;
		setJudgeState("loading");
		warmup.then(
			() => setJudgeState("ready"),
			() => setJudgeState("failed"),
		);
	}, []);
	// Guarded (#3170) puts System One in front of this tab's shell commands
	// whatever the env says, so entering it warms the judge the same way.
	useEffect(() => {
		if (activePermMode !== "guarded") return;
		const warmup = startSystemOneWarmup(systemOneEnvFor("guarded"));
		if (!warmup) return;
		setJudgeState("loading");
		warmup.then(
			() => setJudgeState("ready"),
			() => setJudgeState("failed"),
		);
	}, [activePermMode]);
	// run_command without its OS boundary (#4013): the reason lives in the
	// footer, where the one stderr warning cannot be lost under Ink.
	const [sandboxOff, setSandboxOff] = useState<string | undefined>(undefined);
	// What a gate flagged on the last turn (#4510); cleared at the next prompt.
	const [verificationByTab, setVerificationByTab] = useState<
		Record<string, "unverified" | "tests_claimed_not_run" | undefined>
	>({});
	useEffect(() => {
		const status = runCommandSandboxStatus();
		if (!status.applied) setSandboxOff(sandboxFooterReason(status.reason));
		return onRunCommandUnsandboxed((s) => setSandboxOff(sandboxFooterReason(s.reason)));
	}, []);
	// A failed warm-up does not stick: the next gate call retries the load.
	// When a turn ends, a judge that has since answered clears "failed".
	useEffect(() => {
		if (judgeState === "failed" && !isProcessing && systemOneJudgeWarm()) setJudgeState("ready");
	}, [judgeState, isProcessing]);

	/**
	 * Append a message to a specific tab's history. Always updates
	 * tabMessagesRef so background tabs accumulate output silently. If the
	 * target tab is the active tab, also mirror to the foreground messages
	 * state so the user sees it live. This is the routing seam that makes
	 * concurrent per-tab agent runs not clobber each other.
	 *
	 * For the active tab we use a functional setMessagesRaw update so the
	 * initial welcome message (which lives only in foreground state on first
	 * render) is preserved when the per-tab buffer is still empty.
	 */
	const appendToTab = useCallback(
		(tabId: string, msg: Message) => {
			if (tabId === activeTabId) {
				setMessagesRaw((prev) => {
					const next = [...prev, msg];
					tabMessagesRef.current.set(tabId, next);
					return next;
				});
			} else {
				const cur = tabMessagesRef.current.get(tabId) ?? [];
				const next = [...cur, msg];
				tabMessagesRef.current.set(tabId, next);
			}
		},
		[activeTabId],
	);

	/** Replace one message's text in a tab, by id (the `!cmd` running line). */
	const appendToTabLatest = useRef(appendToTab);
	appendToTabLatest.current = appendToTab;
	const tabsLatest = useRef(workspaceTabs);
	tabsLatest.current = workspaceTabs;
	telegramHostRef.current = {
		addTab: (title, data) => {
			const tab = tabsLatest.current.addTab("chat", title, data);
			return tab ? { id: tab.id } : null;
		},
		hasTab: (id) => tabsLatest.current.tabs.some((t) => t.id === id),
		switchTab: (id) => tabsLatest.current.switchTab(id),
		renameTab: (id, title) => tabsLatest.current.renameTab(id, title),
		// Only the named tab's messages are written. The active tab's state is set as well
		// only when it is that tab; every other tab's buffer is never read or written here.
		setMessages: (id, msgs) => {
			tabMessagesRef.current.set(id, msgs as Message[]);
			if (id === activeTabIdRef.current) setMessagesRaw(msgs as Message[]);
		},
		append: (id, msg) => appendToTabLatest.current(id, msg as Message),
		notify: (text) => addSystemMessage(text),
	};

	/**
	 * Open or fold a compaction row's summary: by id (a tap), or the newest one
	 * (/compact show). False when the tab has no compaction row (#4958).
	 */
	const toggleCompaction = useCallback((id: string | null): boolean => {
		const tabId = activeTabIdRef.current;
		const list = tabMessagesRef.current.get(tabId) ?? [];
		let target = id;
		if (target === null) {
			for (let i = list.length - 1; i >= 0; i--) {
				if (list[i]?.compaction) {
					target = list[i]?.id ?? null;
					break;
				}
			}
		}
		if (target === null) return false;
		const flip = (msgs: Message[]) =>
			msgs.map((m) =>
				m.id === target && m.compaction
					? { ...m, compaction: { ...m.compaction, expanded: !m.compaction.expanded } }
					: m,
			);
		if (list.length > 0) tabMessagesRef.current.set(tabId, flip(list));
		setMessagesRaw((prev) => flip(prev));
		return true;
	}, []);

	const replaceInTab = useCallback((tabId: string, id: string, content: string) => {
		const swap = (list: Message[]) =>
			list.map((m) => (m.id === id ? { ...m, content, timestamp: new Date() } : m));
		const cur = tabMessagesRef.current.get(tabId);
		if (cur) tabMessagesRef.current.set(tabId, swap(cur));
		setMessagesRaw((prev) => (prev.some((m) => m.id === id) ? swap(prev) : prev));
	}, []);

	/**
	 * Build the AgentEventCallbacks bound to a specific tab id. Messages
	 * stream into that tab's buffer (visible only when it is active);
	 * narrator / activity-monitor / kanban side-effects are global and only
	 * fire when the event belongs to the active tab so background runs do
	 * not steal foreground attention.
	 */
	// The model each tab agent's last reroute named (#3102). Display only:
	// the reroute event lands before the agent's config.model self-corrects,
	// so this is what names the right model during the rerouted turn. Keyed
	// by agent, so an agent rebuilt for another model starts clean.
	const routedModelRef = useRef(new WeakMap<object, { model: string; provider: string }>());
	const routeNoticesRef = useRef(new Map<string, Set<string>>());
	// Retries made in each tab's current turn, so a final error can say how many (#4955).
	const retriesByTabRef = useRef(new Map<string, number>());
	const [, setRoutedTick] = useState(0);
	const getTabAgent = perTabAgents.getAgent;
	const changesFor = (tabId: string): SessionChanges => {
		let c = sessionChangesRef.current.get(tabId);
		if (!c) {
			c = new SessionChanges(() => getTabAgent(tabId)?.getWorkingDirectory() ?? process.cwd());
			sessionChangesRef.current.set(tabId, c);
		}
		return c;
	};
	const buildEventsForTab = useCallback(
		(tabId: string, tabTitle: string): AgentEventCallbacks => ({
			onRetry: (event) => {
				// A retry or failover, one line in turn order; counted so a final error can say how many (#4955).
				retriesByTabRef.current.set(tabId, (retriesByTabRef.current.get(tabId) ?? 0) + 1);
				const notice = retryNoticeOf(event);
				appendToTab(tabId, {
					id: messageId("retry"),
					role: "system" as const,
					content: noticeText(notice),
					timestamp: new Date(),
					notice,
				});
			},
			onGuard: (event) => {
				const notice = guardNoticeOf(event);
				appendToTab(tabId, {
					id: messageId("guard"),
					role: "system" as const,
					content: noticeText(notice),
					timestamp: new Date(),
					notice,
				});
			},
			onModelRouted: (event) => {
				const routedAgent = getTabAgent(tabId);
				if (!routedAgent) return;
				routedModelRef.current.set(routedAgent, { model: event.used, provider: event.provider });
				// Say so in the chat, once per route per tab, worded by reason (#4363).
				if (event.requested && event.requested !== event.used) {
					let shown = routeNoticesRef.current.get(tabId);
					if (!shown) routeNoticesRef.current.set(tabId, (shown = new Set()));
					const key = `${event.requested}>${event.provider}:${event.used}|${event.reason ?? ""}`;
					if (shouldShowRouteNotice(shown, key)) {
						appendToTab(tabId, {
							id: messageId("model-routed"),
							role: "system" as const,
							content: providerRouteNotice(
								event.requested,
								event.provider,
								event.used,
								event.reason,
							),
							timestamp: new Date(),
						});
					}
				}
				// Only the visible tab moves the bar: its reading is gated the same way.
				if (tabId === activeTabId) {
					setWindowTarget((prev) =>
						prev?.provider === event.provider && prev.model === event.used
							? prev
							: { provider: event.provider, model: event.used },
					);
				}
				setRoutedTick((n) => n + 1);
			},
			onToolStart: (event: AgentToolStartEvent) => {
				const isActive = tabId === activeTabId;
				changesFor(tabId).begin(
					event.toolCallId,
					event.toolName,
					event.args as Record<string, unknown> | undefined,
				);
				// update_plan carries the agent's own step statuses: the only
				// thing that may tick, fail or mark the current plan step.
				// A step whose box in the project's plan file is still open is
				// not ticked here either: update_plan refuses it (#4161).
				if (isActive && event.toolName === "update_plan") {
					const items = (event.args as { plan?: unknown } | undefined)?.plan;
					const file = findPlanFile(getTabAgent(tabId)?.getWorkingDirectory() ?? process.cwd());
					setPlanFile(planFileTally(file));
					if (Array.isArray(items))
						setPlanSteps((prev) => applyPlanUpdate(prev, holdOpenBoxes(items, file)));
				}
				if (isActive) {
					setActiveTool(event.toolName);
					setProcessingStage("executing");
					setStatus("executing");
					pushActivity(event.toolName, event.toolCallId, event.args);
					// Body-parts indicators light up on tool prefix match.
					// Background tabs don't disturb the foreground rail.
					markBodyPartStart(event.toolName);
				}
				logToolStart(tabId, tabTitle, event.toolName, event.toolCallId, event.args);

				kanbanTaskStart(tabId, tabTitle, event.toolName, event.toolCallId, event.args);

				if (isActive) {
					setKanbanBoard((prev) => {
						if (prev.inProgress.length === 0 && prev.ready.length > 0) {
							const [next, ...rest] = prev.ready;
							return { ...prev, ready: rest, inProgress: [next] };
						}
						return prev;
					});
					const narration = narrateToolStart(event.toolName, event.args);
					setNarratorText(narration);
					setTvTasks((prev) => [
						...prev.map((t) => (t.status === "active" ? { ...t, status: "done" as const } : t)),
						{
							id: event.toolCallId,
							title: narration,
							status: "active" as const,
						},
					]);
				}

				const argsPreview = JSON.stringify(event.args).slice(0, 80);
				appendToTab(tabId, {
					id: `tool-start-${event.toolCallId}`,
					role: "tool" as const,
					content: `→ ${event.toolName}(${argsPreview})`,
					timestamp: new Date(),
				});
			},
			onToolEnd: (event: AgentToolEndEvent) => {
				const isActive = tabId === activeTabId;
				// A tick in the plan file shows in the column as it lands (#4161).
				if (isActive && (event.toolName === "edit_file" || event.toolName === "write_file")) {
					setPlanFile(
						planFileTally(findPlanFile(getTabAgent(tabId)?.getWorkingDirectory() ?? process.cwd())),
					);
				}
				if (isActive) {
					setToolCount((prev) => prev + 1);
					// Trigger the brief flash-back-to-idle on the matching part.
					markBodyPartEnd(event.toolName);
				}
				completeActivity(event.toolCallId, event.success !== false, event.durationMs || 0);
				logToolEnd(
					event.toolCallId,
					event.success !== false,
					event.durationMs || 0,
					event.resultPreview,
				);

				kanbanTaskComplete(event.toolCallId, event.success !== false, event.durationMs || 0);

				const isFailure =
					!event.success ||
					(event.resultPreview?.startsWith("Exit code ") &&
						!event.resultPreview.startsWith("Exit code 0"));

				if (isActive) {
					setNarratorText(narrateToolEnd(event.toolName, !isFailure, event.durationMs));
					setTvTasks((prev) =>
						prev.map((t) =>
							t.id === event.toolCallId
								? {
										...t,
										status: isFailure ? ("error" as const) : ("done" as const),
										duration: event.durationMs,
										details: isFailure ? event.resultPreview?.slice(0, 120) : undefined,
									}
								: t,
						),
					);
					setActiveTool(null);
					setKanbanBoard((prev) => {
						if (prev.inProgress.length > 0) {
							const [completed, ...rest] = prev.inProgress;
							const nextReady = prev.ready.length > 0 ? [prev.ready[0]] : [];
							const remainingReady = prev.ready.slice(nextReady.length > 0 ? 1 : 0);
							const pullFromBacklog =
								remainingReady.length < 2 && prev.backlog.length > 0 ? [prev.backlog[0]] : [];
							const remainingBacklog =
								pullFromBacklog.length > 0 ? prev.backlog.slice(1) : prev.backlog;
							return {
								backlog: remainingBacklog,
								ready: [...remainingReady, ...pullFromBacklog],
								inProgress: [...rest, ...nextReady],
								done: [...prev.done, completed],
							};
						}
						if (prev.ready.length > 0) {
							const [first, ...rest] = prev.ready;
							return { ...prev, ready: rest, done: [...prev.done, first] };
						}
						return prev;
					});
				}

				const isRealFailure =
					!event.success ||
					(event.resultPreview?.startsWith("Exit code ") &&
						!event.resultPreview.startsWith("Exit code 0"));
				const duration = event.durationMs > 0 ? ` (${(event.durationMs / 1000).toFixed(1)}s)` : "";
				let content: string;
				if (isRealFailure && event.resultPreview) {
					const errMsg = event.resultPreview.slice(0, 120).split("\n").slice(0, 2).join(" ");
					content = `  ✗ ${errMsg}${duration}`;
				} else {
					content = `  ✓${duration}`;
				}
				appendToTab(tabId, {
					id: `tool-end-${event.toolCallId}`,
					role: "tool" as const,
					content,
					timestamp: new Date(),
					toolSuccess: !isRealFailure,
					toolTrail: toTrailEntry(event),
				});
				// The change itself, right under the "Edited" row (break: no diff after an edit).
				const inlineDiff = changesFor(tabId).finish(event.toolCallId, !isRealFailure);
				if (inlineDiff) {
					appendToTab(tabId, {
						id: `tool-diff-${event.toolCallId}`,
						role: "system" as const,
						content: inlineDiff,
						timestamp: new Date(),
					});
				}
			},
			onStall: ({ silentSeconds, model }) => {
				// Say which model is quiet, once per quiet spell (break 12).
				const waitLine = waitNoticeGateRef.current(tabId, { silentSeconds, model });
				if (waitLine)
					appendToTabLatest.current(tabId, {
						id: messageId("wait"),
						role: "system",
						content: waitLine,
						timestamp: new Date(),
					});
				if (tabId !== activeTabId) return;
				setNarratorText(
					silentSeconds === null
						? ""
						: `no reply for ${silentSeconds} s, still waiting (Esc to stop)`,
				);
			},
			onStepStart: (event) => {
				logStepStart(tabId, tabTitle, event.stepNumber, event.provider, event.model);
			},
			onCompaction: (r) => {
				// The row lands in the tab that compacted, in turn order; the meter
				// blanks only for the tab in front (#4956, #4958).
				if (tabId === activeTabId) setContextStale(true);
				appendToTabLatest.current(tabId, {
					id: messageId("compaction"),
					role: "system",
					content: compactReport(r),
					timestamp: new Date(),
					compaction: {
						tokensBefore: r.tokensBefore,
						tokensAfter: r.tokensAfter,
						messagesRemoved: r.messagesRemoved,
						summary: r.summary,
						filesRead: r.filesRead,
						filesModified: r.filesModified,
						expanded: false,
					},
				});
			},
			onStepFinish: (event: AgentStepEvent) => {
				const isActive = tabId === activeTabId;
				if (isActive) {
					setStepCount((prev) => prev + 1);
					setTotalTokens((prev) => prev + event.usage.totalTokens);
					refreshLocalChip();
					// What the last request held, not a running sum. An all-zero
					// synthetic event measured nothing: keep the last reading.
					const measured = stepContextUsed(event.usage);
					if (measured !== null) {
						setContextUsed(measured);
						setContextStale(false);
					}
					if (event.tokensPerSecond && event.tokensPerSecond > 0) {
						// Same EWMA shape as packages/ai/agent.ts so the TUI
						// reading matches what self_inspect reports to the agent.
						setTokensPerSecond((prev) =>
							prev === 0 ? event.tokensPerSecond! : prev * 0.7 + event.tokensPerSecond! * 0.3,
						);
					}
				}
				logStep(
					tabId,
					tabTitle,
					event.stepNumber,
					event.usage.totalTokens,
					event.text,
					event.usage,
				);

				if (isActive && event.text?.trim()) {
					const planMatch = event.text.match(/PLAN:\s/i);
					if (planMatch) {
						setNarratorText(narratePlan(event.text));
					} else {
						setNarratorText(narrateStep(event.text));
					}
				}

				// Only surface step-0 reasoning text as a system bubble when the
				// step had tool calls — that means the text is intermediate
				// reasoning the model emitted while choosing tools, and we want
				// to show it. When step 0 has NO tool calls, `event.text` IS the
				// final assistant reply; agent.chat() returns it and we render it
				// as the assistant bubble at the chat boundary, so pushing it
				// here would double-render the same content (greyish system bubble
				// followed by the cyan assistant bubble).
				if (event.text?.trim() && event.stepNumber === 0 && (event.toolCalls?.length ?? 0) > 0) {
					const t = event.text.trim();
					appendToTab(tabId, {
						id: messageId("system-step0"),
						role: "system" as const,
						content: t.length > 720 ? `${t.slice(0, 717)}...` : t,
						timestamp: new Date(),
					});
				}

				if (isActive && event.text?.trim()) {
					// The only source of plan steps is the plan the agent itself
					// wrote in this run. Nothing is guessed from the user's words.
					const planLines = planStepsFromText(event.text);
					if (planLines.length > 0) {
						const steps = planLines.map((description, i) => ({
							id: `plan-${Date.now()}-${i}`,
							description,
							tool: "auto",
							input: {},
							priority: planLines.length - i,
							confidence: 1,
							category: "plan" as const,
							predictedAt: new Date(),
							basedOn: [`step-${event.stepNumber}`],
						}));
						setKanbanBoard({
							backlog: steps.slice(3) as any,
							ready: steps.slice(0, 3) as any,
							inProgress: [],
							done: [],
						});
						setPredictedSteps(steps);
						setPlanNextStep(steps[0]?.description || null);
						setPlanSteps((prev) => mergePlanText(prev, planLines));
						setProcessingStage("executing");
					}
				}

				if (isActive) {
					const stepToolCalls = event.toolCalls ?? [];
					if (stepToolCalls.length > 0) {
						setProcessingStage("executing");
						setStatus("executing");
					} else {
						setProcessingStage("toolshed");
						setStatus("thinking");
					}
				}
			},
			onEvidence: (event: AgentEvidenceEvent) => {
				const icon = event.verified ? "✓" : "✗";
				const label = event.type.replace(/_/g, " ");
				let desc = event.description;
				if (event.path) {
					const basename = event.path.split("/").pop() || event.path;
					desc = basename;
				} else if (event.command) {
					desc = event.command.slice(0, 40);
				}
				appendToTab(tabId, {
					id: `evidence-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
					role: "tool" as const,
					content: `  ${icon} ${label}: ${desc}`,
					timestamp: new Date(),
					toolSuccess: event.verified,
				});
			},
			onEvidenceSummary: (event: AgentEvidenceSummaryEvent) => {
				if (tabId === activeTabId) {
					setEvidenceSummary(event);
				}
				if (event.total > 0) {
					appendToTab(tabId, {
						id: messageId("evidence-summary"),
						role: "system" as const,
						content: `[Evidence: ${event.verified}/${event.total} verified]`,
						timestamp: new Date(),
						toolSuccess: event.failed === 0,
					});
				}
			},
		}),
		[
			activeTabId,
			appendToTab,
			getTabAgent,
			kanbanTaskStart,
			kanbanTaskComplete,
			markBodyPartStart,
			markBodyPartEnd,
		],
	);

	// One shared readiness probe per provider/model (see createReadinessCache)
	// and the last readiness notice shown, so a re-running effect neither
	// starves the probe nor repeats the same line.
	const readinessCacheRef = useRef(createReadinessCache());
	// The model/runtime each tab agent was BUILT for (#3084). The agent's own
	// config.model can self-correct after a reroute; reuse compares against this.
	const builtSpecRef = useRef(new WeakMap<object, { model: string; runtime: string }>());
	// Push the focused tab's window into that tab's 8gent so compaction uses it. The detected
	// reading is pushed only while it belongs to the model this 8gent was built for.
	useEffect(() => {
		if (!agent || perTabAgents.getAgent(activeTabId) !== agent) return;
		const spec = builtSpecRef.current.get(agent);
		const detectedFits =
			spec && windowTarget && contextWindow
				? spec.model === windowTarget.model && spec.runtime === windowTarget.provider
				: false;
		agent.setContextWindow({
			override: tabOverrides[activeTabId] ?? null,
			...(detectedFits ? { detected: contextWindow?.window ?? null } : {}),
		});
	}, [agent, activeTabId, tabOverrides, windowTarget, contextWindow, perTabAgents]);
	const lastReadinessNoticeRef = useRef("");
	// Why the tab's 8gent cannot start, when init knows (#4218). The send path
	// shows it instead of "wait a moment", which never fixes a missing key.
	const notReadyReasonRef = useRef<string | null>(null);
	// Set when agent init found no local provider answering (T5). The "no
	// model" card shows it as its reason line, in place of the chat notice
	// that used to repeat on each provider and push the setup card away.
	const [unreachableNote, setUnreachableNote] = useState<string | null>(null);
	// Bumped to retry agent init after an attempt ended not ready, so a
	// provider started after launch is still picked up. Until #3087 that
	// happened by accident: the effect re-ran on every render.
	const [initRetry, setInitRetry] = useState(0);
	// The last agent build's result and what it was for (tab, provider,
	// model): a fact for lib/readiness.ts, never a "ready" flag (#3290). A
	// result for another tab or spec does not count, so a switch reads
	// "checking" until its own time-bounded build ends.
	const [buildFact, setBuildFact] = useState<{ key: string; notice: string | null } | null>(null);

	// Initialize agent for the active tab. Each chat tab owns its own Agent
	// instance; the active-tab agent is mirrored into local `agent`/`agentReady`
	// state so voice-chat / status-bar reads stay tab-correct without
	// re-wiring those subsystems.
	// react-doctor-disable-next-line react-doctor/no-cascading-set-state
	// react-doctor-disable-next-line react-doctor/no-effect-chain
	useEffect(() => {
		let cancelled = false;
		let retryTimer: ReturnType<typeof setTimeout> | undefined;
		const retryLater = () => {
			if (cancelled) return;
			retryTimer = setTimeout(() => setInitRetry((n) => n + 1), READINESS_RETRY_MS);
		};
		// A fallback notice passes `fallback` and is gated per (from, to) for the
		// session (#4754); other notices keep the last-line check.
		const notify = (tabId: string, content: string, fallback?: { from: string; to: string }) => {
			if (fallback) {
				if (!fallbackNoticeGateRef.current(fallback.from, fallback.to)) return;
			} else if (lastReadinessNoticeRef.current === content) return;
			lastReadinessNoticeRef.current = content;
			appendToTab(tabId, {
				id: messageId("provider-readiness"),
				role: "system" as const,
				content,
				timestamp: new Date(),
			});
		};
		// Local provider down, exactly one hosted key: use it, say so once, and let this
		// effect re-run on it (#4720). Never for a --provider launch, never for a hosted
		// active provider.
		const switchToOnlyRunnable = async (tabId: string): Promise<boolean> => {
			if (
				cliProviderRequestedRef.current !== undefined &&
				currentProvider === cliProviderRequestedRef.current
			)
				return false;
			const target = await autoSwitchTarget(currentProvider);
			if (!target || cancelled) return false;
			userChoseRef.current = target.provider;
			setUnreachableNote(null);
			notify(tabId, target.line, {
				from: currentProvider,
				to: `${target.provider}/${target.model}`,
			});
			setCurrentProvider(target.provider);
			setCurrentModel(target.model);
			return true;
		};
		const initAgent = async () => {
			// Same tab id as the render-side key, so the two always match.
			const buildKey = readinessBuildKey(activeTabId, currentProvider, currentModel);
			// A cancelled (superseded) attempt writes nothing: a late, stale
			// result must not overwrite the current attempt's slot.
			const built = () => {
				if (cancelled) return;
				setBuildFact({ key: buildKey, notice: null });
				// A build that checked this provider supersedes its last turn error.
				setTurnError((prev) => (prev?.provider === currentProvider ? null : prev));
			};
			const waiting = (notice: string) => {
				if (cancelled) return;
				setBuildFact({ key: buildKey, notice });
			};
			try {
				notReadyReasonRef.current = null;
				// A provider with no key can never start, so say so once and stop:
				// no retry, since keys.env is read at launch (#4218).
				const _keyNotice =
					missingKeyNotice(
						currentProvider,
						Boolean(sessionApiKey(providerToRuntime(currentProvider))),
					) ?? registryKeyNotice(currentProvider, getProviderManager());
				// A key the provider itself refused on its model list stops here too: the
				// recorded models would otherwise let a turn start and fail with a bare count.
				const _rejectedNotice =
					_keyNotice ??
					keyRejectedNotice(
						getProviderManager().getProvider(currentProvider)?.displayName || currentProvider,
						currentProvider,
						modelListErrorRef.current,
					);
				if (_rejectedNotice) {
					setAgent(null);
					setAgentReady(false);
					notReadyReasonRef.current = _rejectedNotice;
					notify(workspaceTabs.activeTab?.id || "default", _rejectedNotice);
					return;
				}
				// Bounded readiness gate. A local provider whose port accepts TCP
				// but never answers used to leave this init awaiting forever, so
				// the tab never became ready and nothing said why. Probe first;
				// if it is down, fall back to the next healthy local provider.
				const _gateTabId = workspaceTabs.activeTab?.id || "default";
				const decision = await readinessCacheRef.current({
					provider: currentProvider,
					model: currentModel,
					// A launch --provider is never swapped for another provider (#3746).
					pinned:
						cliProviderRequestedRef.current !== undefined &&
						currentProvider === cliProviderRequestedRef.current,
				});
				if (cancelled) return;
				if (decision.kind !== "none") setUnreachableNote(null);
				if (decision.kind === "fallback") {
					notify(_gateTabId, decision.notice, {
						from: currentProvider,
						to: `${decision.provider}/${decision.model}`,
					});
					setCurrentProvider(decision.provider);
					setCurrentModel(decision.model);
					return; // Re-triggers this effect on the healthy provider.
				}
				if (decision.kind === "none") {
					if (await switchToOnlyRunnable(_gateTabId)) return;
					setAgentReady(false);
					const label =
						localProviderEndpoints().find((e) => e.provider === decision.from)?.label ??
						decision.from;
					const _line = unreachableLine(label, decision.fromAddress, decision.reason);
					setUnreachableNote(_line);
					notReadyReasonRef.current = `${_line}\nStart it, or pick another provider with /provider.`;
					retryLater();
					return;
				}

				// This provider checked healthy: a later fallback away from it is news again (#4787).
				fallbackNoticeGateRef.current.clear(currentProvider);

				// Auto-assign router slots from actually available models
				if (currentProvider === "ollama") {
					const router = getTaskRouter();
					const _changes = await router.autoAssign();
					if (cancelled) return;
					// If current model is empty, use whatever autoAssign found
					if (!currentModel) {
						const cfg = router.getConfig();
						if (cfg.defaultModel.model) {
							setCurrentModel(cfg.defaultModel.model);
							return; // Will re-trigger this effect with the new model
						}
					}
				}

				const _activeTab = workspaceTabs.activeTab;
				const _initTabId = _activeTab?.id || "default";
				const _initTabTitle = _activeTab?.title || "Chat";

				// Reuse existing per-tab agent only if BOTH its model and its runtime
				// still match. Checking the model alone let an agent built with a
				// stale runtime (e.g. ollama) survive a provider switch to lmstudio,
				// so the turn ran against the wrong engine. Otherwise abort + drop
				// and rebuild with the current spec.
				const _wantRuntime = providerToRuntime(currentProvider);
				const _existing = perTabAgents.getAgent(_initTabId);
				if (_existing) {
					const _cfg = (
						_existing as unknown as {
							config?: { model?: string; runtime?: string };
						}
					).config;
					// Compare the spec the agent was built for, not its live config: a
					// reroute self-corrects config.model, and dropping the agent then
					// discarded the finished turn's reply (#3084).
					const _built = builtSpecRef.current.get(_existing) ?? {
						model: _cfg?.model,
						runtime: _cfg?.runtime,
					};
					if (canReuseTabAgent(_built, { model: currentModel, runtime: _wantRuntime })) {
						// After a hosted turn could not reach the provider, a reused
						// agent is checked again rather than taken on trust (#3290).
						if (turnErrorRef.current?.provider === currentProvider) {
							const check = await withTimeout(_existing.readiness(), PROBE_TIMEOUT_MS * 2, {
								ok: false,
							});
							if (cancelled) return;
							if (!check.ok) {
								waiting(`${currentProvider} ${check.reason ?? "did not report ready."}`);
								retryLater();
								return;
							}
						}
						setAgent(_existing);
						setAgentReady(true);
						built();
						return;
					}
					// The rebuild ends the turn on the old agent: steers it never took go
					// to the next turn, and the tab is idle until then (#178).
					const undelivered = _existing.takeQueuedSteers();
					if (undelivered.length > 0)
						pendingSteersRef.current.set(_initTabId, [
							...(pendingSteersRef.current.get(_initTabId) ?? []),
							...undelivered,
						]);
					chatStartedTabsRef.current.delete(_initTabId);
					perTabAgents.removeTabAgent(_initTabId);
				}

				// Build with the runtime resolved above via the single shared
				// authority so the turn-serving agent always honours the active
				// (CLI / settings) provider instead of silently defaulting to ollama.
				const runtime = _wantRuntime;

				// auto:free names no real model: resolve it to a live ":free" id,
				// and stop with the reason rather than run a paid one (#3289).
				if (!currentModel.trim()) {
					// Right after /provider the model is empty while that provider's live list
					// is still loading: autoSelectModel fills it, and this effect runs again.
					// Only a loaded, empty list is a reason to stop (#4682).
					if (!emptyModelFinal) {
						setAgent(null);
						setAgentReady(false);
						return;
					}
					// Key is present (checked above), so say why the list is empty (#4598).
					const _cfg = getProviderManager().getProvider(currentProvider);
					const _empty = modelListFailureNotice(
						_cfg?.displayName || currentProvider,
						modelListErrorRef.current,
					);
					setAgent(null);
					setAgentReady(false);
					waiting(_empty);
					notReadyReasonRef.current = _empty;
					notify(_initTabId, _empty);
					retryLater();
					return;
				}
				const _plan = await planAgentBuild(currentProvider, currentModel);
				if (cancelled) return;
				if (_plan.kind === "wait") {
					setAgent(null);
					setAgentReady(false);
					waiting(_plan.notice);
					notReadyReasonRef.current = _plan.notice;
					notify(_initTabId, _plan.notice);
					retryLater();
					return;
				}

				const newAgent = new Agent({
					model: _plan.model,
					runtime,
					workingDirectory: process.cwd(),
					maxTurns: 50,
					tabVoice: tabVoices.assign(_initTabId),
					// Only the runtime's own key: an OpenRouter key must never reach
					// an ollama or LM Studio host (#3261).
					apiKey: sessionApiKey(runtime),
					// A launch --provider names the provider: while the tab is on it, a
					// provider error ends the turn instead of moving to another (#3746).
					providerPinned:
						cliProviderRequestedRef.current !== undefined &&
						currentProvider === cliProviderRequestedRef.current,
					events: buildEventsForTab(_initTabId, _initTabTitle),
					// The tab's role decides the local tool set: only the
					// Orchestrator gets spawn_agent / check_agent / list_agents (#3095).
					role: tabAgentRole(_activeTab?.data),
					// The tab's permission mode, shared: Shift+Tab reaches this agent's
					// next tool call, and a rebuilt agent keeps the tab's mode (#3170).
					permission: permHolderFor(_initTabId),
				});
				builtSpecRef.current.set(newAgent, { model: currentModel, runtime });
				// Belt and braces: the client's own check has no bound, so cap it.
				const _check = await withTimeout(newAgent.readiness(), PROBE_TIMEOUT_MS * 2, { ok: false });
				if (cancelled) return;
				// A slow probe of a hosted provider does not refuse the user's
				// message: the real request has its own timeout and reports its
				// own error. Local providers still gate.
				if (_check.ok || !shouldGateOnReadiness(currentProvider)) {
					perTabAgents.setAgent(_initTabId, newAgent);
					applyRestoredHistory(_initTabId, newAgent);
					setAgent(newAgent);
					setAgentReady(true);
					built();
					try {
						const loraDir = require("node:path").join(
							require("node:os").homedir(),
							".8gent",
							"personal-lora",
						);
						const configPath = require("node:path").join(
							require("node:os").homedir(),
							".8gent",
							"config.json",
						);
						const fs = require("node:fs");
						if (fs.existsSync(loraDir) && fs.existsSync(configPath)) {
							const cfg = JSON.parse(fs.readFileSync(configPath, "utf-8"));
							if (cfg.personal?.autoRetrain !== false) {
								appendToTab(_initTabId, {
									id: messageId("personal-lora"),
									role: "system" as const,
									content: `Personal LoRA detected. Loaded on top of ${currentModel}.`,
									timestamp: new Date(),
								});
							}
						}
					} catch {}
				} else {
					if (await switchToOnlyRunnable(_initTabId)) return;
					setAgent(null);
					setAgentReady(false);
					waiting(`${currentProvider} ${_check.reason ?? "did not report ready."}`);
					retryLater();
					notReadyReasonRef.current = `Provider ${currentProvider} (${currentModel}) did not report ready within ${(PROBE_TIMEOUT_MS * 2) / 1000}s. Nothing will run until it does. Check it, or pick another with /provider.`;
					notify(_initTabId, notReadyReasonRef.current);
				}
			} catch (err) {
				setAgentReady(false);
				waiting(`${currentProvider} failed to start.`);
				console.error("Agent init error:", err);
				retryLater();
			}
		};
		initAgent();
		return () => {
			cancelled = true;
			clearTimeout(retryTimer);
		};
	}, [currentModel, currentProvider, activeTabId, buildEventsForTab, initRetry, emptyModelFinal]);

	// When the active tab changes, surface its existing Agent (if any) into
	// the foreground `agent` ref so ESC / voice-chat / status reads stay
	// correct. The init effect above will build one when provider/model
	// resolve for tabs that haven't submitted yet.
	useEffect(() => {
		const existing = perTabAgents.getAgent(activeTabId);
		if (existing) {
			setAgent(existing);
			setAgentReady(true);
		}
	}, [activeTabId]);

	// Check onboarding status on mount
	// react-doctor-disable-next-line react-doctor/no-cascading-set-state
	useEffect(() => {
		const checkOnboarding = async () => {
			// Auto-detect environment (git config, ollama models, gh auth,
			// LM Studio). Every probe is bounded, and the setup does not wait on
			// them: an unreachable OLLAMA_HOST held the welcome back 60 s (#3115).
			// The welcome shows at once with a "checking" line and fills in below.
			const detection = onboardingManager.detect();

			if (cliAutoApprove && onboardingManager.needsOnboarding()) {
				onboardingManager.skipAll();
				return;
			}

			if (onboardingManager.needsOnboarding()) {
				setShowOnboarding(true);
				setViewMode("onboarding");
				setOnboardingTotalSteps(onboardingManager.getTotalSteps());
				const question = onboardingManager.getNextQuestion();
				if (question) {
					applyOnboardingQuestion(question);
					setOnboardingSteps([{ question: question.question, status: "active" }]);
					setOnboardingStepIndex(0);
					// Speak the first question (first line only, gated by voice.outputEnabled)
					speakOnboardingLine(question.question, onboardingManager.getUser()?.preferences?.voice);
					// Use setMessages directly to avoid stale closure issue. The
					// setup greeting replaces the launch greeting: one hello, not two.
					setMessages((prev) => [
						...prev.filter((m) => !m.id.startsWith("welcome")),
						{
							// 8gent asks: setup questions are its own words, drawn as
							// its messages, not as dim system notices.
							id: `${SETUP_WELCOME_ID}${Date.now()}`,
							role: "assistant" as const,
							// One greeting (the question opens with it), then one quiet
							// line on how to skip. Intro audit #12: fewer labels first.
							content: `${question.question}\n\n${SETUP_SKIP_HINT}`,
							timestamp: new Date(),
						},
					]);
					// Detection landed: redraw the welcome with what it found, or
					// with "could not be reached". Only while the welcome is still
					// the open step; once the person has moved on it stays as read.
					await detection;
					const settled = onboardingManager.getNextQuestion();
					if (settled && settled.step === question.step) {
						applyOnboardingQuestion(settled);
						setOnboardingSteps((prev) =>
							prev.map((st, i) => (i === 0 ? { ...st, question: settled.question } : st)),
						);
						setMessages((prev) =>
							prev.map((m) =>
								m.id.startsWith(SETUP_WELCOME_ID)
									? { ...m, content: `${settled.question}\n\n${SETUP_SKIP_HINT}` }
									: m,
							),
						);
					}
				}
				return;
			}
			// Not a first run: the clarification question may use what detection
			// found, so it waits for it, as before.
			await detection;
			if (onboardingManager.shouldAskClarification()) {
				const clarification = onboardingManager.getClarificationQuestion();
				if (clarification) {
					// The next thing typed is the answer: it goes to the profile,
					// not the model (#3026). See handleSubmit.
					setNameQuestionOpen(true);
					setMessages((prev) => [
						...prev,
						{
							id: messageId("clarify"),
							role: "system" as const,
							content: `Quick question: ${clarification}`,
							timestamp: new Date(),
						},
					]);
				}
			}
		};
		checkOnboarding();
	}, [onboardingManager, cliAutoApprove, applyOnboardingQuestion]);

	// Handle /vision command — manage vision & OCR model settings
	const handleVisionCommand = useCallback(
		async (args: string[]) => {
			const {
				loadVisionConfig,
				saveVisionConfig,
				findVisionModel,
				findOCRModel,
				getRecommendedOCRModels,
			} = await import("../../../packages/eight/vision-router.js");
			const config = loadVisionConfig();

			const sub = args[0]?.toLowerCase();

			if (!sub || sub === "status") {
				// Show current vision config and available models
				const visionResult = await findVisionModel({
					taskType: "general",
					config,
				});
				const ocrResult = await findOCRModel();
				const available = visionResult.allAvailable;
				const ocrAvailable = ocrResult.allAvailable.filter((m: any) => m.ocrSpecialized);

				addSystemMessage(
					`Vision Settings:\n  Enabled: ${config.enabled ? "yes" : "no"}\n  Provider: ${config.provider}\n  Default model: ${config.defaultModel}\n  OCR model: ${config.ocrModel}\n  Prefer local: ${config.preferLocal ? "yes" : "no"}\n  Timeout: ${config.timeout}ms\n\nActive Vision: ${visionResult.model?.displayName || "none"}\nActive OCR: ${ocrResult.model?.displayName || "none"}\n\nAvailable vision models (${available.length}):\n${
						available.length > 0
							? available
									.map(
										(m: any) =>
											`  ${m.ocrSpecialized ? "[OCR]" : "[VIS]"} ${m.displayName} ${m.free ? "(free)" : ""}`,
									)
									.join("\n")
							// local-first-gate: optin /vision status names a model the person can pull; nothing is installed here
							: "  None found locally. Try: ollama pull qwen2.5-vl"
					}\n\nCommands:\n  /vision model <name>   Set default vision model\n  /vision ocr <name>     Set OCR model (or "auto")\n  /vision on|off         Enable/disable vision\n  /vision pull           Show recommended models to pull`,
				);
			} else if (sub === "model" && args[1]) {
				const model = args.slice(1).join(" ");
				saveVisionConfig({ defaultModel: model });
				addSystemMessage(
					`Vision model set to: ${model}\nThis will be used for image description tasks.`,
				);
			} else if (sub === "ocr" && args[1]) {
				const model = args.slice(1).join(" ");
				saveVisionConfig({ ocrModel: model });
				addSystemMessage(
					`OCR model set to: ${model}\n${model === "auto" ? "Will auto-discover the best OCR model." : "This will be used for text extraction tasks."}`,
				);
			} else if (sub === "on" || sub === "enable") {
				saveVisionConfig({ enabled: true });
				addSystemMessage("Vision enabled.");
			} else if (sub === "off" || sub === "disable") {
				saveVisionConfig({ enabled: false });
				addSystemMessage("Vision disabled. Images will not be interpreted.");
			} else if (sub === "local") {
				saveVisionConfig({ preferLocal: true, provider: "ollama" });
				addSystemMessage("Vision set to local-only (Ollama). Free and private.");
			} else if (sub === "cloud" || sub === "openrouter") {
				saveVisionConfig({ preferLocal: false, provider: "openrouter" });
				addSystemMessage("Vision set to cloud (OpenRouter). Includes free models.");
			} else if (sub === "pull") {
				const recommended = getRecommendedOCRModels();
				// local-first-gate: optin /vision pull lists the models a person can pull; the person asked for the list and nothing is installed here
				const GENERAL_VISION_PULLS = `\n\nGeneral vision (default):\n  ollama pull qwen2.5-vl     Best general vision + OCR (~5GB)\n  ollama pull minicpm-v      Mobile-friendly (~5GB)\n  ollama pull llava          Classic, widely supported (~4GB)\n  ollama pull moondream      Tiny and fast (~1.7GB)`;
				addSystemMessage(
					`Recommended vision/OCR models to pull:\n\n${recommended
						// local-first-gate: optin as above
						.map((m: any) => `  ollama pull ${m.model}  ${m.description} (${m.size})`)
						.join(
							"\n",
						)}${GENERAL_VISION_PULLS}`,
				);
			} else {
				addSystemMessage(
					`Unknown vision subcommand: "${sub}"\nUsage: /vision [status|model|ocr|on|off|local|cloud|pull]`,
				);
			}
		},
		[addSystemMessage],
	);

	// Handle slash commands. Async so individual cases (e.g. /spawn with
	// auto-install) can await long-running side effects without blocking
	// or hacking around it via .then() chains.
	/**
	 * Write the chat to the tree store now and return the store, so /tree,
	 * /fork and /export see every message, not only what the 5 s autosave
	 * caught (#3918 E1). Null when no session is active.
	 */
	const saveSessionNow = useCallback((): SessionStore | null => {
		// A linked session's file belongs to the daemon, and the Telegram home session is
		// never written to the store at all (#4834).
		if (!activeSessionId || daemonLinkRef.current || telegramTab.owns(activeTabIdRef.current)) {
			return null;
		}
		const serializable = withoutBangLines(messages).map((m) => ({
			role: m.role,
			content: m.content,
		}));
		sessionMgr.update(activeSessionId, serializable, {
			model: currentModel,
			provider: currentProvider,
		});
		lastSaveCount.current = messages.length;
		return sessionMgr.store(activeSessionId);
	}, [activeSessionId, messages, sessionMgr, currentModel, currentProvider]);

	/**
	 * Make a stored session the active one: show its transcript and hand the
	 * same turns to the model, so the next request carries them.
	 */
	const openStoredSession = useCallback(
		(id: string): boolean => {
			const found = sessionMgr.get(id);
			if (!found) {
				addSystemMessage(`Session "${id}" could not be loaded.`);
				return false;
			}
			setActiveSessionId(found.id);
			setMessages(storedToBubbles(found.messages, found.times));
			seedAgentHistory(activeTabIdRef.current, found.messages);
			lastSaveCount.current = found.messages.length;
			addSystemMessage(
				`Resumed "${found.name || found.id}": ${found.messageCount} messages, ${found.model}, ${found.cwd}. Transcript restored.`,
			);
			return true;
		},
		[sessionMgr, addSystemMessage, setMessages],
	);

	/** Open the /resume picker over every session with at least one message (E3). */
	const openSessionPicker = useCallback(() => {
		saveSessionNow();
		setPickerSessions(listSessions());
		setViewMode("session-picker");
	}, [saveSessionNow]);

	// `--resume` with no id: the picker, once the session list can be read (E3).
	const bootPickerShown = useRef(false);
	useEffect(() => {
		if (sessionResume !== "" || bootPickerShown.current || !activeSessionId) return;
		bootPickerShown.current = true;
		openSessionPicker();
	}, [sessionResume, activeSessionId, openSessionPicker]);

	// The latest readiness, read by the slash handler (declared after it).
	const readinessRef = useRef<{ state: string; reason?: string | null } | null>(null);
	const handleSlashCommand = useCallback(
		async (command: SlashCommand, args: string[]) => {
			switch (command) {
				case "help":
					addSystemMessage(
						(() => {
							const columns = inkStdout?.columns ?? 80;
							const narrow = columns < NARROW_HELP_COLUMNS;
							const text = formatSlashHelp(args[0]?.toLowerCase() === "all", {
								columns,
								android: isAndroidEnv(),
								hasDebug: packageBinScript("debug.ts") !== null,
							});
							return narrow
								? `${text}\n\nShortcuts: /hotkeys`
								: `${text}\n\nKeyboard shortcuts:\n${formatHotkeyRows()}`;
						})(),
					);
					break;

				case "hotkeys":
					addSystemMessage(formatHotkeys());
					break;

				case "thinking": {
					const arg = args[0]?.toLowerCase();
					if (!arg) {
						addSystemMessage(
							`${describeThinking(thinkingLevel, currentProvider, supportedThinking())}\nThinking is ${showThinking ? "shown" : "hidden"} in the chat.\n${THINKING_USAGE}`,
						);
						break;
					}
					if (arg === "show" || arg === "hide") {
						const next = arg === "show";
						setShowThinking(next);
						addSystemMessage(
							next ? "Thinking shown. Ctrl+V hides it." : "Thinking hidden. Ctrl+V shows it.",
						);
						break;
					}
					const choice = parseThinkingChoice(arg);
					if (!choice) {
						addSystemMessage(`Unknown thinking level "${args[0]}". ${THINKING_USAGE}`);
						break;
					}
					setThinkingLevel(choice);
					addSystemMessage(describeThinking(choice, currentProvider, supportedThinking()));
					break;
				}

				case "scoped-models": {
					if (args.length === 0) {
						addSystemMessage(describeScope(liveScope, liveModels));
						break;
					}
					const { scope, unknown } = resolveScope(args, liveModels);
					setScopedModels(scope);
					const lines: string[] = [];
					if (unknown.length > 0) {
						lines.push(`Not listed by ${currentProvider}: ${unknown.join(", ")}. See /model.`);
					}
					lines.push(
						scope.length === 0
							? `Scope cleared: Alt+M cycles all ${liveModels.length} listed models.`
							: describeScope(scope, liveModels),
					);
					addSystemMessage(lines.join("\n"));
					break;
				}

				case "kanban":
					setViewMode((prev) => (prev === "kanban" ? "chat" : "kanban"));
					break;

				case "bug":
					addSystemMessage(runBugCommand(args, { version: pkgInfo.version }).text);
					break;

				case "allow-read":
					addSystemMessage(
						runAllowReadCommand(args, process.cwd(), (d) => agent?.allowReadDir(d) ?? null),
					);
					break;

				case "copy":
					addSystemMessage(copyReply(messages, { write: (seq) => inkStdout.write(seq) }));
					break;

				case "out":
					addSystemMessage(outCommand(args.join(" "), messages));
					break;

				case "herdr":
					// Shown to the person only: a herdr- id keeps it out of the saved session (withoutBangLines).
					void runHerdrCommand(args)
						.catch(() => "herdr failed.")
						.then((content) =>
							setMessages((prev) => [
								...prev,
								{
									id: `${HERDR_ID_PREFIX}${Date.now()}`,
									role: "system" as const,
									content,
									timestamp: new Date(),
								},
							]),
						);
					break;

				case "predict":
					if (predictedSteps.length === 0) {
						addSystemMessage(PLAN_EMPTY_LINE);
						break;
					}
					setViewMode((prev) => (prev === "predict" ? "chat" : "predict"));
					break;

				case "avenues":
					if (avenues.length === 0) {
						addSystemMessage(AVENUES_EMPTY_LINE);
						break;
					}
					setViewMode((prev) => (prev === "avenues" ? "chat" : "avenues"));
					break;

				case "plan": {
					const planTotal =
						kanbanBoard.backlog.length +
						kanbanBoard.ready.length +
						kanbanBoard.inProgress.length +
						kanbanBoard.done.length;
					if (autoKanban.stats.total > 0) {
						addSystemMessage(
							`Task board (auto):\n  Backlog: ${autoKanban.columns.backlog.length}\n  Ready: ${autoKanban.columns.ready.length}\n  In Progress: ${autoKanban.columns.inProgress.length}\n  Done: ${autoKanban.stats.done} | Failed: ${autoKanban.stats.failed}\n  Total: ${autoKanban.stats.total} tasks`,
						);
					} else if (planTotal > 0) {
						addSystemMessage(
							`Current plan status:\n  Backlog: ${kanbanBoard.backlog.length} items\n  Ready: ${kanbanBoard.ready.length} items\n  In Progress: ${kanbanBoard.inProgress.length} items\n  Done: ${kanbanBoard.done.length} items`,
						);
					} else {
						addSystemMessage(PLAN_EMPTY_LINE);
					}
					break;
				}

				case "status": {
					const elapsed = Math.floor((Date.now() - startTime.getTime()) / 1000);
					const mins = Math.floor(elapsed / 60);
					const secs = elapsed % 60;
					addSystemMessage(
						`${statusFirstLine({
							provider: currentProvider,
							label:
								getProviderManager().getProvider(currentProvider)?.displayName || currentProvider,
							model: currentModel,
							readiness: readinessRef.current ?? { state: "checking", reason: "" },
						})}\nSession Status:\n  Duration: ${mins}:${secs.toString().padStart(2, "0")}\n  Tokens used: ${totalTokens.toLocaleString()}\n  Commands: ${recentCommands.length}\n  Branch: ${currentBranch || "N/A"}\n  Animations: ${showAnimations ? "on" : "off"}\n  Sound: ${soundEnabled ? "on" : "off"}\n  Thinking: ${thinkingLevel}${showThinking ? "" : " (hidden)"}${(() => {
							const used = getTabAgent(activeTabId)?.getLastThinking();
							return used ? ` - last turn used ${thinkingStatusLabel(used)}` : "";
						})()}`,
					);
					break;
				}

				case "telegram": {
					const sub = args[0]?.toLowerCase();
					if (sub === "status") {
						const hasToken = !!process.env.TELEGRAM_BOT_TOKEN;
						const chatId = process.env.TELEGRAM_CHAT_ID || "not set";
						addSystemMessage(
							`Telegram Bot Status:\n  Token: ${hasToken ? "configured" : "not configured"}\n  Chat ID: ${chatId}\n\n${
								hasToken ? "Bot is running." : "Run /telegram setup to connect a bot."
							}`,
						);
					} else if (sub === "setup") {
						const { runTelegramSetup } = await import("./lib/telegram-setup.js");
						addSystemMessage(await runTelegramSetup(args.slice(1)));
					} else {
						addSystemMessage(
							"Telegram commands:\n" +
								"  /telegram status  - Check connection\n" +
								"  /telegram setup   - Connect your own bot (key stays in a file)",
						);
					}
					break;
				}

				case "clear":
					setContextUsed(0);
					setContextStale(false);
					setMessages([
						{
							id: messageId("cleared"),
							role: "system",
							content: "Screen cleared.",
							timestamp: new Date(),
						},
					]);
					break;

				case "export": {
					// /export <file>.jsonl writes the session file itself (E7); anything
					// else is the HTML export.
					if (args[0]?.toLowerCase().endsWith(".jsonl")) {
						const store = saveSessionNow();
						if (!store) {
							addSystemMessage("No session yet.");
							break;
						}
						const target = pathMod.resolve(process.cwd(), args[0]);
						try {
							const text = store.exportJSONL();
							fs.writeFileSync(target, text, { mode: 0o600 });
							addSystemMessage(
								`Session exported to ${target} (${store.messages().length} messages). /import ${args[0]} brings it back.`,
							);
						} catch (e) {
							addSystemMessage(`Export failed: ${e instanceof Error ? e.message : String(e)}`);
						}
						break;
					}
					const elapsed = Math.floor((Date.now() - startTime.getTime()) / 1000);
					const mins = Math.floor(elapsed / 60);
					const secs = elapsed % 60;
					import("../../../packages/eight/session-export.js").then(({ saveSessionExport }) => {
						saveSessionExport(
							messages.map((m) => ({
								role: m.role,
								content: m.content,
								timestamp: m.timestamp,
							})),
							{
								sessionId: `session-${startTime.getTime()}`,
								model: currentModel || "unknown",
								duration: `${mins}m ${secs}s`,
							},
						).then((exportPath) => {
							addSystemMessage(`Session exported to ${exportPath}`);
						});
					});
					break;
				}

				case "create-app": {
					if (args.length === 0) {
						addSystemMessage(
							"Usage: /create-app <name> [-- <description>] [--caps read,write,bash]\n" +
								"Personal apps land in ~/.8gent/apps/<name>/ and never touch this repo.",
						);
						break;
					}
					void (async () => {
						const { createApp, defaultAppsRoot } = await import(
							"../../../packages/app-creator/index.js"
						);
						const name = args[0];
						let description: string | undefined;
						let capabilities: string[] | undefined;
						for (let i = 1; i < args.length; i++) {
							const a = args[i];
							if (a === "--") {
								description = args.slice(i + 1).join(" ");
								break;
							}
							if (a === "--caps" && args[i + 1]) {
								capabilities = args[i + 1].split(",").flatMap((c) => {
									const trimmed = c.trim();
									return trimmed ? [trimmed] : [];
								});
								i++;
							}
						}
						const result = createApp({
							name,
							description,
							capabilities: capabilities as never,
							approved: true,
						});
						if (!result.persisted) {
							addSystemMessage(
								`/create-app failed:\n  ${result.errors.join("\n  ") || "(unknown error)"}`,
							);
							return;
						}
						const skillNote =
							"Read SKILL.md inside the app dir and use the describe -> generate -> test -> refine loop to iterate.";
						addSystemMessage(
							`Scaffolded mini-app "${result.manifest.name}" v${result.manifest.version}\n` +
								`Location: ${result.dir}\n` +
								`Apps root: ${defaultAppsRoot()}\n` +
								`Files: ${result.written.length} written\n` +
								`Run: bun test ${result.dir.replace(/\\/g, "/")}/tests/\n` +
								`\n${skillNote}`,
						);
					})();
					break;
				}

				case "fork": {
					// Copy the conversation so far into a new session file and continue
					// there; the original keeps its name and stays as it was (E4).
					const store = saveSessionNow();
					if (!store || store.allEntries().length === 0) {
						addSystemMessage("No messages to fork from.");
						break;
					}
					const name = args.length > 0 ? args.join(" ") : undefined;
					try {
						const child = store.fork(undefined, { name });
						setActiveSessionId(child.id);
						lastSaveCount.current = messages.length;
						addSystemMessage(
							`Forked into session ${child.id}${name ? ` "${name}"` : ""}. This chat continues there; ${store.name ? `"${store.name}"` : store.id} is unchanged. /resume lists both.`,
						);
					} catch (e) {
						addSystemMessage(`Fork failed: ${e instanceof Error ? e.message : String(e)}`);
					}
					break;
				}

				case "durable": {
					const sub = (args[0] ?? "").toLowerCase();
					if (sub === "on" || sub === "off" || sub === "") {
						const on = sub === "" ? !isDurableEnabled() : sub === "on";
						setDurableEnabled(on);
						setDurableOn(on);
						addSystemMessage(
							on
								? "Durable on: every tool call is written down before it runs and after it ends. A killed turn resumes with /durable retry or /durable skip."
								: "Durable off.",
						);
						break;
					}
					if ((sub === "continue" || sub === "retry" || sub === "skip") && activeSessionId) {
						// Slice 2: an open turn continues from its ledger, finished calls not repeated.
						const turn = lastTurn(activeSessionId);
						if (turn) {
							closeTurn(activeSessionId, sub === "skip" ? "skip" : "continue");
							if (sub === "skip") addSystemMessage("Left the cut-off turn as it is.");
							else void submitRef.current?.(continuePrompt(turn, isReadOnlyTool));
							break;
						}
						const plan = planResume(interruptedCalls(activeSessionId), isReadOnlyTool);
						const n = resolveInterrupted(activeSessionId, sub === "skip" ? "skip" : "retry");
						if (n === 0) {
							addSystemMessage("Nothing was interrupted.");
							break;
						}
						if (sub === "skip") {
							addSystemMessage(`Left ${n} interrupted call${n === 1 ? "" : "s"} as they are.`);
							break;
						}
						void submitRef.current?.(retryPrompt(plan));
						break;
					}
					addSystemMessage("Usage: /durable [on|off|continue|retry|skip]");
					break;
				}

				case "rewind": {
					// Session time-travel (#2757 step 2): restore the agent's message
					// history from a checkpoint cut by the interval policy.
					if (!agent) {
						addSystemMessage("No active 8gent to rewind.");
						break;
					}
					if (args[0] === "list") {
						const cps = agent.listTimeTravelCheckpoints();
						if (cps.length === 0) {
							addSystemMessage(
								"No time-travel checkpoints yet. They are cut automatically every few tool calls (EIGHT_CHECKPOINT_EVERY).",
							);
							break;
						}
						const lines = cps.map((c, i) => {
							const back = cps.length - 1 - i;
							const when = new Date(c.createdAt).toLocaleTimeString();
							const tail = back === 0 ? " (latest)" : ` (/rewind ${back})`;
							return `  ${c.id} - ${c.messageCount} msgs, ${c.toolCallCount} tool calls, ${c.reason} @ ${when}${tail}`;
						});
						addSystemMessage(`Time-travel checkpoints (oldest first):\n${lines.join("\n")}`);
						break;
					}
					const steps = args[0] ? Number.parseInt(args[0], 10) : 1;
					if (!Number.isInteger(steps) || steps < 0) {
						addSystemMessage("Usage: /rewind [n|list] - go back n checkpoints (default 1).");
						break;
					}
					try {
						const restored = agent.rewindTimeTravel(steps);
						if (!restored) {
							addSystemMessage(
								`No checkpoint ${steps} step(s) back. /rewind list shows what exists.`,
							);
							break;
						}
						const restoredMessages = restored.messages
							.filter((m) => m.role !== "system")
							.map((m, i) => ({
								id: `tt-${restored.meta.id}-${i}`,
								role: (m.role === "user" || m.role === "assistant" || m.role === "tool"
									? m.role
									: "system") as Message["role"],
								content: m.content,
								timestamp: new Date(restored.meta.createdAt),
							}));
						setMessages(restoredMessages);
						addSystemMessage(
							`Rewound ${steps} step(s) to checkpoint ${restored.meta.id} ` +
								`(${restored.meta.messageCount} messages, ${restored.meta.toolCallCount} tool calls). ` +
								"The next prompt continues from that state.",
						);
					} catch (e: any) {
						addSystemMessage(`Rewind error: ${e.message}`);
					}
					break;
				}

				case "branch": {
					// The tree store's branches: one leaf per branch (E4). /tree shows the
					// same with every entry; /branch switch continues from a leaf.
					const store = saveSessionNow();
					if (!store) {
						addSystemMessage("No session yet.");
						break;
					}
					const sub = args[0];
					if (!sub || sub === "list") {
						const leaves = store.leaves();
						if (leaves.length === 0) {
							addSystemMessage("No branches: the session has no messages yet.");
							break;
						}
						const lines = leaves.map((leaf) => {
							const active = leaf.id === store.leafId ? " *" : "";
							const count = store.messages(leaf.id).length;
							const preview =
								leaf.type === "message"
									? String(leaf.message.content).replace(/\s+/g, " ").slice(0, 60)
									: leaf.type;
							return `  ${leaf.id}${active} - ${count} msgs - ${preview}`;
						});
						addSystemMessage(
							`Branches (leaf entries, * = current):\n${lines.join("\n")}\n/tree shows every entry.`,
						);
					} else if (sub === "switch" && args[1]) {
						try {
							store.branch(args[1]);
							const onBranch = store.messages(args[1]);
							setMessages(storedToBubbles(onBranch, store.messageTimes()));
							seedAgentHistory(activeTabIdRef.current, onBranch);
							lastSaveCount.current = onBranch.length;
							addSystemMessage(`Continuing from entry ${args[1]}.`);
						} catch (e) {
							addSystemMessage(`Branch error: ${e instanceof Error ? e.message : String(e)}`);
						}
					} else {
						addSystemMessage("Usage: /branch [list|switch <entry id>]");
					}
					break;
				}

				case "cron": {
					void (async () => {
						const { CronManager } = await import("../../../packages/cron/index.js");
						const mgr = new CronManager();
						const sub = args[0];
						if (!sub || sub === "list") {
							const jobs = mgr.list();
							if (jobs.length === 0) {
								addSystemMessage("No cron jobs. Use: /cron add <name> <schedule> <command>");
							} else {
								const lines = jobs.map((j: any) => {
									const s = j.enabled ? "ON" : "OFF";
									return `[${s}] ${j.id}  ${j.name}  ${j.schedule} -> ${j.command}`;
								});
								addSystemMessage(`Cron Jobs:\n${lines.join("\n")}`);
							}
						} else if (sub === "add" && args.length >= 4) {
							const job = mgr.add({
								name: args[1],
								schedule: args[2],
								command: args.slice(3).join(" "),
								enabled: true,
							});
							addSystemMessage(`Added cron job: ${job.id} (${job.name})`);
						} else if (sub === "remove" && args[1]) {
							const ok = mgr.remove(args[1]);
							addSystemMessage(ok ? `Removed job ${args[1]}` : `Job ${args[1]} not found`);
						} else if (sub === "enable" && args[1]) {
							mgr.enable(args[1]);
							addSystemMessage(`Enabled job ${args[1]}`);
						} else if (sub === "disable" && args[1]) {
							mgr.disable(args[1]);
							addSystemMessage(`Disabled job ${args[1]}`);
						} else {
							addSystemMessage(
								"Usage: /cron [list|add <name> <schedule> <cmd>|remove <id>|enable <id>|disable <id>]",
							);
						}
					})();
					break;
				}

				case "quit":
					if (
						activeSessionId &&
						messages.length > 0 &&
						!daemonLinkRef.current &&
						!telegramTab.owns(activeTabIdRef.current)
					) {
						const serializable = withoutBangLines(messages).map((m) => ({
							role: m.role,
							content: m.content,
						}));
						sessionMgr.update(activeSessionId, serializable, {
							model: currentModel,
							provider: currentProvider,
						});
					}
					flushSession();
					stopBangRuns();
					if (agent) agent.cleanup().catch(() => {});
					exit();
					break;

				case "mode": {
					// This tab's permission mode by name, for keyboards with no
					// Shift+Tab (Termux). Same switch, line and toast as the key.
					// `yolo` is Infinite held for the session and remembered; `yolo off`
					// goes back to Ask and remembers that.
					const yolo = parseYoloArgs(args);
					if (yolo) {
						yoloRef.current = yolo === "on" ? "yes" : "no";
						writeYoloChoice(yoloRef.current);
						setTabPermMode(activeTabId, yolo === "on" ? "infinite" : "ask", yolo === "on");
						const shown = permView(permHolderFor(activeTabId));
						addSystemMessage(
							`${permSwitchLine(shown.mode, shown.held)}\nYolo ${yolo}. Saved; change with /mode yolo${yolo === "on" ? " off" : ""}.`,
						);
						showPermToast({ tabId: activeTabId, ...shown });
						break;
					}
					const next = parseModeArgs(args);
					if (!next) {
						addSystemMessage(`${permSwitchLine(activePermMode)}\n${MODE_USAGE}`);
						break;
					}
					setTabPermMode(activeTabId, next);
					const shown = permView(permHolderFor(activeTabId));
					addSystemMessage(permSwitchLine(shown.mode, shown.held));
					showPermToast({ tabId: activeTabId, ...shown });
					break;
				}

				case "infinite": {
					// This tab's permission mode to Infinite, or back to Ask (#3170).
					// Other tabs keep theirs.
					const next: PermissionMode = infiniteModeActive ? "ask" : "infinite";
					setTabPermMode(activeTabId, next);
					const shown = permView(permHolderFor(activeTabId));
					addSystemMessage(permSwitchLine(shown.mode, shown.held));
					showPermToast({ tabId: activeTabId, ...shown });
					break;
				}

				case "onboarding": {
					// Start or restart onboarding
					onboardingManager.reset();
					setShowOnboarding(true);
					setViewMode("onboarding");
					setOnboardingTotalSteps(onboardingManager.getTotalSteps());
					setOnboardingStepIndex(0);
					const onboardQuestion = onboardingManager.getNextQuestion();
					if (onboardQuestion) {
						applyOnboardingQuestion(onboardQuestion);
						addSystemMessage(`∞ Let's get to know each other.\n\n${onboardQuestion.question}`);
					}
					break;
				}

				case "preferences": {
					// Show current preferences
					const user = onboardingManager.getUser();
					addSystemMessage(
						`∞ Your Preferences:\n\nName: ${user.identity.name || "Not set"}\nRole: ${user.identity.role || "Not set"}\nStyle: ${user.identity.communicationStyle || "Not set"}\nLanguage: ${user.identity.language}\nModel: ${user.preferences.model.default || currentModel}\nProvider: ${user.preferences.model.provider || currentProvider}\nVoice: ${user.preferences.voice.enabled ? "Enabled" : "Disabled"}\nAuto-commit: ${user.preferences.git.autoCommit ? "Yes" : "No"}\nUnderstanding: ${Math.round(user.understanding.confidenceScore * 100)}%\n\nUse /onboarding to reconfigure.`,
					);
					break;
				}

				case "skip":
					// Skip onboarding question
					if (showOnboarding) {
						if (args[0] === "all") {
							onboardingManager.skipAll();
							setShowOnboarding(false);
							setViewMode("chat");
							// No reply in the transcript (#3088): the input coming back is
							// the answer. The old line promised "I'll ask again later", but
							// skipAll marks setup complete and nothing ever asks again.
							// Nor may a setup card still ask for Enter (#3090).
							setMessages((prev) => settleSetupTranscript(prev));
						} else {
							const skipped = onboardingManager.skipQuestion();
							const nextQ = skipped ? await resolveSetupChecks(skipped) : null;
							if (nextQ) {
								applyOnboardingQuestion(nextQ);
								addSetupQuestion(questionForChat(nextQ));
							} else {
								// The last question skipped ends setup exactly as /skip all
								// does (#3090). skipQuestion alone never marked it complete,
								// so the next launch opened setup with no question to ask.
								onboardingManager.skipAll();
								setShowOnboarding(false);
								setOnboardingSelectChoices(null);
								setOnboardingProviderCheck(null);
								setOnboardingAgentDefault(null);
								setViewMode("chat");
								// Same as /skip all (#3090): the input coming back is the
								// answer, and no setup card is left asking for one.
								setMessages((prev) => settleSetupTranscript(prev));
							}
						}
					} else {
						// Not in setup: say so, so the command is never a silent no-op.
						addSystemMessage("Nothing to skip. Setup is not running.");
					}
					break;

				case "update": {
					// Same update as `8gent update`; on success the session is saved and 8gent
					// reopens on the new code with the same session (packages/eight/update-resume.ts).
					void (async () => {
						const [
							{ runTuiUpdate, launcherContext, makeTwoStepConfirm },
							{ runUpdateCommand },
							resume,
							{ spawn: spawnProc },
						] = await Promise.all([
							import("./lib/update-command.js"),
							import("../../../packages/eight/cli-maintenance.js"),
							import("../../../packages/eight/update-resume.js"),
							import("node:child_process"),
						]);
						const ctx = launcherContext();
						if (!updateConfirmRef.current)
							updateConfirmRef.current = makeTwoStepConfirm(addSystemMessage);
						const outcome = await runTuiUpdate({
							saveSession: () => {
								saveSessionNow();
								return activeSessionId;
							},
							say: addSystemMessage,
							runUpdate: (log, report) =>
								runUpdateCommand(args, {
									...ctx,
									execPath: process.execPath,
									log,
									report,
									confirm: updateConfirmRef.current ?? undefined,
									// A person typed /update. npm runs without the terminal so Ink is not garbled.
									interactive: true,
									run: (cmd, cmdArgs, opts) =>
										new Promise<number>((resolve) => {
											const p = spawnProc(cmd, cmdArgs, { stdio: "ignore", shell: opts.shell });
											p.on("exit", (c) => resolve(c ?? 1));
											p.on("error", () => resolve(127));
										}),
								}),
							relaunch: (req) => {
								resume.writeResumeRequest(req);
								flushSession();
								stopBangRuns();
								if (agent) agent.cleanup().catch(() => {});
								process.exitCode = resume.RELAUNCH_EXIT_CODE;
								exit();
							},
						});
						if (outcome === "unchanged") addSystemMessage("Nothing to update.");
					})();
					break;
				}

				case "session": {
					const sub = args[0]?.toLowerCase();
					if (sub === "name" && args[1]) {
						const name = args.slice(1).join(" ");
						if (activeSessionId) {
							sessionMgr.rename(activeSessionId, name);
							addSystemMessage(`Session named: "${name}"`);
						} else {
							addSystemMessage("No active session to name.");
						}
					} else if (sub === "list") {
						const sessions = sessionMgr.list(10);
						if (sessions.length === 0) {
							addSystemMessage("No saved sessions.");
						} else {
							const lines = sessions.map((s) => {
								const label = s.name || s.title || `Session ${s.createdAt.slice(0, 10)}`;
								const ago = Math.floor((Date.now() - new Date(s.lastActiveAt).getTime()) / 60000);
								const timeStr = ago < 60 ? `${ago}m ago` : `${Math.floor(ago / 60)}h ago`;
								return `  ${s.id}  ${label.slice(0, 30).padEnd(30)}  ${s.messageCount} msgs  ${timeStr}`;
							});
							addSystemMessage(`Recent sessions:\n${lines.join("\n")}`);
						}
					} else if (sub === "resume" && args[1]) {
						const target = args.slice(1).join(" ");
						const resumed = sessionMgr.resume(target);
						if (resumed) {
							setActiveSessionId(resumed.id);
							if (resumed.messages.length > 0) {
								setMessages(storedToBubbles(resumed.messages, resumed.times));
								seedAgentHistory(activeTabIdRef.current, resumed.messages);
							}
							addSystemMessage(
								`Resumed: "${resumed.name || resumed.id}" (${resumed.messageCount} messages)`,
							);
						} else {
							addSystemMessage(`Session "${target}" not found.`);
						}
					} else {
						addSystemMessage(
							"Usage:\n" +
								"  /session name <name>   - Name current session\n" +
								"  /session list          - Show recent sessions\n" +
								"  /session resume <name> - Resume a session by name or ID",
						);
					}
					break;
				}

				case "sessions": {
					// Shared sessions (#3929): live and past daemon sessions, shared with
					// the 8gent Browser panel.
					const sub = args[0]?.toLowerCase() ?? "list";
					if (sub === "detach" && telegramTab.owns(activeTabIdRef.current)) {
						addSystemMessage(
							(await telegramTab.detach())
								? "Left Telegram. This tab keeps its history; /sessions attach home links it again."
								: "This tab is not linked to Telegram.",
						);
						break;
					}
					if (sub === "detach") {
						const sid = await unlinkDaemon();
						addSystemMessage(
							sid
								? `Left shared session ${sid}. It keeps running for anyone else on it. Back on this TUI's own 8gent; turns made there are not in its context.`
								: "Not on a shared session.",
						);
						break;
					}
					if (sub === "stop") {
						const link = daemonLinkRef.current;
						if (!link) {
							addSystemMessage("Not on a shared session.");
							break;
						}
						const stopped = await link.client.abort().catch(() => false);
						addSystemMessage(
							stopped ? "Stopped the shared session's current turn." : "Nothing was running.",
						);
						break;
					}
					if (sub === "share") {
						if (!activeSessionId) {
							addSystemMessage("No session to share yet.");
							break;
						}
						if (daemonLinkRef.current?.client.sessionId === activeSessionId) {
							addSystemMessage(`Already shared as ${activeSessionId}.`);
							break;
						}
						// Save now so the daemon restores everything said so far.
						const current = (tabMessagesRef.current.get(activeTabId) ?? []).filter(
							(m) => m.role === "user" || m.role === "assistant",
						);
						sessionMgr.update(
							activeSessionId,
							current.map((m) => ({ role: m.role, content: m.content })),
							{ model: currentModel, provider: currentProvider },
						);
						await linkDaemonSession(activeSessionId);
						break;
					}
					if (sub === "attach") {
						if (!args[1]) {
							addSystemMessage("Usage: /sessions attach <id>");
							break;
						}
						if (args[1] === "home") {
							await telegramTab.open();
							break;
						}
						await linkDaemonSession(args[1]);
						break;
					}
					if (sub !== "list") {
						addSystemMessage(
							"Usage:\n" +
								"  /sessions              - Pick a live or past shared session\n" +
								"  /sessions share        - Share this conversation (the 8gent Browser panel can join it)\n" +
								"  /sessions attach <id>  - Join a shared session by id\n" +
								"  /sessions attach home  - Join your 8gent's Telegram session\n" +
								"  /sessions stop         - Stop the shared session's current turn\n" +
								"  /sessions detach       - Leave it and go back to this TUI's own 8gent",
						);
						break;
					}
					let lister = daemonLinkRef.current?.client;
					let found: Awaited<ReturnType<DaemonSessionClient["list"]>>;
					try {
						if (!lister) lister = await DaemonSessionClient.connect();
						found = await lister.list(30);
					} catch (err) {
						addSystemMessage(
							`Shared sessions need the 8gent daemon: ${err instanceof Error ? err.message : String(err)}.\n` +
								"Start it with `8gent daemon`, or use /resume for sessions on this machine.",
						);
						break;
					} finally {
						if (lister && lister !== daemonLinkRef.current?.client) lister.close();
					}
					const entries: ConversationEntry[] = [
						...found.live.map((l) => ({
							_id: l.sessionId,
							sessionId: l.sessionId,
							title: `Open now - ${surfaceLabel(l.channel)}${l.busy ? " - working" : ""} - ${l.title ?? l.sessionId}`,
							messageCount: l.messageCount,
							model: "",
							workingDirectory: "",
							startedAt: l.createdAt,
							lastActiveAt: l.lastActiveAt,
						})),
						...found.past.map((p) => ({
							_id: p.sessionId,
							sessionId: p.sessionId,
							title: `Earlier - ${surfaceLabel(p.channel)} - ${p.title}`,
							messageCount: p.messageCount,
							model: p.model,
							workingDirectory: p.cwd,
							startedAt: p.lastActiveAt,
							lastActiveAt: p.lastActiveAt,
						})),
					];
					if (entries.length === 0) {
						addSystemMessage("No shared sessions yet. /sessions share shares this one.");
						break;
					}
					historyPickDaemonRef.current = true;
					setHistoryConversations(entries);
					setViewMode("history");
					break;
				}

				case "history": {
					historyPickDaemonRef.current = false;
					const hist = parseHistoryArgs(args);
					if (hist.kind === "usage") {
						addSystemMessage(HISTORY_USAGE);
						break;
					}
					if (hist.kind === "open") {
						const target = sessionMgr.resume(hist.id);
						if (!target) addSystemMessage(`Session "${hist.id}" not found. /history search finds them.`);
						else openStoredSession(target.id);
						break;
					}
					if (hist.kind === "search") {
						try {
							// Same local memory file as the agent's global store; nothing leaves the device.
							addSystemMessage(
								formatHits(
									hist.query,
									withHistoryIndex((db) => runHistorySearch(db, sessionMgr, hist.query)),
								),
							);
						} catch (err) {
							addSystemMessage(`History search failed: ${err instanceof Error ? err.message : String(err)}`);
						}
						break;
					}
					// Show local session history screen
					const localSessions = sessionMgr.list(50);
					if (localSessions.length === 0) {
						addSystemMessage(
							"No saved sessions found. Start chatting and sessions save automatically.",
						);
						break;
					}
					const convEntries: ConversationEntry[] = localSessions.map((s) => ({
						_id: s.id,
						sessionId: s.id,
						title: s.name || `Session ${s.createdAt.slice(0, 10)}`,
						messageCount: s.messageCount,
						model: s.model,
						workingDirectory: s.cwd,
						gitBranch: s.branch,
						startedAt: new Date(s.createdAt).getTime(),
						lastActiveAt: new Date(s.lastActiveAt).getTime(),
					}));
					setHistoryConversations(convEntries);
					setViewMode("history");
					break;
				}

				case "continue": {
					// Continue most recent local session
					const lastSession = sessionMgr.getLast();
					if (!lastSession) {
						addSystemMessage("No saved sessions found. Start chatting to create history.");
						break;
					}
					const resumedLast = sessionMgr.resume(lastSession.id);
					if (!resumedLast || resumedLast.messages.length === 0) {
						addSystemMessage(
							`Last session "${lastSession.name || lastSession.id}" has no messages to restore.`,
						);
						break;
					}
					setActiveSessionId(resumedLast.id);
					setMessages(storedToBubbles(resumedLast.messages, resumedLast.times));
					seedAgentHistory(activeTabIdRef.current, resumedLast.messages);
					addSystemMessage(
						`Restored: "${resumedLast.name || resumedLast.id}"\n  ${resumedLast.messageCount} messages - ${resumedLast.model}\n  Last active: ${new Date(resumedLast.lastActiveAt).toLocaleString()}\n\nContext restored. Continue where you left off.`,
					);
					break;
				}

				case "resume": {
					historyPickDaemonRef.current = false;
					// /resume <id or name> opens it; bare /resume opens the searchable
					// picker over the tree store (#3918 E3).
					if (args.length > 0) {
						const found = sessionMgr.resume(args.join(" "));
						if (!found)
							addSystemMessage(`Session "${args.join(" ")}" not found. /resume lists them.`);
						else openStoredSession(found.id);
						break;
					}
					openSessionPicker();
					break;
				}

				case "tree": {
					// The session's tree (every branch), to continue from any entry (E4).
					const store = saveSessionNow();
					if (!store) {
						addSystemMessage("No session yet.");
						break;
					}
					if (store.allEntries().length === 0) {
						addSystemMessage("The session has no messages yet.");
						break;
					}
					setTreeView({ tree: store.tree(), leafId: store.leafId });
					setViewMode("session-tree");
					break;
				}

				case "import": {
					// /import <file>.jsonl: a session exported with /export (E7).
					const file = args[0];
					if (!file) {
						addSystemMessage("Usage: /import <file>.jsonl");
						break;
					}
					const target = pathMod.resolve(process.cwd(), file);
					let text: string;
					try {
						text = fs.readFileSync(target, "utf-8");
					} catch (e) {
						addSystemMessage(
							`Could not read ${target}: ${e instanceof Error ? e.message : String(e)}`,
						);
						break;
					}
					try {
						saveSessionNow();
						const imported = SessionStore.importJSONL(text, { cwd: process.cwd() });
						// Open first: opening replaces the transcript, the line goes after it.
						openStoredSession(imported.id);
						addSystemMessage(
							`Imported ${pathMod.basename(target)} as session ${imported.id} (${imported.messages().length} messages).`,
						);
					} catch (e) {
						addSystemMessage(`Import failed: ${e instanceof Error ? e.message : String(e)}`);
					}
					break;
				}

				case "judge": {
					// One-yes install of the safety judge (#4811). Typing /judge install is the yes.
					void (async () => {
						const { offerJudge } = await import("../../../packages/eight/judge-install.js");
						if ((args[0] ?? "install").toLowerCase() !== "install") {
							addSystemMessage("Usage: /judge install");
							return;
						}
						const { detectBackend } = await import("../../../packages/decide/probe.js");
						const { judgeInstallNotice } = await import("../../../packages/eight/judge-install.js");
						const status = await detectBackend({ env: process.env });
						addSystemMessage(judgeInstallNotice(status));
						if (status.backend !== "none") return;
						await offerJudge("command", { say: addSystemMessage, progress: () => {} });
					})();
					break;
				}

				case "bring-it-home": {
					// One y/N, default No, unattended is No (#5037). Scans read only; a yes copies into ~/.8gent/imported.
					void (async () => {
						if (djInstallAnswerRef.current) {
							addSystemMessage("Answer the pending question first.");
							return;
						}
						const { offerBringItHome } = await import("../../../packages/skills/import/ask.js");
						await offerBringItHome("command", {
							home: os.homedir(),
							ask: (line, defaultYes) =>
								refuseIfUnattended("bring-it-home")
									? Promise.resolve(false)
									: new Promise<boolean>((resolve) => {
											djInstallDefaultRef.current = defaultYes;
											djInstallAnswerRef.current = resolve;
											addSystemMessage(line);
										}),
							say: addSystemMessage,
						});
					})();
					break;
				}

				case "local": {
					// Stops only the local model servers 8gent started (#4906): the recorded pid, never a name match.
					void (async () => {
						if ((args[0] ?? "").toLowerCase() !== "stop") {
							addSystemMessage("Usage: /local stop");
							return;
						}
						const { stopLocal } = await import("../../../packages/eight/local-runtime.js");
						addSystemMessage(stopLocal().join("\n"));
					})();
					break;
				}

				case "context":
					// What the window holds, by kind, on one phone-sized screen (#4956). Local, read-only.
					if (!agent) {
						addSystemMessage("No 8gent active.");
						break;
					}
					addSystemMessage(
						formatContextReport(
							classifyContext(agent.getMessageHistory()),
							shownWindow?.window ?? null,
							{
								measured: contextUsed > 0 ? contextUsed : null,
								stale: contextStale,
							},
						),
					);
					break;

				case "diff":
					// The session's file changes against where each file started. Local, read-only.
					addSystemMessage(changesFor(activeTabId).report());
					break;

				case "stack":
					// What the next turn sends, per source (#4779). Local, read-only.
					if (!agent) {
						addSystemMessage("No 8gent active.");
						break;
					}
					try {
						addSystemMessage(formatStackReport(await agent.stackReport()));
					} catch (err) {
						addSystemMessage(`/stack failed: ${err instanceof Error ? err.message : String(err)}`);
					}
					break;

				case "compact": {
					// The real compaction engine, with numbers and a way back (#4958).
					if (!agent) {
						addSystemMessage("No 8gent active.");
						break;
					}
					const sub = (args[0] ?? "").toLowerCase();
					if (sub === "show") {
						if (!toggleCompaction(null)) addSystemMessage("No compaction in this tab yet.");
						break;
					}
					if (sub !== "" && sub !== "undo") {
						addSystemMessage(COMPACT_USAGE);
						break;
					}
					if (perTabAgents.isTabProcessing(activeTabIdRef.current)) {
						addSystemMessage("A turn is running. Wait for it to finish, then /compact.");
						break;
					}
					if (sub === "undo") {
						const back = agent.undoCompaction();
						if (back) setContextStale(true);
						addSystemMessage(back ? undoReport(back.tokens) : UNDO_NOTHING);
						break;
					}
					addSystemMessage("Compacting conversation history...");
					void (async () => {
						try {
							// The chat row and the meter come from the agent's onCompaction event.
							const r = await agent.compactNow();
							if (!r) addSystemMessage(COMPACT_NOTHING);
						} catch (err) {
							addSystemMessage(
								`/compact failed: ${err instanceof Error ? err.message : String(err)}`,
							);
						}
					})();
					break;
				}

				case "chat":
					if (orchestration.chatMode) {
						orchestration.exitChatMode();
						addSystemMessage("Chat mode disabled. Returning to normal mode.");
					} else {
						orchestration.enterChatMode();
						addSystemMessage(
							`Chat mode enabled. Background work continues.\nESC to exit chat mode.\nCurrently addressing: ${orchestration.activeAgentName}`,
						);
					}
					break;

				case "agent": {
					const agentSub = args[0] || "list";
					if (agentSub === "list") {
						if (orchestration.agents.length === 0) {
							addSystemMessage(
								"No active child 8gents. Eight is operating solo.\n\nUse /agent spawn <persona> <task> to spawn one.",
							);
						} else {
							const lines = orchestration.agents.map(
								(a) => `  ${a.icon} ${a.name} (${a.role}): ${a.status}\n    Task: ${a.task}`,
							);
							addSystemMessage(
								`Active 8gents (${orchestration.agents.length + 1}):\n\n  Eight (orchestrator): running\n${lines.join("\n")}`,
							);
						}
					} else if (agentSub === "spawn") {
						const personaId = args[1];
						const task = args.slice(2).join(" ");
						if (!personaId) {
							addSystemMessage(
								"Usage: /agent spawn <persona> <task>\n\nPersonas: winston, larry, curly, mo, doc",
							);
						} else {
							orchestration.spawnAgent(personaId, task || "General assistance");
							addSystemMessage(`Spawn request submitted for ${personaId}...`);
						}
					} else if (agentSub === "kill") {
						const killId = args[1];
						if (!killId) {
							addSystemMessage(
								"Usage: /agent kill <agent-id>\n\nUse /agent list to see active 8gents.",
							);
						} else {
							const found = orchestration.agents.find(
								(a) => a.id.includes(killId) || a.name.toLowerCase() === killId.toLowerCase(),
							);
							if (found) {
								orchestration.killAgent(found.id);
								addSystemMessage(`Killed 8gent: ${found.name} (${found.role})`);
							} else {
								addSystemMessage(`8gent "${killId}" not found.`);
							}
						}
					} else if (agentSub === "auto") {
						orchestration.toggleAutoSpawn();
						addSystemMessage(
							`Auto-spawn: ${!orchestration.autoSpawn ? "ENABLED" : "DISABLED"}\n${!orchestration.autoSpawn ? "Eight will automatically spawn child 8gents without asking." : "Eight will ask before spawning child 8gents."}`,
						);
					} else if (agentSub === "settings") {
						addSystemMessage(
							`8gent Settings:\n\n  Auto-spawn: ${orchestration.autoSpawn ? "on" : "off"}\n  Active 8gents: ${orchestration.agents.length}\n  Pending spawns: ${orchestration.pendingSpawns.length}\n\nCommands:\n  /agent list       Show active 8gents\n  /agent spawn <p>  Spawn persona (winston/larry/curly/mo/doc)\n  /agent kill <id>  Kill an 8gent\n  /agent auto       Toggle auto-spawn`,
						);
					}
					break;
				}

				case "animations":
					// Show animation showcase
					if (args.length > 0) {
						const animName = args[0].toLowerCase();
						if (isValidAnimation(animName)) {
							setCurrentAnimation(animName);
							setViewMode("animations");
						} else {
							addSystemMessage(
								`Unknown animation: "${args[0]}"\n\nAvailable: matrix, fire, dna, stars, dots, glitch, confetti, wave, gradient, all`,
							);
						}
					} else {
						// Show animation list
						setCurrentAnimation("all");
						setViewMode("animations");
					}
					break;

				case "adhd": {
					// ADHD mode — focus toolkit
					const adhdAudio = getADHDAudio();
					const sub = args[0]?.toLowerCase();

					if (!sub) {
						// Toggle text mode
						const newMode = !adhdMode;
						setAdhdMode(newMode);
						addSystemMessage(newMode ? ADHD_MODE_ENABLED_MSG : ADHD_MODE_DISABLED_MSG);
						break;
					}

					// Text mode toggles
					if (sub === "on" || sub === "enable" || sub === "true") {
						setAdhdMode(true);
						addSystemMessage(ADHD_MODE_ENABLED_MSG);
					} else if (sub === "off" || sub === "disable" || sub === "false") {
						setAdhdMode(false);
						adhdAudio.stop();
						addSystemMessage(ADHD_MODE_DISABLED_MSG);
					}
					// Audio controls
					else if (sub === "stop" || sub === "pause") {
						adhdAudio.stop();
						addSystemMessage(
							`Audio paused. Text mode still ${adhdMode ? "on" : "off"}. Play again with /adhd lofi etc.`,
						);
					}
					// Config: /adhd config, /adhd set <key> <value>
					else if (sub === "config" || sub === "settings") {
						const cfg = adhdAudio.config;
						addSystemMessage(
							`ADHD Audio Config\n\n  duration:       ${cfg.duration}s\n  bpm:            ${cfg.bpm ?? "auto (per preset)"}\n  inferenceSteps: ${cfg.inferenceSteps}\n  guidanceScale:  ${cfg.guidanceScale}\n  batchSize:      ${cfg.batchSize}\n  apiUrl:         ${cfg.apiUrl}\n\nSet with: /adhd set <key> <value>\nExample:  /adhd set duration 120`,
						);
					} else if (sub === "set" && args.length >= 3) {
						const key = args[1].toLowerCase();
						const val = args[2];
						const validKeys: Record<string, string> = {
							duration: "duration",
							length: "duration",
							time: "duration",
							bpm: "bpm",
							tempo: "bpm",
							steps: "inferenceSteps",
							inferencesteps: "inferenceSteps",
							quality: "inferenceSteps",
							guidance: "guidanceScale",
							guidancescale: "guidanceScale",
							batch: "batchSize",
							batchsize: "batchSize",
							api: "apiUrl",
							apiurl: "apiUrl",
							url: "apiUrl",
						};
						const configKey = validKeys[key];
						if (!configKey) {
							addSystemMessage(
								`Unknown config key "${key}". Valid: ${Object.keys(validKeys).join(", ")}`,
							);
						} else if (configKey === "apiUrl") {
							const updated = adhdAudio.setConfig({ apiUrl: val });
							addSystemMessage(`apiUrl set to ${updated.apiUrl}`);
						} else {
							const numVal = Number(val);
							if (Number.isNaN(numVal)) {
								addSystemMessage(`"${val}" isn't a number.`);
							} else if (configKey === "bpm" && val === "auto") {
								adhdAudio.setConfig({ bpm: null });
								addSystemMessage("bpm set to auto (uses preset default).");
							} else {
								const updated = adhdAudio.setConfig({
									[configKey]: numVal,
								} as any);
								addSystemMessage(
									`${configKey} set to ${(updated as any)[configKey]}. Cached audio cleared.`,
								);
							}
						}
					}
					// Clear cache
					else if (sub === "clear" || sub === "regenerate" || sub === "regen") {
						adhdAudio.clearCache();
						addSystemMessage("Audio cache cleared. Next play will regenerate fresh tracks.");
					}
					// Soundscapes: lofi, rainsound, whitenoise, ambient, classical
					else if (["lofi", "rainsound", "whitenoise", "ambient", "classical"].includes(sub)) {
						if (!adhdMode) {
							setAdhdMode(true);
							addSystemMessage(ADHD_MODE_ENABLED_MSG);
						}
						addSystemMessage(`Loading ${sub}...`);
						adhdAudio.play(sub as ADHDSoundscape).then((result) => {
							addSystemMessage(result.message);
						});
					} else {
						const cfg = adhdAudio.config;
						addSystemMessage(
							`ADHD Mode: your focus toolkit\n\n  /adhd              Toggle text mode\n  /adhd on|off       Enable/disable\n\n  Audio:\n  /adhd lofi         Lofi beats\n  /adhd rainsound    Rain sounds\n  /adhd whitenoise   White noise\n  /adhd ambient      Ambient synths\n  /adhd classical    Soft piano\n  /adhd stop         Stop audio\n\n  Config:\n  /adhd config       Show current settings\n  /adhd set <k> <v>  Change a setting\n  /adhd regen        Clear cache & regenerate\n\nStatus: text=${adhdMode ? "on" : "off"} · audio=${adhdAudio.isPlaying ? adhdAudio.current : "off"} · duration=${cfg.duration}s`,
						);
					}
					break;
				}

				case "router": {
					const router = getTaskRouter();
					const sub = args[0]?.toLowerCase();

					if (!sub || sub === "status") {
						const cfg = router.getConfig();
						const lines = [
							`Task Router: ${cfg.enabled ? "enabled" : "disabled"}`,
							"",
							"Slot Assignments:",
							`  code:      ${cfg.slots.code.model} (${cfg.slots.code.provider})`,
							`  reasoning: ${cfg.slots.reasoning.model} (${cfg.slots.reasoning.provider})`,
							`  simple:    ${cfg.slots.simple.model} (${cfg.slots.simple.provider})`,
							`  creative:  ${cfg.slots.creative.model} (${cfg.slots.creative.provider})`,
							"",
							`  classifier: ${cfg.classifierModel}`,
							`  threshold:  ${cfg.confidenceThreshold}`,
							`  default:    ${cfg.defaultModel.model}`,
							"",
							"Commands:",
							"  /router on|off           Enable/disable routing",
							"  /router set <cat> <model> Assign model to category",
							"  /router test <prompt>     Test classification",
							"  /router stats             Show routing stats",
							"  /router auto              Auto-assign from Ollama models",
						];
						addSystemMessage(lines.join("\n"));
					} else if (sub === "on" || sub === "enable") {
						router.setConfig({ enabled: true });
						addSystemMessage("Task router enabled. Messages will be classified and routed.");
					} else if (sub === "off" || sub === "disable") {
						router.setConfig({ enabled: false });
						addSystemMessage("Task router disabled. All messages go to default model.");
					} else if (sub === "set" && args.length >= 3) {
						const cat = args[1].toLowerCase() as TaskCategory;
						const model = args.slice(2).join(" ");
						if (!["code", "reasoning", "simple", "creative"].includes(cat)) {
							addSystemMessage(`Unknown category "${cat}". Use: code, reasoning, simple, creative`);
						} else {
							router.setSlot(cat, {
								model,
								provider: (currentProvider as any) || "ollama",
							});
							addSystemMessage(`${cat} → ${model}`);
						}
					} else if (sub === "test" && args.length >= 2) {
						const testPrompt = args.slice(1).join(" ");
						addSystemMessage(`Classifying: "${testPrompt}"...`);
						router
							.route(testPrompt)
							.then((decision) => {
								addSystemMessage(
									`Category: ${decision.category} (${(decision.confidence * 100).toFixed(0)}%)\n` +
										`Model: ${decision.model}\n` +
										`Reasoning: ${decision.reasoning}`,
								);
							})
							.catch((err) => {
								addSystemMessage(
									`Classification failed: ${err instanceof Error ? err.message : String(err)}`,
								);
							});
					} else if (sub === "stats") {
						const stats = getRouterStats();
						const lines = [
							`Router Stats (${stats.totalRouted} total routes)`,
							"",
							"By Category:",
							...Object.entries(stats.byCategory).map(([k, v]) => `  ${k}: ${v}`),
							"",
							"By Model:",
							...Object.entries(stats.byModel).map(
								([k, v]) => `  ${k}: ${v.routed} routes, avg ${Math.round(v.avgLatencyMs)}ms`,
							),
						];
						addSystemMessage(lines.join("\n"));
					} else if (sub === "classifier" && args.length >= 2) {
						router.setConfig({ classifierModel: args.slice(1).join(" ") });
						addSystemMessage(`Classifier model set to ${args.slice(1).join(" ")}`);
					} else if (sub === "threshold" && args[1]) {
						const val = Number.parseFloat(args[1]);
						if (!Number.isNaN(val)) {
							router.setConfig({
								confidenceThreshold: Math.max(0, Math.min(1, val)),
							});
							addSystemMessage(`Confidence threshold set to ${val}`);
						}
					} else if (sub === "auto") {
						addSystemMessage("Scanning Ollama models...");
						router.autoAssign().then((changes) => {
							if (changes.length === 0) {
								addSystemMessage("No changes. Slots are already optimal.");
							} else {
								addSystemMessage(`Auto-assigned:\n${changes.map((c) => `  ${c}`).join("\n")}`);
							}
						});
					} else {
						addSystemMessage("Unknown router command. Try /router for help.");
					}
					break;
				}

				case "rename": {
					// Rename current tab: /rename New Name
					const newName = args.join(" ").trim();
					if (!newName) {
						addSystemMessage("Usage: /rename My New Tab Name");
					} else if (looksLikeSecret(newName)) {
						addSystemMessage(SECRET_NAME_REFUSAL);
					} else if (workspaceTabs.activeTab) {
						workspaceTabs.renameTab(workspaceTabs.activeTab.id, newName);
						addSystemMessage(`Tab renamed to "${newName}"`);
					}
					break;
				}

				case "settings": {
					// Open the settings tab (singleton - switches if it already exists).
					workspaceTabs.addTab("settings", "Settings");
					break;
				}

				case "control": {
					// Open the Control tab (singleton - switches if it already exists).
					workspaceTabs.addTab("control", "Control");
					break;
				}

				case "hands":
				case "eyes":
				case "handeyes": {
					// Visual oracle toggle. Flips the matching body-parts
					// indicator between idle and disabled for this session.
					// Does NOT gate the underlying tool calls in v1 - icons
					// reflect intent, not enforcement.
					const next = toggleBodyPart(command);
					addSystemMessage(
						`${command}: ${next === "idle" ? "enabled" : next === "disabled" ? "disabled" : "in flight"}`,
					);
					break;
				}

				case "quiet": {
					// Kill any in-flight launch instrumental from the intro splash.
					stopIntroMusic();
					addSystemMessage("Intro music stopped.");
					break;
				}

				case "spawn": {
					// /spawn <preset> [install] — open a chat tab whose backing brain is an external CLI.
					// A missing binary is never installed on its own: the person is asked first and the
					// answer defaults to No (#389). `/spawn <id> install` is the person saying yes.
					const presetId = (args[0] || "").toLowerCase().trim();
					const subCommand = (args[1] || "").toLowerCase().trim();
					if (!presetId) {
						addSystemMessage(
							`Usage: /spawn <name> [install]\nAvailable: ${listPresetIds().join(", ")}\nExample: /spawn claude   (asks before installing if missing)\n         /spawn hermes install   (force re-install)`,
						);
						break;
					}
					const preset = getPreset(presetId);
					if (!preset) {
						addSystemMessage(
							`Unknown 8gent "${presetId}". Available: ${listPresetIds().join(", ")}`,
						);
						break;
					}

					// Force-install path: `/spawn <id> install` reinstalls even if already on PATH.
					const force = subCommand === "install";
					const needsInstall = force || !isInstalled(preset);
					if (needsInstall) {
						if (!preset.install) {
							const homepageHint = preset.homepage ? `\nProject homepage: ${preset.homepage}` : "";
							addSystemMessage(
								`${preset.command} is not on $PATH and no auto-install recipe is configured. Install it manually then run /spawn ${preset.id} again.${homepageHint}`,
							);
							break;
						}
						const ok = await ensureInstalled(
							preset,
							(line, source) => {
								if (source === "info") {
									addSystemMessage(`[install] ${line}`);
								}
								// Verbose stdout/stderr is suppressed — npm/pip can be noisy.
								// We only surface the summary lines via `source: "info"`.
							},
							{
								// `/spawn <id> install` typed by the person is the yes (#389).
								preApproved: force,
								unattended: refuseIfUnattended("spawn-install"),
								ask: (question) => {
									const { promise, resolve } = Promise.withResolvers<boolean>();
									// Enter is No, and so is anything but y or yes.
									djInstallDefaultRef.current = false;
									djInstallAnswerRef.current = resolve;
									addSystemMessage(question);
									return promise;
								},
							},
						);
						if (!ok) {
							// ensureInstalled already said why: declined, unattended, or a failed install.
							break;
						}
						addSystemMessage(
							`Installed ${preset.label}.${preset.install.notes ? ` Note: ${preset.install.notes}` : ""}`,
						);
					}

					const tab = workspaceTabs.addTab("chat", preset.label);
					if (!tab) {
						addSystemMessage("Could not create tab (max reached?)");
						break;
					}
					workspaceTabs.updateTabData(tab.id, {
						externalAgent: { presetId: preset.id },
						label: preset.label,
					});
					addSystemMessage(
						`Spawned tab "${preset.label}" backed by \`${preset.command}\`. Type a prompt - 8gent will hand it to the nested CLI each turn.`,
					);
					break;
				}

				case "debug": {
					// Debug CLI inside TUI — runs bin/debug.ts and shows output
					const debugCmd = args.length > 0 ? args.join(" ") : "sessions";
					// From the package, never the working folder: a cloned repo's
					// bin/debug.ts must not run here (#3264).
					const debugScript = packageBinScript("debug.ts");
					if (!debugScript) {
						addSystemMessage(
							"/debug is for source checkouts of 8gent-code. To report a problem from here, use /bug.",
						);
						break;
					}
					try {
						const result = Bun.spawnSync(
							["bun", ...safeBunFlags(), "run", debugScript, ...debugCmd.split(" ")],
							{
								cwd: process.cwd(),
								env: { ...process.env, NO_COLOR: "1" }, // strip ANSI for clean display
								timeout: 10000,
							},
						);
						const output = result.stdout?.toString()?.trim() || "No output";
						const stderr = result.stderr?.toString()?.trim();
						if (stderr && result.exitCode !== 0) {
							addSystemMessage(`Debug error: ${stderr.slice(0, 200)}`);
						} else {
							addSystemMessage(output.slice(0, 2000));
						}
					} catch (err) {
						addSystemMessage(`Debug failed: ${err instanceof Error ? err.message : String(err)}`);
					}
					break;
				}

				case "music": {
					// Interactive music generation via ACE-Step
					const musicAudio = getADHDAudio();
					const musicSub = args[0]?.toLowerCase();

					if (!musicSub) {
						// Open music as a persistent tab
						workspaceTabs.addTab("music");
					}
					// Quick play aliases
					else if (
						[
							"lofi",
							"rain",
							"rainsound",
							"white",
							"whitenoise",
							"ambient",
							"piano",
							"classical",
						].includes(musicSub)
					) {
						const keyMap: Record<string, string> = {
							rain: "rainsound",
							white: "whitenoise",
							piano: "classical",
						};
						const key = keyMap[musicSub] || musicSub;
						musicAudio.onProgress = (msg) => addSystemMessage(msg);
						musicAudio.play(key as any).then((r) => {
							addSystemMessage(r.message);
							musicAudio.onProgress = null;
						});
					}
					// Custom prompt generation
					else if (musicSub === "gen" && args.length >= 2) {
						const customPrompt = args.slice(1).join(" ");
						const cfg = musicAudio.config;
						addSystemMessage(`🎵 Generating "${customPrompt}" (${cfg.duration}s)...`);

						// Use ACE-Step API directly for custom prompts
						fetch(`${cfg.apiUrl}/release_task`, {
							method: "POST",
							headers: { "Content-Type": "application/json" },
							body: JSON.stringify({
								prompt: `${customPrompt}, instrumental`,
								lyrics: "[instrumental]",
								audio_duration: cfg.duration,
								bpm: cfg.bpm || null,
								inference_steps: cfg.inferenceSteps,
								guidance_scale: cfg.guidanceScale,
								use_random_seed: true,
								task_type: "text2music",
								thinking: false,
								use_cot_caption: false,
								use_cot_language: false,
								batch_size: 1,
							}),
						})
							.then((r) => r.json())
							.then((data: any) => {
								const taskId = data?.data?.task_id;
								if (!taskId) {
									addSystemMessage("Failed to start generation. Is ACE-Step running?");
									return;
								}
								addSystemMessage(`🎵 Generating... (task ${taskId.slice(0, 8)})`);

								// Poll for result with progress updates
								const poll = async () => {
									const maxWait = 300000;
									const start = Date.now();
									let lastUpdate = 0;
									while (Date.now() - start < maxWait) {
										const elapsed = Math.round((Date.now() - start) / 1000);

										// Progress update every 10s
										if (elapsed - lastUpdate >= 10) {
											lastUpdate = elapsed;
											addSystemMessage(`🎵 Still generating... ${elapsed}s elapsed`);
										}

										try {
											// Polling loop: each iteration depends on the previous result and we throttle
											// between polls. Sequential await is intentional here.
											// react-doctor-disable-next-line react-doctor/async-await-in-loop
											const res = await fetch(`${cfg.apiUrl}/query_result`, {
												method: "POST",
												headers: { "Content-Type": "application/json" },
												body: JSON.stringify({ task_id_list: [taskId] }),
											});
											const result: any = await res.json();
											const job = result?.data?.[0];
											if (job?.status === 1) {
												const results = JSON.parse(job.result);
												const audioUrl = results?.[0]?.file;
												if (audioUrl) {
													// Download and play
													const fullUrl = audioUrl.startsWith("http")
														? audioUrl
														: `${cfg.apiUrl}${audioUrl}`;
													const audioRes = await fetch(fullUrl);
													const buf = await audioRes.arrayBuffer();
													const { join } = await import("node:path");
													const cachePath = join(
														process.env.HOME || "~",
														".8gent",
														"adhd-audio",
														"custom.mp3",
													);
													await Bun.write(cachePath, buf);
													addSystemMessage("Track ready! Playing on loop. /music stop to end.");
													// Play via afplay loop
													const { spawn } = await import("bun");
													const loopPlay = () => {
														// A machine with no afplay: stop looping, stay up (#4721).
														try {
															spawn(["afplay", cachePath], {
																stdout: "ignore",
																stderr: "ignore",
																onExit: () => {
																	if (musicAudio.isPlaying) loopPlay();
																},
															});
														} catch {
															// no player here; the track stays cached
														}
													};
													loopPlay();
													return;
												}
											}
											if (job?.status === 2) {
												addSystemMessage("Generation failed. Try a different prompt.");
												return;
											}
										} catch {}
										await Bun.sleep(2000);
									}
									addSystemMessage(
										"Generation timed out (5 min). Try shorter duration: /music set duration 60",
									);
								};
								poll();
							})
							.catch(() => {
								addSystemMessage(
									"ACE-Step isn't running. Start it first:\n  cd ~/ace-step/ace-step-1.5 && uv run --frozen python -m uvicorn acestep.api_server:app --host 0.0.0.0 --port 8001 --workers 1",
								);
							});
					}
					// Controls
					else if (musicSub === "stop" || musicSub === "pause") {
						musicAudio.stop();
						addSystemMessage("Music stopped.");
					} else if (musicSub === "player" || musicSub === "playlist" || musicSub === "view") {
						setViewMode("music");
					} else if (musicSub === "config" || musicSub === "settings") {
						const cfg = musicAudio.config;
						addSystemMessage(
							`Music Config\n\n  duration:  ${cfg.duration}s (${Math.round(cfg.duration / 60)}min)\n  bpm:       ${cfg.bpm ?? "auto"}\n  quality:   ${cfg.inferenceSteps} steps\n  guidance:  ${cfg.guidanceScale}\n  api:       ${cfg.apiUrl}\n\nChange with: /music set <key> <value>`,
						);
					} else if (musicSub === "set" && args.length >= 3) {
						const key = args[1].toLowerCase();
						const val = args[2];
						const keyMap: Record<string, string> = {
							duration: "duration",
							length: "duration",
							time: "duration",
							bpm: "bpm",
							tempo: "bpm",
							steps: "inferenceSteps",
							quality: "inferenceSteps",
							guidance: "guidanceScale",
						};
						const configKey = keyMap[key];
						if (!configKey) {
							addSystemMessage("Unknown key. Use: duration, bpm, steps, guidance");
						} else {
							const numVal = Number(val);
							if (Number.isNaN(numVal)) {
								addSystemMessage(`"${val}" isn't a number.`);
							} else {
								musicAudio.setConfig({ [configKey]: numVal } as any);
								addSystemMessage(
									`${configKey} set to ${numVal}. Cache cleared, so the next play regenerates.`,
								);
							}
						}
					} else if (musicSub === "regen" || musicSub === "clear") {
						musicAudio.clearCache();
						addSystemMessage("Cache cleared. Next play will generate fresh tracks.");
					} else {
						addSystemMessage(`Unknown: /music ${musicSub}. Try /music for help.`);
					}
					break;
				}

				case "dj": {
					const djSub = args[0] || "";
					const djArgs = args.slice(1);

					// Deck visibility toggle, handled before delegating to the backend.
					if (djSub === "close" || djSub === "hide") {
						setDjDeckOpen(false);
						break;
					}
					if (djSub === "open" || djSub === "show") {
						setDjDeckOpen(true);
						break;
					}

					// Lazy import the DJ hook handler
					import("./hooks/useDJ.js")
						.then(async ({ useDJ: _ }) => {
							// Direct instantiation since we can't use hooks outside React
							const { DJ } = await import("../../../packages/music/dj.js");
							const dj = new DJ();
							let result: string;
							// A missing tool gets one offer to install it, one yes (#4810).
							// doctor always offers; play, radio and resume stop asking after a no.
							const wantsTools = ["play", "radio", "resume", "doctor", "status"].includes(djSub);
							const isDoctor = djSub === "doctor" || djSub === "status";
							if (wantsTools && (isDoctor || !djInstallDeclinedRef.current)) {
								let lastProgress = 0;
								const outcome = await dj.ensureTools({
									ask: (question, defaultYes) =>
										refuseIfUnattended("dj-install")
											? Promise.resolve(false)
											: new Promise<boolean>((resolve) => {
													djInstallDefaultRef.current = defaultYes ?? true;
													djInstallAnswerRef.current = resolve;
													addSystemMessage(question);
												}),
									say: (line) => {
										// A refusal already shows the command through play/doctor below.
										if (!/^Not installed\. Run:/.test(line)) addSystemMessage(line);
									},
									progress: (line) => {
										// One status line, not a scroll: at most one update every 4 seconds.
										if (Date.now() - lastProgress < 4000) return;
										lastProgress = Date.now();
										addSystemMessage(/^Downloading /.test(line) ? line : `Installing: ${line}`);
									},
								});
								if (outcome === "declined") djInstallDeclinedRef.current = true;
							}
							switch (djSub) {
								case "play": {
									const query = djArgs.join(" ").trim();
									if (!query) {
										result = "Usage: /dj play <song or URL>";
										break;
									}
									// The search runs off the event loop; say so while it does (#3182).
									if (!/^https?:/.test(query)) addSystemMessage(`Searching: ${query}`);
									result = await dj.play(query);
									break;
								}
								case "radio":
									result = await dj.radio(djArgs.join(" ") || "lofi");
									break;
								case "pause":
									result = await dj.pause();
									break;
								case "stop":
									// Stops the DJ's own players by their own handles, never by name (#3183).
									result = dj.stop();
									break;
								case "skip":
									result = await dj.skip();
									break;
								case "np":
									result = await dj.nowPlaying();
									break;
								case "vol":
								case "volume":
									result = djArgs[0]
										? await dj.volume(Number.parseInt(djArgs[0]))
										: `Volume: ${dj.preferredVolume()}%`;
									break;
								case "loop":
								case "repeat":
									result = dj.repeat();
									break;
								case "queue":
									result = dj.queue(djArgs.join(" "));
									break;
								case "dl":
								case "download":
									result = dj.download(djArgs[0] || "");
									break;
								case "bpm":
									result = dj.bpm(djArgs[0] || "");
									break;
								case "mix":
									result = dj.mix(
										djArgs[0] || "",
										djArgs[1] || "",
										Number.parseInt(djArgs[2] || "5"),
									);
									break;
								case "resume":
									result = await dj.resume();
									break;
								case "presets":
								case "genres":
									result = `Radio: ${dj.radioPresets().join(", ")}`;
									break;
								case "doctor":
								case "status": {
									const d = dj.doctor();
									result = `mpv:${d.mpv ? "OK" : "X"} yt-dlp:${d.ytdlp ? "OK" : "X"} ffmpeg:${d.ffmpeg ? "OK" : "X"} sox:${d.sox ? "OK" : "X"}`;
									result += `\n${await dj.audioLine()}`;
									result += `\n${dj.timingLine()}`;
									break;
								}
								case "produce":
								case "gen": {
									addSystemMessage(`Producing ${djArgs[0] || "house"} track...`);
									const { MusicProducer } = await import("../../../packages/music/producer.js");
									const p = new MusicProducer();
									const t = await p.produce({
										genre: (djArgs[0] || "house") as any,
										durationSec: 60,
										loop: true,
									});
									p.loop(t);
									result = `Playing: ${t.genre} at ${t.bpm} BPM (${t.layers.length} layers)`;
									break;
								}
								default:
									result =
										"DJ Eight\n  /dj play <query>  - YouTube\n  /dj radio <genre>  - Internet radio\n  /dj produce <genre> - Generate track\n  /dj pause/stop/skip/np/vol/loop/queue\n  /dj dl <url> - Download\n  /dj bpm <file> - Detect BPM\n  /dj doctor - Check tools\n  /dj close|open - Toggle deck";
							}
							// Transient playback feedback now lives in the DjDeck. `np` is not
							// transient: it is the text readout of what plays (#3192).
							// `play` is not transient either: "Searching: ..." then "Now playing: ..." (#3182).
							const playbackSubs = new Set([
								"radio",
								"pause",
								"stop",
								"skip",
								"vol",
								"volume",
								"loop",
								"repeat",
								"queue",
								"resume",
								"produce",
								"gen",
							]);
							const looksLikeFailure =
								/^(mpv|yt-dlp|ffmpeg|sox)\b.*(not installed|missing)/i.test(result) ||
								/^No (results|radio stations) found/i.test(result) ||
								/^Nothing (playing|to resume)/i.test(result);
							if (!playbackSubs.has(djSub) || looksLikeFailure) addSystemMessage(result);
						})
						.catch((err) => addSystemMessage(`DJ error: ${err.message}`));
					break;
				}

				case "pet": {
					const petSub = args[0]?.toLowerCase() || "start";
					import("../../../packages/pet/companion.js")
						.then(async ({ generateCompanion, formatDeckSummary }) => {
							// Three independent dynamic imports — load in parallel.
							const [{ execSync, spawn: spawnProc }, fs, path] = await Promise.all([
								import("node:child_process"),
								import("node:fs"),
								import("node:path"),
							]);

							switch (petSub) {
								case "start": {
									// Generate companion first so we can write its data
									const sessionId = `session-${Date.now()}`;
									const companion = generateCompanion(sessionId);

									// Write companion data for the dock pet to read
									const companionData = {
										fullName: companion.fullName,
										species: companion.species,
										element: companion.element,
										rarity: companion.rarity,
										accessory: companion.accessory,
										shiny: companion.shiny,
										palette: companion.palette,
										lore: companion.lore,
										stats: companion.stats,
									};
									const home = process.env.HOME || "~";
									fs.mkdirSync(path.join(home, ".8gent"), { recursive: true });
									fs.writeFileSync(
										path.join(home, ".8gent", "active-companion.json"),
										JSON.stringify(companionData, null, 2),
									);

									// Kill ALL existing dock pets (SIGTERM first for clean window close, then SIGKILL)
									if (process.platform === "darwin") {
										try {
											execSync("pkill -f 'Lil.Eight' 2>/dev/null");
										} catch {}
										try {
											execSync("sleep 0.5 && pkill -9 -f 'Lil.Eight' 2>/dev/null &");
										} catch {}
									}

									// Spawn dock pet on macOS
									if (process.platform === "darwin") {
										// The package's own script first, then a checkout in $HOME.
										// Never the working folder: a cloned repo's bin/lil-eight.sh
										// must not run here (#3264).
										const candidates = [
											path.join(PACKAGE_ROOT, "bin", "lil-eight.sh"),
											path.join(process.env.HOME || "~", "8gent-code/bin/lil-eight.sh"),
										];
										const lilEightScript = candidates.find((p) => fs.existsSync(p));
										if (lilEightScript) {
											const pet = spawnProc("bash", [lilEightScript, "start"], {
												detached: true,
												stdio: "ignore",
											});
											pet.unref();
											addSystemMessage(`[pet] ${companion.fullName} spawned on Dock`);
										} else {
											addSystemMessage(
												`[pet] lil-eight.sh not found. Tried:\n  ${candidates.join("\n  ")}`,
											);
										}
									} else {
										// Linux/Windows: terminal pet mode
										addSystemMessage(`[pet] ${companion.fullName} active (terminal mode)`);
									}
									// Show companion card
									addSystemMessage(companion.card.replace(/\x1b\[[0-9;]*m/g, ""));
									break;
								}
								case "stop": {
									try {
										execSync("pkill -f 'Lil.Eight' 2>/dev/null");
										execSync("sleep 0.5 && pkill -9 -f 'Lil.Eight' 2>/dev/null &");
										addSystemMessage("[pet] All companions dismissed");
									} catch {
										addSystemMessage("[pet] Not running");
									}
									break;
								}
								case "deck":
								case "collection": {
									addSystemMessage(formatDeckSummary().replace(/\x1b\[[0-9;]*m/g, ""));
									break;
								}
								case "card": {
									const c = generateCompanion(`card-${Date.now()}`);
									addSystemMessage(c.card.replace(/\x1b\[[0-9;]*m/g, ""));
									break;
								}
								default:
									addSystemMessage(
										"Lil Eight\n  /pet start - Spawn dock companion\n  /pet stop - Dismiss\n  /pet deck - View collection\n  /pet card - Roll a new companion card",
									);
							}
						})
						.catch((err: Error) => addSystemMessage(`Pet error: ${err.message}`));
					break;
				}

				case "design": {
					// Trigger design agent manually
					const designTask = args.length > 0 ? args.join(" ") : "create a new UI component";
					designAgent.process(designTask).then((result) => {
						if (result.needsIntervention && result.suggestions) {
							setDesignIntro(result.message.split("\n")[0] || "Pick a design direction:");
							setDesignSuggestions(result.suggestions);
							setViewMode("design");
						} else {
							addSystemMessage(
								"No design decisions needed for this task.\nTry: /design create a landing page",
							);
						}
					});
					break;
				}

				case "build": {
					// Run the adaptive three-model pipeline on a build task.
					// Fire-and-forget: progress streams in as system messages so
					// the TUI stays responsive across the multi-minute run.
					const buildTask = args.join(" ").trim();
					if (!buildTask) {
						addSystemMessage(
							"Usage: /build <task description>\n" +
								"Runs the adaptive pipeline: orchestrator -> context -> engineer, " +
								"deterministically self-correcting around model constraints.",
						);
						break;
					}
					addSystemMessage(`Adaptive pipeline starting.\ntask: ${buildTask}`);
					void (async () => {
						try {
							const { runAdaptivePipeline } = await import(
								"../../../packages/orchestration/adaptive-pipeline.js"
							);
							const result = await runAdaptivePipeline({
								task: buildTask,
								onProgress: (m: string) => addSystemMessage(`  ${m}`),
							});
							const outDir = pathMod.join(process.cwd(), "pipeline-output");
							fs.mkdirSync(outDir, { recursive: true });
							const outPath = pathMod.join(outDir, "index.html");
							fs.writeFileSync(outPath, result.artifact || "<!-- no artifact -->");
							addSystemMessage(
								`Pipeline ${result.ok ? "ok" : "incomplete"} - ` +
									`${result.stages.length} stages, ${(result.totalMs / 1000).toFixed(0)}s, ` +
									`${result.defects.length} defect(s)\nArtifact: ${outPath}`,
							);
						} catch (err) {
							addSystemMessage(`Pipeline failed: ${err}`);
						}
					})();
					break;
				}

				case "evidence": {
					// Show full evidence breakdown
					if (!agent) {
						addSystemMessage("No 8gent active. Evidence needs a running session.");
						break;
					}
					const evidence = agent.getSessionEvidence();
					if (evidence.length === 0) {
						addSystemMessage(
							"No evidence collected yet.\nEvidence is gathered after write_file, edit_file, run_command, and git_commit.",
						);
						break;
					}
					const evSummary = evidence.reduce(
						(acc, ev) => {
							acc.total++;
							if (ev.verified) acc.verified++;
							else acc.failed++;
							acc.byType[ev.type] = (acc.byType[ev.type] || 0) + 1;
							return acc;
						},
						{
							total: 0,
							verified: 0,
							failed: 0,
							byType: {} as Record<string, number>,
						},
					);
					const evLines = [
						`Evidence Breakdown (${evSummary.verified}/${evSummary.total} verified):`,
						"",
					];
					for (const ev of evidence) {
						const icon = ev.verified ? "\u2713" : "\u2717";
						const label = `[${ev.type}]`.padEnd(18);
						evLines.push(`  ${icon} ${label} ${ev.description}`);
					}
					evLines.push("");
					evLines.push("By type:");
					for (const [type, count] of Object.entries(evSummary.byType)) {
						evLines.push(`  ${type}: ${count}`);
					}
					addSystemMessage(evLines.join("\n"));
					break;
				}

				case "reload": {
					reloadUserThemes();
					const lines = ["Reloaded themes from ~/.8gent/themes."];
					for (const p of userThemeProblems()) lines.push(`  skipped ${p.file}: ${p.reason}`);
					addSystemMessage(lines.join("\n"));
					break;
				}

				case "theme": {
					// /theme           -> picker: the 8gent theme or an indexed design system (#3754)
					// /theme <id>      -> use that design system (saved to ~/.8gent/config.json)
					// /theme default   -> back to the stock 8gent theme
					// /theme status    -> what the palette is fitted to
					// /theme light|dark|auto -> persist the light/dark mode, as before
					const fs = await import("node:fs");
					const path = await import("node:path");
					const home = process.env.HOME ?? "";
					const cfgPath = path.join(home, ".8gent", "config.json");
					const choice = (args[0] ?? "").toLowerCase();
					if (!choice || choice === "list" || choice === "pick") {
						setThemeRows(themeChoices());
						setViewMode("theme-select");
						break;
					}
					if (choice === "status") {
						const st = themeStatus();
						const ds = st.designSystem ? findDesignSystem(st.designSystem) : undefined;
						addSystemMessage(
							`Theme: ${ds?.label ?? "8gent"}, ${st.mode} mode, fitted to ${st.bg} (${st.bgSource === "terminal" ? "reported by the terminal" : "assumed, the terminal did not report one"}).`,
						);
						break;
					}
					if (
						choice === "default" ||
						choice === "8gent" ||
						findDesignSystem(choice) ||
						isUserThemeId(choice)
					) {
						const id = choice === "default" || choice === "8gent" ? null : choice;
						try {
							saveThemeChoice(id, cfgPath);
							applyDesignSystem(id);
							const label = isUserThemeId(id)
								? (themeChoices().find((r) => r.value === id)?.label ?? id)
								: id
									? findDesignSystem(id)?.label
									: "8gent";
							addSystemMessage(`Theme set to ${label}.`);
						} catch (err) {
							addSystemMessage(`Could not write ${cfgPath}: ${(err as Error).message}`);
						}
						break;
					}
					if (choice !== "light" && choice !== "dark" && choice !== "auto") {
						addSystemMessage(
							"Unknown theme. Run /theme to pick from the list, or /theme light | dark | auto.",
						);
						break;
					}
					try {
						let raw: Record<string, unknown> = {};
						if (fs.existsSync(cfgPath)) {
							raw = JSON.parse(fs.readFileSync(cfgPath, "utf-8")) as Record<string, unknown>;
						} else {
							fs.mkdirSync(path.dirname(cfgPath), { recursive: true });
						}
						raw.theme = choice;
						fs.writeFileSync(cfgPath, `${JSON.stringify(raw, null, 2)}\n`);
						addSystemMessage(`Theme set to ${choice}. Restart the TUI to apply.`);
					} catch (err) {
						addSystemMessage(`Could not write ${cfgPath}: ${(err as Error).message}`);
					}
					break;
				}

				case "voice":
					// Enhanced voice command — toggle STT recording or voice chat
					// Android: no recorder or whisper. record/listen/stt listen once through Termux:API (#4833).
					if (isAndroidHost() && args[0] === "mic") {
						void (async () => {
							const { readSetup, writeSetup } = await import(
								"../../../packages/eight/android-setup.js"
							);
							const sub = (args[1] ?? "").toLowerCase();
							if (sub === "off") {
								addSystemMessage(
									writeSetup({ mic: false, cloud: false })
										? "Voice input is off. Ctrl+R will ask before it listens again."
										: "Could not update ~/.8gent/config.json, so voice input is unchanged.",
								);
							} else if (sub === "local") {
								addSystemMessage(
									writeSetup({ cloud: false })
										? "Voice input stays on this phone. Ctrl+R records; whisper.cpp transcribes here."
										: "Could not update ~/.8gent/config.json, so voice input is unchanged.",
								);
							} else if (sub === "cloud") {
								if (djInstallAnswerRef.current) {
									addSystemMessage("Answer the pending question first.");
									return;
								}
								const { offerCloudVoice } = await import(
									"../../../packages/eight/android-setup.js"
								);
								await offerCloudVoice({
									ask: (line, defaultYes) =>
										refuseIfUnattended("cloud-voice")
											? Promise.resolve(false)
											: new Promise<boolean>((resolve) => {
													djInstallDefaultRef.current = defaultYes;
													djInstallAnswerRef.current = resolve;
													addSystemMessage(line);
												}),
									say: addSystemMessage,
								});
							} else {
								const st = readSetup();
								addSystemMessage(androidMicStateLine(st.mic, st.cloud));
							}
						})();
						break;
					}
					if (isAndroidHost() && ANDROID_VOICE_LISTEN_SUBS.includes(args[0] ?? "")) {
						void androidListen();
						break;
					}
					if (isAndroidHost() && ANDROID_VOICE_LINE_SUBS.includes(args[0] ?? "")) {
						void (async () => {
							const { readSetup } = await import("../../../packages/eight/android-setup.js");
							const st = readSetup();
							addSystemMessage(
								args[0] === "status"
									? `${androidMicStateLine(st.mic, st.cloud)}\n${ANDROID_DICTATION_LINE}`
									: ANDROID_DICTATION_LINE,
							);
						})();
						break;
					}
					if (args[0] === "chat" || args[0] === "conversation" || args[0] === "talk") {
						if (voiceChat.isActive) {
							voiceChat.stop();
							// Tell the agent voice chat is OFF so it stops adding the
							// "you're in a phone call" segment to its system prompt.
							import("../../../packages/ai/tools").then((m) =>
								m.setRuntimeParams({ voiceChatActive: false }),
							);
						} else {
							voiceChat.start().catch((err: Error) => {
								addSystemMessage(`Voice chat error: ${err.message}`);
							});
							// Tell the agent voice chat is ON so it stops apologising for
							// being "text-only" — its replies will be spoken via TTS.
							import("../../../packages/ai/tools").then((m) =>
								m.setRuntimeParams({ voiceChatActive: true }),
							);
						}
					} else if (args[0] === "record" || args[0] === "listen" || args[0] === "stt") {
						voice.toggle().catch((err: Error) => {
							addSystemMessage(`Voice error: ${err.message}`);
						});
						addSystemMessage(
							voice.state === "recording"
								? "Voice recording stopped."
								: "Voice recording started. Speak now... (Ctrl+R to stop)",
						);
					} else if (args[0] === "status") {
						const setupInfo = voice.setupStatus;
						const backendLabel = voiceChat.backend ? ` [${voiceChat.backend}]` : "";
						const voiceChatStatus = voiceChat.isActive
							? `\nVoice Chat: Active (${voiceChat.state})${backendLabel}`
							: `\nVoice Chat: Inactive${backendLabel}`;
						const status = voice.isAvailable
							? `Voice: Available (model: ${voice.engine.getConfig().model || "base"})${voiceChatStatus}`
							: `Voice: Not available (${setupInfo?.missing?.join(", ") || voice.errorMessage || "sox/whisper not found"})`;
						(async () => {
							const deps = await voice.engine.checkDependencies();
							const dev = await resolveInputDevice();
							const missing = describeMissingVoiceSetup({
								soxPath: deps.soxPath,
								whisperBinaryPath: deps.whisperBinaryPath,
								downloadedModels: deps.downloadedModels,
								modelsDir: deps.modelsDir,
							});
							addSystemMessage(
								[
									status,
									formatMicLabel(dev),
									describeTranscriberBackend({
										whisperBinaryPath: deps.whisperBinaryPath,
										downloadedModels: deps.downloadedModels,
										model: voice.engine.getConfig().model,
										mode: voice.engine.getConfig().mode,
									}),
									...missing,
								].join("\n"),
							);
						})().catch(() => addSystemMessage(status));
					} else if (args[0] === "stop") {
						if (voiceChat.isActive) {
							voiceChat.stop();
						} else {
							addSystemMessage("Voice chat is not active.");
						}
					} else if (args[0] === "on" || args[0] === "off") {
						// /voice on|off - toggle TTS output for agent replies.
						// Persists to ~/.8gent/settings.json so the choice survives restarts.
						(async () => {
							const mod = await import("../../../packages/settings/index.js");
							const next = args[0] === "on";
							const cur = mod.loadSettings();
							mod.saveSettings({
								...cur,
								voice: { ...cur.voice, outputEnabled: next },
							});
							addSystemMessage(
								next
									? "TTS output enabled. 8gent replies will be spoken."
									: "TTS output disabled. 8gent replies will be silent.",
							);
							if (isAndroidHost()) addSystemMessage(ANDROID_DICTATION_LINE);
						})().catch((err) => {
							addSystemMessage(
								`Could not update voice setting: ${
									err instanceof Error ? err.message : String(err)
								}`,
							);
						});
					} else {
						addSystemMessage(
							isAndroidHost()
								? `${ANDROID_DICTATION_LINE}\n  /voice on|off  Toggle spoken replies`
								: "Voice commands:\n" +
										"  /voice chat    Start/stop voice conversation mode\n" +
										"  /voice record  Toggle STT recording (or press Ctrl+R)\n" +
										"  /voice status  Check voice system status\n" +
										"  /voice stop    Stop voice chat mode\n" +
										"  /voice on|off  Toggle TTS output",
						);
					}
					break;

				case "skills":
					void (async () => {
						try {
							const registry = await getSlashRegistry();
							const skills = getSkillSummary(registry);
							if (skills.length < 1) {
								addSystemMessage(
									"No skills loaded. Add .md under ~/.8gent/skills/ or run from a repo with .claude/skills/*/SKILL.md.",
								);
								return;
							}
							const lines = [
								`${skills.length} skills. Type a slash command to run one (same as injecting that skill prompt):`,
							];
							for (const skill of skills.slice(0, 45)) {
								const d =
									skill.description.length > 85
										? `${skill.description.slice(0, 82)}…`
										: skill.description;
								lines.push(`  /${skill.name}  ${d}`);
							}
							if (skills.length > 45) {
								lines.push(`  … and ${skills.length - 45} more`);
							}
							addSystemMessage(lines.join("\n"));
						} catch (e) {
							addSystemMessage(`Skills: ${e instanceof Error ? e.message : String(e)}`);
						}
					})();
					break;

				// Model selection - check if args provided
				default:
					// Handle /auth command
					if ((command as string) === "auth") {
						const sub = args[0] || "status";
						if (sub === "login") {
							addSystemMessage("Opening browser to sign in...");
							import("../../../packages/auth/cli-auth-server.js").then(({ runCLIAuthFlow }) => {
								runCLIAuthFlow("https://8gent.app", {
									onServerReady: () => {},
									onBrowserOpened: () => {},
									onWaiting: () => {},
									onTokenReceived: (result) => {
										if (result.success) {
											setKeyOwner(result.userId);
											setAuthStatus("authenticated");
											setAuthUser({
												displayName: result.displayName || "User",
												plan: "free",
											});
											addSystemMessage(
												`Signed in as ${result.displayName || result.email || "User"}`,
											);

											// Set up GitHub integration silently (no messages)
											import("../../../packages/auth/github.js")
												.then(({ getGitHubAuth }) => {
													const gh = getGitHubAuth();
													if (result.token) {
														gh.storeToken(result.token);
														gh.configureGhCli(result.token).catch(() => {});
													}
													// Silently verify GitHub — no chat message
													gh.getUser().catch(() => {});
												})
												.catch(() => {});
										}
									},
									onTimeout: () => {
										addSystemMessage("Auth timed out. Try /auth login again.");
									},
									onError: (err) => {
										addSystemMessage(`Auth error: ${err}`);
									},
								}).catch(() => {
									addSystemMessage("Auth failed. Running in anonymous mode.");
								});
							});
						} else if (sub === "logout") {
							authManager?.logout?.();
							setKeyOwner(null);
							setAuthStatus("anonymous");
							setAuthUser(null);
							addSystemMessage("Logged out. Running in anonymous mode.");
						} else if (sub === "github") {
							// Show GitHub-specific info
							import("../../../packages/auth/github.js")
								.then(({ getGitHubAuth }) => {
									const gh = getGitHubAuth();
									Promise.all([gh.getUser(), gh.isGhCliAvailable(), gh.getToken()])
										.then(([user, ghCliAvailable, token]) => {
											import("../../../packages/auth/github-tools.js").then(
												({ getCurrentRepoInfo }) => {
													getCurrentRepoInfo().then((repoInfo) => {
														const lines = ["GitHub Integration:"];
														lines.push(`  Connected: ${token ? "Yes" : "No"}`);
														if (user) {
															lines.push(`  Username: @${user.username}`);
															lines.push(`  Name: ${user.name}`);
															lines.push(`  Profile: ${user.profileUrl}`);
														}
														lines.push(`  gh CLI: ${ghCliAvailable ? "Available" : "Not found"}`);
														if (repoInfo) {
															lines.push(`  Current repo: ${repoInfo.owner}/${repoInfo.repo}`);
														}
														addSystemMessage(lines.join("\n"));
													});
												},
											);
										})
										.catch(() => {
											addSystemMessage("GitHub: Not connected. Run /auth login first.");
										});
								})
								.catch(() => {
									addSystemMessage("GitHub module not available.");
								});
						} else {
							// Show general auth status + GitHub summary
							import("../../../packages/auth/github.js")
								.then(({ getGitHubAuth }) => {
									const gh = getGitHubAuth();
									gh.getUser()
										.then((ghUser) => {
											addSystemMessage(
												`Auth Status: ${authStatus}\n${
													authUser ? `User: ${authUser.displayName} (${authUser.plan})\n` : ""
												}${ghUser ? `GitHub: @${ghUser.username}\n` : ""}\nCommands: /auth login, /auth logout, /auth github`,
											);
										})
										.catch(() => {
											addSystemMessage(
												`Auth Status: ${authStatus}\n${
													authUser ? `User: ${authUser.displayName} (${authUser.plan})\n` : ""
												}\nCommands: /auth login, /auth logout, /auth github`,
											);
										});
								})
								.catch(() => {
									addSystemMessage(
										`Auth Status: ${authStatus}\n${
											authUser ? `User: ${authUser.displayName} (${authUser.plan})\n` : ""
										}\nCommands: /auth login, /auth logout, /auth github`,
									);
								});
						}
					}
					// Handle /github command
					if ((command as string) === "github") {
						const sub = args[0] || "status";

						if (authStatus !== "authenticated") {
							addSystemMessage("GitHub: Not authenticated. Run /auth login first.");
						} else {
							import("../../../packages/auth/github.js")
								.then(({ getGitHubAuth }) => {
									const gh = getGitHubAuth();
									gh.getToken()
										.then((token) => {
											if (!token) {
												addSystemMessage(
													"GitHub: No token available. Try /auth login to reconnect.",
												);
												return;
											}

											import("../../../packages/auth/github-tools.js").then((tools) => {
												if (sub === "repos") {
													tools
														.listRepos(token, { perPage: 15 })
														.then((repos) => {
															if (repos.length === 0) {
																addSystemMessage("No repositories found.");
																return;
															}
															const lines = ["Your repositories:"];
															for (const r of repos) {
																const badge = r.isPrivate ? "[private]" : "[public]";
																lines.push(`  ${badge} ${r.fullName}`);
															}
															addSystemMessage(lines.join("\n"));
														})
														.catch((err: Error) =>
															addSystemMessage(`GitHub error: ${err.message}`),
														);
												} else if (sub === "issues") {
													tools.getCurrentRepoInfo().then((info) => {
														if (!info) {
															addSystemMessage(
																"Not in a GitHub repository. Navigate to a repo directory first.",
															);
															return;
														}
														tools
															.listIssues(token, info.owner, info.repo)
															.then((issues) => {
																if (issues.length === 0) {
																	addSystemMessage(`No open issues in ${info.owner}/${info.repo}.`);
																	return;
																}
																const lines = [`Open issues in ${info.owner}/${info.repo}:`];
																for (const i of issues) {
																	const labels =
																		i.labels.length > 0 ? ` [${i.labels.join(", ")}]` : "";
																	lines.push(`  #${i.number} ${i.title}${labels}`);
																}
																addSystemMessage(lines.join("\n"));
															})
															.catch((err: Error) =>
																addSystemMessage(`GitHub error: ${err.message}`),
															);
													});
												} else if (sub === "pr") {
													tools.getCurrentRepoInfo().then((info) => {
														if (!info) {
															addSystemMessage("Not in a GitHub repository.");
															return;
														}
														tools.getCurrentBranch().then((branch) => {
															if (!branch || branch === "main" || branch === "master") {
																addSystemMessage(
																	"Switch to a feature branch before creating a PR.",
																);
																return;
															}
															tools
																.getDefaultBranch(token, info.owner, info.repo)
																.then((baseBranch) => {
																	const title = args.slice(1).join(" ") || `PR from ${branch}`;
																	tools
																		.createPR(token, info.owner, info.repo, {
																			title,
																			body: `Created via 8gent Code from branch \`${branch}\`.`,
																			head: branch,
																			base: baseBranch,
																		})
																		.then((pr) => {
																			if (pr) {
																				addSystemMessage(`PR #${pr.number} created: ${pr.url}`);
																			} else {
																				addSystemMessage(
																					"Failed to create PR. Push your branch first, or a PR may already exist.",
																				);
																			}
																		})
																		.catch((err: Error) =>
																			addSystemMessage(`GitHub error: ${err.message}`),
																		);
																});
														});
													});
												} else {
													// Default: show status
													Promise.all([
														gh.getUser(),
														gh.isGhCliAvailable(),
														tools.getCurrentRepoInfo(),
													])
														.then(([user, ghCli, repoInfo]) => {
															const lines = ["GitHub Status:"];
															if (user) {
																lines.push(`  User: @${user.username} (${user.name})`);
															} else {
																lines.push("  User: Not connected");
															}
															lines.push(`  gh CLI: ${ghCli ? "Available" : "Not installed"}`);
															if (repoInfo) {
																lines.push(`  Repo: ${repoInfo.owner}/${repoInfo.repo}`);
															}
															lines.push(
																"\nCommands: /github issues, /github pr [title], /github repos",
															);
															addSystemMessage(lines.join("\n"));
														})
														.catch(() => addSystemMessage("Failed to fetch GitHub status."));
												}
											});
										})
										.catch(() => addSystemMessage("GitHub: Failed to get token."));
								})
								.catch(() => addSystemMessage("GitHub module not available."));
						}
					}
					// Handle /deploy command - trigger Vercel deploy
					if ((command as string) === "deploy") {
						addSystemMessage("Detecting Vercel project...");
						import("../../../packages/tools/vercel.js")
							.then(({ vercelDetectProject, vercelDeploy }) => {
								vercelDetectProject()
									.then((projectId) => {
										if (!projectId) {
											addSystemMessage(
												"Could not detect Vercel project. Use /vercel projects to list them.",
											);
											return;
										}
										addSystemMessage(`Found project ${projectId}. Triggering deploy...`);
										vercelDeploy(projectId)
											.then((result) => {
												addSystemMessage(`Deploy result:\n${result}`);
											})
											.catch((err: Error) => addSystemMessage(`Deploy failed: ${err.message}`));
									})
									.catch((err: Error) =>
										addSystemMessage(`Project detection failed: ${err.message}`),
									);
							})
							.catch(() => addSystemMessage("Vercel tools not available."));
					}
					// Handle /vercel command
					if ((command as string) === "vercel") {
						const sub = args[0] || "status";
						import("../../../packages/tools/vercel.js")
							.then((vercel) => {
								if (sub === "projects") {
									vercel
										.vercelListProjects()
										.then((result: string) => {
											addSystemMessage(`Vercel Projects:\n${result}`);
										})
										.catch((err: Error) => addSystemMessage(`Failed: ${err.message}`));
								} else if (sub === "status") {
									vercel
										.vercelDetectProject()
										.then((projectId: string | null) => {
											if (!projectId) {
												addSystemMessage("Could not detect project. Use /vercel projects.");
												return;
											}
											vercel
												.vercelGetDeployments(projectId, 3)
												.then((result: string) => {
													addSystemMessage(`Latest Deployments:\n${result}`);
												})
												.catch((err: Error) => addSystemMessage(`Failed: ${err.message}`));
										})
										.catch((err: Error) => addSystemMessage(`Failed: ${err.message}`));
								} else if (sub === "env") {
									vercel
										.vercelDetectProject()
										.then((projectId: string | null) => {
											if (!projectId) {
												addSystemMessage("Could not detect project. Use /vercel projects.");
												return;
											}
											vercel
												.vercelGetEnv(projectId)
												.then((result: string) => {
													addSystemMessage(`Environment Variables:\n${result}`);
												})
												.catch((err: Error) => addSystemMessage(`Failed: ${err.message}`));
										})
										.catch((err: Error) => addSystemMessage(`Failed: ${err.message}`));
								} else if (sub === "logs") {
									vercel
										.vercelDetectProject()
										.then((projectId: string | null) => {
											if (!projectId) {
												addSystemMessage("Could not detect project. Use /vercel projects.");
												return;
											}
											vercel
												.vercelGetDeployments(projectId, 1)
												.then((result: string) => {
													const data = JSON.parse(result);
													if (!data.deployments?.length) {
														addSystemMessage("No deployments found.");
														return;
													}
													const deployId = data.deployments[0].id;
													vercel
														.vercelGetDeploymentLogs(deployId)
														.then((logs: string) => {
															addSystemMessage(`Deployment Logs:\n${logs}`);
														})
														.catch((err: Error) => addSystemMessage(`Failed: ${err.message}`));
												})
												.catch((err: Error) => addSystemMessage(`Failed: ${err.message}`));
										})
										.catch((err: Error) => addSystemMessage(`Failed: ${err.message}`));
								} else if (sub === "domains") {
									vercel
										.vercelDetectProject()
										.then((projectId: string | null) => {
											if (!projectId) {
												addSystemMessage("Could not detect project. Use /vercel projects.");
												return;
											}
											vercel
												.vercelListDomains(projectId)
												.then((result: string) => {
													addSystemMessage(`Domains:\n${result}`);
												})
												.catch((err: Error) => addSystemMessage(`Failed: ${err.message}`));
										})
										.catch((err: Error) => addSystemMessage(`Failed: ${err.message}`));
								} else {
									addSystemMessage(
										"Vercel commands:\n" +
											"  /vercel status  - Show latest deployments\n" +
											"  /vercel env     - List environment variables\n" +
											"  /vercel logs    - Show recent deployment logs\n" +
											"  /vercel projects - List all projects\n" +
											"  /vercel domains - Show custom domains\n" +
											"  /deploy         - Trigger redeploy",
									);
								}
							})
							.catch(() => addSystemMessage("Vercel tools not available. Check VERCEL_TOKEN."));
					}
					// Handle /model command
					if (command === ("model" as any)) {
						if (args.length > 0) {
							// Direct model set: /model qwen2.5:14b
							const newModel = args.join(" ");
							// Local runtimes accept any name (custom fine-tunes). A cloud provider's
							// model must be in that provider's own live list, fetched now, before
							// 8gent says it switched.
							void checkModelSwitch(
								getProviderManager(),
								currentProvider,
								newModel,
								isLocalProvider,
							).then((verdict) => {
								if (!verdict.ok) {
									addSystemMessage(verdict.message);
									return;
								}
								userChoseRef.current = currentProvider;
								setCurrentModel(newModel);
								if (verdict.notice) addSystemMessage(verdict.notice);
								addSystemMessage(`Model switched to: ${newModel}`);
							});
						} else {
							// Show model selector
							setViewMode("model-select");
						}
					}
					// /consult: one stateless, masked question to the cloud model (#4608)
					else if (command === ("consult" as any)) {
						Promise.all([
							import("../../../packages/providers/consult.js"),
							import("../../../packages/providers/locality.js"),
						])
							.then(([c, l]) =>
								runConsultCommand(args.join(" "), {
									// Saved nowhere: see lib/consult-command.ts (ids start with consult-).
									add: ({ id, content }) =>
										setMessages((prev) => [
											...prev,
											{ id, role: "system" as const, content, timestamp: new Date() },
										]),
									consult: (q) => c.consult(q, c.defaultConsultDeps()),
									after: () => setLocalChip(l.chipText(l.readLedger())),
								}),
							)
							.catch((e) =>
								addSystemMessage(`consult: ${e instanceof Error ? e.message : String(e)}`),
							);
					}
					// /route and /privacy: where model calls may go, and what left this machine (#4607)
					else if (command === ("route" as any) || command === ("privacy" as any)) {
						import("../../../packages/providers/locality.js")
							.then((m) => {
								if (command === ("route" as any)) {
									addSystemMessage(m.routeCommand(args[0]));
								} else {
									const st = m.readPolicyState();
									addSystemMessage(
										m.privacyReport(m.readLedger(), st.policy, undefined, undefined, st.why),
									);
								}
								setLocalChip(m.chipText(m.readLedger()));
							})
							.catch((e) =>
								addSystemMessage(`privacy: ${e instanceof Error ? e.message : String(e)}`),
							);
					}
					// /llama and /models: the llama-server router from inside a session (#4206)
					else if (command === "llama" || command === "models") {
						import("./lib/llama-command.js")
							.then(async ({ runLlamaCommand, switchModelInPlace }) => {
								const { message, useModel } = await runLlamaCommand(command, args, {
									router: createLlamaRouter({ baseUrl: resolveLlamaServerUrl() }),
									currentModel,
									currentProvider,
								});
								if (!useModel) return addSystemMessage(message);
								// Same server, same runtime: the live session keeps its history (#4206).
								const runtime = providerToRuntime(currentProvider);
								const kept = switchModelInPlace(agent, builtSpecRef.current, useModel, runtime);
								setCurrentModel(useModel);
								addSystemMessage(kept ? `${message} Conversation kept.` : message);
							})
							.catch((e) =>
								addSystemMessage(`llama: ${e instanceof Error ? e.message : String(e)}`),
							);
					}
					// Handle /provider command
					else if (command === ("provider" as any)) {
						if (args.length > 0) {
							const newProvider = args[0].toLowerCase();
							const provider = availableProviders.find((p) => p.name === newProvider);
							if (provider) {
								userChoseRef.current = newProvider;
								setCurrentModel((m) => modelAfterProviderSwitch(currentProvider, newProvider, m));
								setCurrentProvider(newProvider);
								addSystemMessage(`Provider switched to: ${provider.displayName}`);
							} else {
								addSystemMessage(
									`Unknown provider: ${newProvider}\nUse /provider to see available options.`,
								);
							}
						} else {
							// With no model yet, the full guide goes into the chat on request
							// (it is no longer a standing card that crowds the conversation).
							const ready = readinessRef.current;
							const pinned =
								cliProviderRequestedRef.current !== undefined &&
								currentProvider === cliProviderRequestedRef.current;
							if (ready?.state === "none") {
								const guide = () =>
									addSystemMessage(guidanceText(undefined, ready.reason, inkStdout?.columns));
								if (pinned) guide();
								// Local provider down and one hosted key: switch, say so once, and
								// still show the list so the person can change it (#4720).
								else
									autoSwitchTarget(currentProvider)
										.then((target) => {
											if (!target) return guide();
											userChoseRef.current = target.provider;
											addSystemMessage(target.line);
											setCurrentProvider(target.provider);
											setCurrentModel(target.model);
										})
										.catch(guide);
							}
							// Show provider selector
							setViewMode("provider-select");
						}
					}
					// Handle /apikeys: masked (/keys is the hotkeys list) key entry screen. Arguments are ignored on purpose;
					// a key typed after the command would already be in the transcript.
					else if (command === ("apikeys" as any)) {
						if (args.length > 0) {
							addSystemMessage(
								"Do not type a key after /apikeys. Run /apikeys alone: the key is entered on its own masked screen.",
							);
						}
						setViewMode("keys");
					}
					// Handle /vision command
					else if (command === ("vision" as any)) {
						handleVisionCommand(args);
					}
					// Handle /me (#4708): list, add and forget facts in the owned profile folder.
					else if ((command as string) === "me") {
						import("../../../packages/memory/me.js")
							.then(({ meEnabled, meDir, loadMe, addFact, forgetFact }) => {
								if (!meEnabled()) {
									addSystemMessage(
										"/me is off. Start 8gent with EIGHT_ME=1 to use your profile folder.",
									);
									return;
								}
								const dir = meDir();
								const sub = args[0];
								if (sub === "add") {
									const text = args.slice(1).join(" ");
									if (!text.trim()) return addSystemMessage("Usage: /me add <text>");
									const f = addFact(dir, text);
									addSystemMessage(`Added ${f.name} to ${dir}`);
								} else if (sub === "forget") {
									const name = args[1];
									if (!name) return addSystemMessage("Usage: /me forget <name>");
									addSystemMessage(
										forgetFact(dir, name) ? `Forgot ${name}.` : `No fact named ${name} in ${dir}.`,
									);
								} else {
									const facts = loadMe(dir).facts;
									addSystemMessage(
										facts.length === 0
											? `Nothing in ${dir} yet. Try /me add <text>, or 8gent me import <dir>.`
											: `${facts.length} facts in ${dir}\n${facts
													.map((f) => `${f.name} (${f.type}): ${f.description}`)
													.join("\n")}`,
									);
								}
							})
							.catch((e) =>
								addSystemMessage(`/me failed: ${e instanceof Error ? e.message : String(e)}`),
							);
					}
					// Handle /toolshed command: skill registry list | search | stats
					else if ((command as string) === "toolshed") {
						const sub = args[0] || "stats";
						import("../../../packages/toolshed/skill-registry.js")
							.then(({ getSkillRegistry }) => {
								const registry = getSkillRegistry();
								if (sub === "stats") {
									const st = registry.getStats();
									addSystemMessage(
										`Toolshed: ${st.skillCount} skills, ${st.capabilities} capabilities, ~${st.totalTokens} tokens (avg ${st.avgTokensPerSkill}).`,
									);
								} else if (sub === "list" || sub === "search") {
									const pattern = sub === "search" ? args.slice(1).join(" ") : "";
									if (sub === "search" && !pattern) {
										addSystemMessage("Usage: /toolshed search <pattern>");
										return;
									}
									const found = registry.search(pattern || ".");
									addSystemMessage(
										found.length === 0
											? "Toolshed: no skills match."
											: `Toolshed: ${found.length} skills\n${found
													.slice(0, 40)
													.map((k) => `  ${k.name}  ${k.description}`)
													.join("\n")}`,
									);
								} else {
									addSystemMessage("Usage: /toolshed [list|search <pattern>|stats]");
								}
							})
							.catch((e) =>
								addSystemMessage(`Toolshed: ${e instanceof Error ? e.message : String(e)}`),
							);
					}
					// Handle /quarantine command: skill quarantine manager (no add from the TUI)
					else if ((command as string) === "quarantine") {
						Promise.all([
							import("../../../packages/quarantine/index.js"),
							import("./lib/quarantine-command.js"),
						])
							.then(([{ getQuarantineManager }, { runQuarantineCommand }]) =>
								runQuarantineCommand(getQuarantineManager() as never, args),
							)
							.then((msg) => addSystemMessage(msg))
							.catch((e) =>
								addSystemMessage(`Quarantine: ${e instanceof Error ? e.message : String(e)}`),
							);
					}
					// Workspace tab commands
					else if (command === ("notes" as any)) {
						workspaceTabs.addTab("notes");
					} else if (command === ("ideas" as any)) {
						workspaceTabs.addTab("ideas");
					} else if (command === ("btw" as any)) {
						workspaceTabs.addTab("btw");
					} else if (command === ("questions" as any)) {
						workspaceTabs.addTab("questions");
					} else if (command === ("projects" as any)) {
						workspaceTabs.addTab("projects");
					} else if (command === ("terminal" as any)) {
						workspaceTabs.addTab("terminal", (args as any[])?.[0] || "Terminal");
					} else if (command === ("term" as any)) {
						type PresetForResolver = {
							id: string;
							label: string;
							command: string;
							preferWindow?: boolean;
						};
						const presets: PresetForResolver[] = [];
						for (const id of listPresetIds()) {
							const p = getPreset(id);
							if (p) {
								presets.push({
									id: p.id,
									label: p.label,
									command: p.command,
									preferWindow: p.preferWindow,
								});
							}
						}
						const resolved = resolveTermCommand({
							args: (args as string[]) ?? [],
							presets,
						});
						// Spawn the preset by absolute path from outside the project, never
						// a binary the folder planted on a relative PATH entry (#4769).
						if (resolved.source === "preset") {
							const binary = resolvePresetBinary(resolved.command, projectCwd);
							if (!binary.ok && binary.reason === "inside") {
								addSystemMessage(binary.message);
								break;
							}
							if (binary.ok) resolved.command = binary.path;
						}

						if (resolved.mode === "window") {
							// A tmux session the model can read and type to (#180), shown in a
							// Terminal.app window. Without tmux: the plain window, which the model
							// cannot reach, and the line says so.
							const tab = (h: {
								sessionId: string;
								pid: number;
								command: string;
								args: string[];
								label: string;
								startedAt: string;
							}) =>
								workspaceTabs.addTab("terminal", resolved.label, {
									mode: "window",
									sessionId: h.sessionId,
									pid: h.pid,
									command: h.command,
									args: h.args,
									label: h.label,
									startedAt: h.startedAt,
									source: resolved.source,
								});
							const chatTab = activeTabIdRef.current;
							// The notice goes to this machine's model turn only: never to a shared-session
							// daemon or Telegram, never as the answer to a question the person is in. A
							// running turn gets it queued behind it, not steered.
							const tellModel = (text: string) => {
								const mayReach = noticeMayReach({
									telegram: telegramTab.owns(chatTab),
									daemonLinked: Boolean(daemonLinkRef.current?.client.sessionId),
									questionPending:
										Boolean(djInstallAnswerRef.current) || nameQuestionOpen || showOnboarding,
								});
								if (mayReach) void submitRef.current?.(text, chatTab, "followUp");
							};
							// The new tab takes the screen, so the line goes to the chat it came from.
							const say = (content: string) =>
								appendToTabLatest.current(chatTab, {
									id: messageId("system"),
									role: "system" as const,
									content,
									timestamp: new Date(),
								});
							if (isTmuxAvailable()) {
								void openAndAnnounce(
									() =>
										openOwnedSession({
											command: resolved.command,
											args: resolved.args,
											label: resolved.label,
											cwd: projectCwd,
										}),
									resolved.label,
									{
										addTab: (s) => tab({ ...s, sessionId: s.target, startedAt: s.createdAt }),
										say,
										tellModel,
									},
								);
							} else {
								spawnInWindow({
									command: resolved.command,
									args: resolved.args,
									label: resolved.label,
									cwd: projectCwd,
								})
									.then((handle) => {
										tab(handle);
										addSystemMessage(
											`Opened ${resolved.label} in a new Terminal.app window (session ${handle.sessionId}, pid ${handle.pid}). tmux was not found, so I cannot read it or type into it.`,
										);
									})
									.catch((err) => {
										addSystemMessage(
											`Failed to spawn ${resolved.label} in a window: ${
												err && err.message ? err.message : err
											}`,
										);
									});
							}
						} else if (!checkNodePty(projectCwd).ok) {
							// No node-pty (Termux installs skip it): a herdr pane needs none, so
							// open the preset or shell beside 8gent; anything else gets the fix.
							const fix = ptyFixLine();
							if (resolved.source === "raw") {
								addSystemMessage(`Cannot open a terminal tab here. ${fix}`);
							} else {
								openInHerdrPane(
									resolved.label,
									resolved.source === "preset" ? resolved.command : null,
									{ cwd: projectCwd },
								)
									.then((r) =>
										addSystemMessage(
											r.ok ? r.message : `Cannot open a terminal tab here (${r.reason}). ${fix}`,
										),
									)
									.catch(() => addSystemMessage(`Cannot open a terminal tab here. ${fix}`));
							}
						} else {
							workspaceTabs.addTab("terminal", resolved.label, {
								mode: "in-tab",
								command: resolved.command,
								args: resolved.args,
								label: resolved.label,
								source: resolved.source,
							});
						}
					}
					break;
			}
		},
		[
			addSystemMessage,
			kanbanBoard,
			startTime,
			totalTokens,
			recentCommands,
			currentBranch,
			showAnimations,
			soundEnabled,
			exit,
			availableModels,
			availableProviders,
			infiniteModeActive,
			onboardingManager,
			showOnboarding,
			currentModel,
			currentProvider,
			designAgent,
			adhdMode,
			agent,
			orchestration,
			workspaceTabs,
			toggleBodyPart,
			resolveSetupChecks,
			addSetupQuestion,
			saveSessionNow,
			activeSessionId,
			activeTabId,
			linkDaemonSession,
			unlinkDaemon,
			messages,
			inkStdout,
			thinkingLevel,
			showThinking,
			scopedModels,
			liveModels,
			liveScope,
			supportedThinking,
		],
	);

	// #133: count the silent seconds of a turn; any step or tool restarts the count.
	useEffect(() => {
		if (!isProcessing) return;
		const wait = startFirstOutputWait({
			model: currentModel,
			onLine: setWaitLine,
			probe:
				currentProvider === "ollama"
					? () => probeModelLoaded(ollamaBaseUrl(), currentModel)
					: undefined,
		});
		waitRef.current = wait;
		return () => {
			wait.stop();
			waitRef.current = null;
		};
	}, [isProcessing, currentModel, currentProvider]);
	useEffect(() => {
		// Counters reset to zero at turn start; that is not progress.
		if (stepCount > 0 || toolCount > 0 || activeTool) waitRef.current?.touch();
	}, [stepCount, toolCount, activeTool]);

	// Reset agent progress for a new request
	const resetAgentProgress = useCallback(() => {
		setActiveTool(null);
		setStepCount(0);
		setToolCount(0);
		setTotalTokens(0);
		setProcessingStage("planning");
		setStatus("thinking");
		setEvidenceSummary(null);
		// clearActivity() removed — keep completed tools in the process log as history
	}, []);

	// Handle command submission. Defaults to the active tab; pass `submitTabId`
	// explicitly to route a submission to a specific (potentially non-active)
	// tab. With per-tab agents, each tab id has its own queue + Agent + ESC
	// scope so concurrent submissions across Orchestrator / Engineer / QA do
	// not block one another.
	const [snapSeq, setSnapSeq] = useState(0);
	const handleSubmit = async (
		rawInput: string,
		submitTabId?: string,
		mode: "steer" | "followUp" = "steer",
	) => {
		const tabId = submitTabId ?? activeTabId;
		const tabTitle = workspaceTabs.tabs.find((t) => t.id === tabId)?.title || "Chat";
		const { text: afterPaths, image: pastedNow } = imageInput.processInput(rawInput);
		const attached = pastedNow ?? imageInput.getAttachedImage();
		const input = afterPaths.trim();

		// /dj is waiting on its one yes: only y installs; an empty Enter declines (#4810).
		if (djInstallAnswerRef.current) {
			const answer = djInstallAnswerRef.current;
			djInstallAnswerRef.current = null;
			// A question that defaults to No (the mic) treats an empty line as No.
			const bare = djInstallDefaultRef.current;
			djInstallDefaultRef.current = true;
			answer(answerFromLine(input, bare));
			return;
		}

		// During setup an empty Enter is an answer: it takes the default.
		if (!input && !attached && !showOnboarding) return;

		// Any submit, slash commands included, returns the chat to the live edge.
		// A slash command adds no user message, so the list cannot infer it.
		setSnapSeq((n) => n + 1);

		// (gh auth LLM intercept removed — now handled as a deterministic gate in the UI)

		if (showOnboarding && !input && attached) {
			addSystemMessage(
				"Answer onboarding in text first. Your image is still in the input bar if you need it after setup.",
			);
			return;
		}

		if (pastedNow) {
			addSystemMessage(
				`Image ready: ${pastedNow.filename} (${(pastedNow.size / 1024).toFixed(1)} KB)`,
			);
		}

		const bubbleContent = input || (attached ? `[Image: ${attached.filename}]` : "");

		// The chat asked for a name on launch (#3026). The first reply is the
		// answer if it reads as a name: it is stored and never sent to the
		// model. Anything else (a request typed instead) goes on as usual, and
		// the question closes either way.
		if (nameQuestionOpen && !showOnboarding) {
			setNameQuestionOpen(false);
			// A key typed as a name is neither saved nor sent to the model (#5098).
			if (looksLikeSecret(input)) {
				addSystemMessage(SECRET_NAME_REFUSAL);
				return;
			}
			const name = input && !attached ? onboardingManager.answerNameClarification(input) : null;
			if (name) {
				appendToTab(tabId, {
					id: `user-${Date.now()}`,
					role: "user" as const,
					content: bubbleContent,
					timestamp: new Date(),
				});
				addSystemMessage(`Thank you. I'll call you ${name}.`);
				return;
			}
		}

		// Handle onboarding answers first. At a secret step every line is the
		// answer, even one that begins with "/", so a key never reaches the chat.
		if (showOnboarding && isSetupAnswer(onboardingManager.getNextQuestion(), afterPaths)) {
			// The answer as the step reads it (a number picks a choice, an
			// empty Enter takes the default) and as the chat shows it.
			const currentQ = onboardingManager.getNextQuestion();
			const answer = currentQ ? answerFromInput(currentQ, input) : { value: input, echo: input };
			// A key typed where a name goes: not echoed, not saved, asked again (#5098).
			const secretNameRefusal = onboardingManager.refuseSecretName(answer.value);
			if (secretNameRefusal) {
				addSystemMessage(secretNameRefusal);
				return;
			}
			if (answer.echo) {
				appendToTab(tabId, {
					id: `user-onboard-${Date.now()}`,
					role: "user" as const,
					content: answer.echo,
					timestamp: new Date(),
				});
			}
			// Track the answer for display
			setOnboardingSteps((prev) => {
				const updated = [...prev];
				const activeIdx = updated.findIndex((s) => s.status === "active");
				if (activeIdx >= 0) {
					updated[activeIdx] = {
						...updated[activeIdx],
						answer: currentQ?.kind === "secret" ? undefined : input,
						status: "done" as const,
					};
				}
				return updated;
			});

			// Telegram token feedback
			if (currentQ?.kind !== "secret" && /^\d+:/.test(input.trim())) {
				addSystemMessage("Telegram token received. Your bot will activate on next launch.");
				// Speak confirmation (gated by voice.outputEnabled)
				speakOnboardingLine(
					"Telegram bot token saved. Brilliant.",
					onboardingManager.getUser()?.preferences?.voice,
				);
			}

			const result = onboardingManager.processAnswer(answer.value);
			const keyError = onboardingManager.takeKeyError();
			if (keyError) addSystemMessage(keyError);
			// A key was saved: carry on with that provider and its model in this
			// session, no restart (the key is already in this process's env).
			const picked = result.success ? await onboardingManager.pickModelAfterKey() : null;
			if (picked) {
				setCurrentProvider(picked.provider);
				if (picked.model) setCurrentModel(picked.model);
				addSystemMessage(
					picked.model
						? `Key saved. Using ${picked.provider}, model ${picked.model}.`
						: `Key saved, but ${picked.provider} listed no models. Pick one with /model.`,
				);
			}
			if (result.success) {
				// Steps the setup can check by itself (is Ollama running?) are
				// answered here, with one line each, instead of asked.
				const nextQ = result.nextQuestion ? await resolveSetupChecks(result.nextQuestion) : null;
				if (nextQ) {
					applyOnboardingQuestion(nextQ);
					addSetupQuestion(questionForChat(nextQ));
					setOnboardingStepIndex((prev) => prev + 1);
					setOnboardingSteps((prev) => [
						...prev,
						{
							question: nextQ.question,
							status: "active" as const,
						},
					]);
					// Speak each question aloud during onboarding (gated by voice.outputEnabled)
					{
						const voice = onboardingManager.getUser()?.preferences?.voice;
						speakOnboardingLine(nextQ.question, voice);
					}
				} else {
					// Onboarding complete
					setShowOnboarding(false);
					setOnboardingSelectChoices(null);
					setOnboardingProviderCheck(null);
					setOnboardingAgentDefault(null);
					setOnboardingSecret(false);
					setViewMode("chat");
					setMessages((prev) => settleSetupTranscript(prev));
					const user = onboardingManager.getUser();
					const name = user.identity.name || "friend";
					addSystemMessage(setupDoneLine(name));
					// Speak the welcome (gated by voice.outputEnabled)
					{
						const voice = user.preferences?.voice;
						speakOnboardingLine(`Welcome ${name}. Let's build something magnificent.`, voice);
					}

					// Apply user preferences to current session
					if (user.preferences.model.provider) {
						setCurrentProvider(user.preferences.model.provider);
					}
					if (user.preferences.model.default) {
						setCurrentModel(user.preferences.model.default);
					}
				}
			} else {
				addSystemMessage("I didn't quite catch that. Please try again.");
			}
			return;
		}

		// `!cmd` runs a shell command here; its output goes with the next
		// message. `!!cmd` runs it without sending (#3918 D5).
		const bang = attached ? null : parseBang(input);
		if (bang) {
			const bangLine = (content: string): Message => ({
				id: `${BANG_ID_PREFIX}${Date.now()}-${bangSeq.current++}`,
				role: "system" as const,
				content,
				timestamp: new Date(),
			});
			const refused = planModeRefusal(permView(permHolderFor(tabId)).mode);
			if (!bang.command || refused) {
				appendToTab(tabId, bangLine(refused ?? BANG_USAGE));
				return;
			}
			setRecentCommands((prev) => [input, ...prev].slice(0, 20));
			const running = bangLine(bangRunningLine(bang));
			appendToTab(tabId, running);
			const run = startBang(bang.command, projectCwd);
			const runs = bangRunsRef.current.get(tabId) ?? new Set();
			runs.add(run);
			bangRunsRef.current.set(tabId, runs);
			const result = await run.done;
			runs.delete(run);
			const withheld = bang.send ? sendRefusal(bang.command) : null;
			if (bang.send && !withheld && !result.cancelled) {
				const pending = shellContextRef.current.get(tabId) ?? [];
				pending.push(bangContextBlock(bang, result));
				shellContextRef.current.set(tabId, pending);
			}
			replaceInTab(tabId, running.id, bangChatLine(bang, result, withheld));
			return;
		}

		// The Telegram tab (#4834): what is typed here goes to the 8gent's Telegram
		// conversation, never to a local 8gent, and never to Telegram's chat.
		if (input && !attached && telegramTab.owns(tabId)) {
			appendToTab(tabId, {
				id: `user-${Date.now()}`,
				role: "user" as const,
				content: bubbleContent,
				timestamp: new Date(),
			});
			try {
				telegramTab.send(input);
			} catch (err) {
				addSystemMessage(`Not sent: ${err instanceof Error ? err.message : String(err)}`);
			}
			return;
		}

		// Linked to a shared session (#3929): the shared 8gent answers, and every
		// surface on the session sees the message.
		const daemonLink = daemonLinkRef.current;
		if (daemonLink?.client.sessionId && input && !attached) {
			appendToTab(tabId, {
				id: `user-${Date.now()}`,
				role: "user" as const,
				content: bubbleContent,
				timestamp: new Date(),
			});
			setRecentCommands((prev) => [bubbleContent, ...prev].slice(0, 20));
			try {
				// Output from `!cmd` goes in front here too, once (#3918 D5).
				const shellContext = shellContextRef.current.get(tabId);
				shellContextRef.current.delete(tabId);
				daemonLink.client.prompt(withShellContext(shellContext, input));
			} catch (err) {
				addSystemMessage(
					`Could not send to the shared session: ${err instanceof Error ? err.message : String(err)}`,
				);
			}
			return;
		}

		// "run pi" / "open hermes": open the preset through the exact /term
		// path, before the model, at zero tokens (#4764). Narrow by design;
		// anything with a task attached falls through to the model.
		if (input && !attached) {
			const termArgs = detectTermPresetIntent(input, listPresetIds());
			if (termArgs) {
				appendToTab(tabId, {
					id: `user-${Date.now()}`,
					role: "user" as const,
					content: bubbleContent,
					timestamp: new Date(),
				});
				setRecentCommands((prev) => [bubbleContent, ...prev].slice(0, 20));
				// Plan mode runs nothing: same gate as `!cmd`.
				const refused = planModeRefusal(permView(permHolderFor(tabId)).mode);
				if (refused) {
					addSystemMessage(refused);
					return;
				}
				addSystemMessage(`Opening ${termArgs[0]} (same as /term ${termArgs.join(" ")}).`);
				void handleSlashCommand("term" as SlashCommand, termArgs);
				return;
			}
		}

		// Build-intent auto-route: an imperative "build / create / scaffold ..."
		// message runs the adaptive pipeline without the user typing /build.
		// Detection is conservative (see build-intent.ts) - informational
		// questions and terse remarks fall through to the normal agent.
		if (input && !attached) {
			const buildTask = detectBuildIntent(input);
			if (buildTask) {
				appendToTab(tabId, {
					id: `user-${Date.now()}`,
					role: "user" as const,
					content: bubbleContent,
					timestamp: new Date(),
				});
				addSystemMessage(
					"Detected a build task - routing to the adaptive pipeline. " +
						"Phrase it as a question to just chat instead.",
				);
				void handleSlashCommand("build", buildTask.split(/\s+/));
				return;
			}
		}

		// Track command history
		setRecentCommands((prev) => [bubbleContent, ...prev].slice(0, 20));

		// Add user message to the target tab's history. If submitting on a
		// non-active tab (future feature), this still streams correctly.
		const userMsgId = `user-${Date.now()}`;
		appendToTab(tabId, {
			id: userMsgId,
			role: "user" as const,
			content: bubbleContent,
			timestamp: new Date(),
		});
		// Session logger: user message
		logMessage(tabId, tabTitle, "user", bubbleContent);

		// Auto-kanban: create a card for this user message
		autoKanban.onUserMessage(tabId, tabTitle, bubbleContent);

		// If THIS tab's agent is already running, queue this message on that
		// tab's queue. Other tabs are unaffected.
		if (isAgentRunningOnTab(tabId)) {
			// Enter steers the running turn: the text reaches the model after
			// the tool calls running now, before its next call (#3918 D1).
			// Alt+Enter or Ctrl+Q queues it for after the task instead. A steer
			// the engine refuses (queue full, text too long) is queued too.
			const running = (tabId === activeTabId ? agent : null) ?? perTabAgents.getAgent(tabId);
			if (mode === "steer" && running) {
				const started = chatStartedTabsRef.current.has(tabId);
				const accepted = started ? running.steer(bubbleContent) : true;
				if (accepted) {
					if (!started) {
						const pending = pendingSteersRef.current.get(tabId) ?? [];
						pending.push(bubbleContent);
						pendingSteersRef.current.set(tabId, pending);
					}
					addSystemMessage(STEERING_LINE);
					return;
				}
			}
			const q = messageQueuesRef.current.get(tabId) ?? [];
			q.push(bubbleContent);
			messageQueuesRef.current.set(tabId, q);
			addSystemMessage("Queued. It sends when the current task finishes.");
			return;
		}

		// Run the agent for the captured tab id. All state updates, agent
		// lookups, and event side-effects scope to `tabId` so concurrent
		// submissions across tabs don't clobber each other.
		const runAgent = async (message: string) => {
			retriesByTabRef.current.set(tabId, 0);
			setAgentRunningOnTab(tabId, true);
			perTabAgents.setTabProcessing(tabId, true);
			// Foreground-only resets - if the user submitted on the active tab,
			// reset the per-tab progress meters. If they submitted on a
			// background tab (future), leave the foreground UI alone.
			if (tabId === activeTabId) {
				resetAgentProgress();
				setTvTasks([]);
				setNarratorText("Thinking...");
			}

			const cmdStartTime = Date.now();
			// A skill first, then a prompt template (#3918 G4); a line neither
			// knows passes through unchanged.
			const expanded = expandPromptSlashCommand(await expandSkillSlashCommand(message));
			// Shell output from `!cmd` lines goes in front, once (#3918 D5).
			const shellContext = shellContextRef.current.get(tabId);
			shellContextRef.current.delete(tabId);
			const messageForAgent = withShellContext(shellContext, expanded);
			const routeHint = expanded.trim() || "User attached an image.";

			// External-agent divert: if the target tab was spawned via /spawn,
			// hand the prompt to the nested CLI (claude / codex / hermes / etc.)
			// instead of our own agent loop. Conversation history is replayed
			// each turn since v1 is one-shot.
			const targetTab = workspaceTabs.tabs.find((t) => t.id === tabId);
			const targetTabData = targetTab?.data as { externalAgent?: { presetId: string } } | undefined;
			if (targetTabData?.externalAgent) {
				const preset = getPreset(targetTabData.externalAgent.presetId);
				if (!preset) {
					addSystemMessage(
						`[external 8gent] Unknown preset "${targetTabData.externalAgent.presetId}". Run /spawn with one of: ${listPresetIds().join(", ")}`,
					);
					setAgentRunningOnTab(tabId, false);
					perTabAgents.setTabProcessing(tabId, false);
					return;
				}
				if (tabId === activeTabId) setNarratorText(`Spawning ${preset.label}...`);
				// Pull this tab's messages from the per-tab buffer (or the
				// foreground state if it's the active tab).
				const tabMessages =
					tabId === activeTabId ? messages : (tabMessagesRef.current.get(tabId) ?? []);
				const history = tabMessages.flatMap((m) =>
					m.role === "user" || m.role === "assistant" ? [{ role: m.role, content: m.content }] : [],
				);
				const composed = composePrompt(history, messageForAgent);
				const result = await runExternalAgent(preset, composed);

				if (result.ok && result.text) {
					appendToTab(tabId, {
						id: `assistant-${Date.now()}`,
						role: "assistant" as const,
						content: result.text,
						timestamp: new Date(),
					});
					{
						const targetTabRole = (
							workspaceTabs.tabs.find((t) => t.id === tabId)?.data as { role?: string } | undefined
						)?.role;
						speakAgentReply(targetTabRole, result.text);
					}
				} else {
					appendToTab(tabId, {
						id: messageId("system-ext"),
						role: "system" as const,
						content: `[${preset.label}] ${result.error || "no output"}\n\nCommand: ${result.command}\nDuration: ${result.durationMs}ms${
							result.exitCode !== null && result.exitCode !== undefined
								? ` (exit ${result.exitCode})`
								: ""
						}`,
						timestamp: new Date(),
					});
				}

				setAgentRunningOnTab(tabId, false);
				perTabAgents.setTabProcessing(tabId, false);
				if (tabId === activeTabId) setNarratorText("");
				return;
			}

			// Foreground-only: the plan board resets on the active tab so a new
			// request never inherits the previous run's steps. Nothing is seeded
			// here: the board fills only from the plan the agent writes during
			// this run (PLAN: text), a live tool call, or a step the user accepts.
			if (tabId === activeTabId) {
				setPredictedSteps([]);
				setPlanNextStep(null);
				setKanbanBoard({ backlog: [], ready: [], inProgress: [], done: [] });
				setPlanSteps([]);
				setPlanFile(
					planFileTally(
						findPlanFile(
							perTabAgents.getAgent(tabId)?.getWorkingDirectory() ?? process.cwd(),
							message,
						),
					),
				);
				setPlanElapsedMs(null);
				planStartedAtRef.current = Date.now();
			}

			if (!currentModel) {
				appendToTab(tabId, {
					id: messageId("system-no-model"),
					role: "system" as const,
					content:
						"[No model available] No Ollama models detected.\n" +
						// local-first-gate: fallback a notice telling the person what to run; nothing is installed by it
						"Pull a model first: ollama pull qwen3:14b\n" +
						"Or switch provider with /provider",
					timestamp: new Date(),
				});
				setAgentRunningOnTab(tabId, false);
				perTabAgents.setTabProcessing(tabId, false);
				return;
			}

			// Look up this tab's Agent. For the active tab the cached `agent`
			// state already mirrors it; for any other tab, fetch from the
			// per-tab map.
			let targetAgent = tabId === activeTabId ? agent : perTabAgents.getAgent(tabId);
			let targetReady = tabId === activeTabId ? agentReady : Boolean(targetAgent);
			// A hosted provider can be slow to answer its first probe on a phone
			// over mobile data. The typed line is never refused for that: say we
			// are waiting, then send it once the tab's 8gent is built.
			if (
				!(targetAgent && targetReady) &&
				!isLocalProvider(currentProvider) &&
				!notReadyReasonRef.current
			) {
				const _name =
					getProviderManager().getProvider(currentProvider)?.displayName || currentProvider;
				addSystemMessage(`Waiting for ${_name} to answer, then sending your message...`);
				targetAgent = (await waitForTabAgent(() => perTabAgents.getAgent(tabId))) ?? null;
				targetReady = Boolean(targetAgent);
			}

			if (targetAgent && targetReady) {
				try {
					// Task Router: classify and potentially switch model. Only
					// applies to active tab to avoid surprising background tabs.
					if (tabId === activeTabId) {
						const router = getTaskRouter();
						const routerConfig = router.getConfig();
						if (routerConfig.enabled) {
							try {
								const decision = await router.route(routeHint);
								if (
									decision.model !== currentModel &&
									decision.confidence >= routerConfig.confidenceThreshold
								) {
									setCurrentModel(decision.model);
									addSystemMessage(
										`Routed to ${decision.model} (${decision.category}, ${(decision.confidence * 100).toFixed(0)}%)`,
									);
								}
							} catch {
								// Router failed silently
							}
						}
					}

					// Inject agent mode context into the message
					const modePrefix = agentMode !== "Planning" ? `[Mode: ${agentMode}] ` : "";
					const img = imageInput.getAttachedImage();
					setVerificationByTab((v) => ({ ...v, [tabId]: undefined }));
					// The person's own typed line only (not a skill or shell expansion): its paths are readable this turn (#4715).
					targetAgent?.allowReadsFromPerson(message);
					// The level asked for in /thinking reaches this turn; auto is the decider (#5040).
					targetAgent?.setThinkingLevel(sessionThinkingLevel(thinkingKeyRef.current.level));
					const chatPromise = targetAgent.chat(
						modePrefix + messageForAgent.trim(),
						img?.base64,
						img?.mimeType,
					);
					// The turn is open now: steers typed before this point join it (D1).
					chatStartedTabsRef.current.add(tabId);
					for (const text of pendingSteersRef.current.get(tabId) ?? []) targetAgent.steer(text);
					pendingSteersRef.current.delete(tabId);
					// Track for Ctrl+G background-divert (per tab).
					perTabAgents.trackPromise(tabId, chatPromise, messageForAgent.trim());
					let reply: string;
					try {
						reply = await chatPromise;
					} catch (err) {
						// If backgrounded mid-flight, swallow: the pool surfaces errors.
						if (perTabAgents.getPromise(tabId) !== chatPromise) return;
						throw err;
					}
					// If the user pressed Ctrl+G while this was in flight, the
					// background pool has taken ownership. Don't also stamp the
					// result onto the (now-stale) foreground tab.
					if (perTabAgents.getPromise(tabId) !== chatPromise) {
						return;
					}
					perTabAgents.clearPromise(tabId);
					noteTurnEnd(); // durable turns: the turn finished, nothing to continue
					setVerificationByTab((v) => ({
						...v,
						[tabId]: targetAgent.getVerification() ?? undefined,
					}));
					const trimmed = (reply ?? "").trim();
					if (trimmed) {
						// The plan column is the active tab's; a background turn has none.
						// A plan written in the reply joins the column and the stamp alike
						// (#3096): the text-tool path reports steps with no text, so a
						// turn that only wrote a plan never reached the column before,
						// and the column can be a render behind the reply in any case.
						const replyPlanLines = tabId === activeTabId ? planStepsFromText(trimmed) : [];
						if (replyPlanLines.length > 0)
							setPlanSteps((prev) => mergePlanText(prev, replyPlanLines));
						const turnPlanSteps =
							tabId === activeTabId ? replyPlan(planStepsRef.current, replyPlanLines) : [];
						appendToTab(tabId, {
							id: `assistant-${Date.now()}`,
							role: "assistant" as const,
							content: trimmed,
							timestamp: new Date(),
							...(turnPlanSteps.length > 0 ? { plan: turnPlanSteps } : {}),
						});
						{
							const targetTabRole = (
								workspaceTabs.tabs.find((t) => t.id === tabId)?.data as
									| { role?: string }
									| undefined
							)?.role;
							speakAgentReply(targetTabRole, trimmed);
						}
					}
					// Clear image after sending
					if (img) imageInput.removeImage();
					if (tabId === activeTabId) {
						setLastResponseTime(Date.now() - cmdStartTime);
						setStatus("success");
						if (soundEnabled) playSound("success");
					}
				} catch (err) {
					const errorMsg = err instanceof Error ? err.message : String(err);
					logError(tabId, tabTitle, errorMsg);
					// Durable turns slice 2: a dropped connection leaves the turn open and
					// offers to continue it; any other error ends it.
					const cutOff = isDurableEnabled() && isCutOffError(err);
					if (cutOff) flushText();
					else noteTurnEnd();
					const failedNotice = errorNotice(errorMsg, retriesByTabRef.current.get(tabId) ?? 0);
					appendToTab(tabId, {
						id: `assistant-error-${Date.now()}`,
						role: "assistant" as const,
						content: `[Error] ${errorMsg}`,
						timestamp: new Date(),
						notice: failedNotice,
					});
					const cut = cutOff && activeSessionId ? cutOffNotice(lastTurn(activeSessionId)) : null;
					if (cut) addSystemMessage(`Connection dropped.\n${cut}`);
					if (tabId === activeTabId) {
						setStatus("error");
						setTimeout(() => setStatus("idle"), 3000);
					}
				}
			} else if (isDayQuestion(expanded)) {
				// With no model ready, a day question is still answered: from the connected
				// calendar and local tasks, on this device (#48).
				const day = await dayBrief();
				appendToTab(tabId, {
					id: messageId("assistant-day"),
					role: "assistant" as const,
					content: day,
					timestamp: new Date(),
				});
			} else {
				// No agent is ready for this tab. Say so plainly: nothing ran. This
				// branch used to print a random canned "Task complete" with invented
				// numbers (files analyzed, tokens saved), which reads as real work.
				appendToTab(tabId, {
					id: messageId("system-agent-not-ready"),
					role: "system" as const,
					content: notReadyReasonRef.current
						? `[8gent not ready] Nothing was run.\n${notReadyReasonRef.current}`
						: `[8gent not ready] Nothing was run. The 8gent for this tab has not finished starting (model: ${currentModel}).\n` +
							"Wait a moment and send again, or check the provider with /provider.",
					timestamp: new Date(),
				});
				if (tabId === activeTabId) {
					setStatus("error");
					setTimeout(() => setStatus("idle"), 3000);
				}
			}

			perTabAgents.setTabProcessing(tabId, false);
			if (tabId === activeTabId) {
				setActiveTool(null);
			}
			setAgentRunningOnTab(tabId, false);

			// Steers the turn could not take (it was already answering, with no
			// model call left) go now, as the next turn. Their bubbles are on
			// screen already (#3918 D1).
			chatStartedTabsRef.current.delete(tabId);
			const leftover = [
				...(pendingSteersRef.current.get(tabId) ?? []),
				...(targetAgent?.takeQueuedSteers() ?? []),
			];
			pendingSteersRef.current.delete(tabId);
			// Process queued messages for THIS tab only.
			const q = messageQueuesRef.current.get(tabId) ?? [];
			if (leftover.length > 0) {
				setTimeout(() => runAgent(leftover.join("\n\n")), 100);
			} else if (q.length > 0) {
				const next = q.shift()!;
				messageQueuesRef.current.set(tabId, q);
				appendToTab(tabId, {
					id: `user-queued-${Date.now()}`,
					role: "user" as const,
					content: next,
					timestamp: new Date(),
				});
				setTimeout(() => runAgent(next), 100);
			} else if (tabId === activeTabId) {
				setTimeout(() => setStatus("idle"), 1500);
			}
		};

		runAgent(input);
	};
	submitRef.current = handleSubmit;

	// Helper to close tab-based views (switch back to first chat tab)
	const closeTabView = () => {
		const chatTab = workspaceTabs.tabs.find((t) => t.type === "chat");
		if (chatTab) workspaceTabs.switchTab(chatTab.id);
	};

	// Render main content based on view mode + active tab type
	const renderMainContent = () => {
		// Utility tabs (settings, notes, music, kanban, terminal, etc.) render
		// their dedicated view regardless of viewMode. They are workspace-scoped,
		// not mode-scoped: a Settings tab should show settings whether the agent
		// is in PLANNING, RESEARCHING, IMPLEMENTING, TESTING, or DEBUGGING.
		// (Reported by James 2026-05-10: opening /settings while viewMode was
		// "planning" rendered the chat shell instead of SettingsView.)
		if (activeTabType !== "chat") {
			switch (activeTabType) {
				case "notes":
					return (
						<NotesView
							visible={true}
							data={workspaceTabs.activeTab?.data || {}}
							onUpdateData={(d) => workspaceTabs.updateTabData(workspaceTabs.activeTab.id, d)}
							onClose={closeTabView}
							chatTabNames={workspaceTabs.getTabsByType("chat").map((t) => t.title)}
							onSendToChat={(content) => {
								// Switch to first chat tab and add as user message
								const chatTabs = workspaceTabs.getTabsByType("chat");
								if (chatTabs.length > 0) {
									workspaceTabs.switchTab(chatTabs[0].id);
									addSystemMessage(
										`[From Notes] ${content.slice(0, 200)}${content.length > 200 ? "..." : ""}`,
									);
								}
							}}
						/>
					);
				case "ideas":
					return (
						<IdeasView
							visible={true}
							data={workspaceTabs.activeTab?.data || {}}
							onUpdateData={(d) => workspaceTabs.updateTabData(workspaceTabs.activeTab.id, d)}
							onClose={closeTabView}
						/>
					);
				case "btw":
					return (
						<BTWView
							visible={true}
							data={workspaceTabs.activeTab?.data || {}}
							onUpdateData={(d) => workspaceTabs.updateTabData(workspaceTabs.activeTab.id, d)}
							onClose={closeTabView}
						/>
					);
				case "questions":
					return (
						<QuestionsView
							visible={true}
							data={workspaceTabs.activeTab?.data || {}}
							onUpdateData={(d) => workspaceTabs.updateTabData(workspaceTabs.activeTab.id, d)}
							onClose={closeTabView}
						/>
					);
				case "projects":
					return (
						<ProjectsView
							visible={true}
							onClose={closeTabView}
							currentPath={projectCwd}
							onSwitchProject={(path) => {
								try {
									process.chdir(path);
									setProjectCwd(path);
									closeTabView();
									addSystemMessage(`Working directory: ${path}`);
								} catch (e) {
									addSystemMessage(
										`Could not switch project: ${e instanceof Error ? e.message : String(e)}`,
									);
								}
							}}
						/>
					);
				case "kanban":
					return autoKanban.stats.total > 0 ? (
						<AutoPlanKanban
							columns={autoKanban.columns}
							stats={autoKanban.stats}
							visible={true}
							onClose={closeTabView}
							compact={false}
						/>
					) : (
						<PlanKanban
							board={kanbanBoard as any}
							visible={true}
							onClose={closeTabView}
							compact={false}
						/>
					);
				case "music":
					return (
						<MusicPlayerView
							visible={true}
							isPlaying={getADHDAudio().isPlaying}
							currentTrack={getADHDAudio().current}
							duration={getADHDAudio().config.duration}
							onPlay={(soundscape) => {
								const audio = getADHDAudio();
								audio.onProgress = (msg) => addSystemMessage(msg);
								audio.play(soundscape as any).then((r) => {
									addSystemMessage(r.message);
									audio.onProgress = null;
								});
							}}
							onPlayFile={(filePath) => {
								const audio = getADHDAudio();
								const result = audio.playFile(filePath);
								addSystemMessage(result.message);
							}}
							onStop={() => {
								getADHDAudio().stop();
								addSystemMessage("Music stopped.");
							}}
							onClose={closeTabView}
							onGenerate={(prompt) => {
								addSystemMessage(`Custom gen: "${prompt}". Use /music gen ${prompt}`);
								closeTabView();
							}}
						/>
					);
				case "terminal": {
					const tabData = (workspaceTabs.activeTab?.data ?? {}) as {
						mode?: "in-tab" | "window";
						command?: string;
						args?: string[];
						label?: string;
						sessionId?: string;
						pid?: number;
						startedAt?: string;
					};
					if (tabData.mode === "window" && tabData.sessionId && tabData.pid) {
						return (
							<WindowTerminalView
								sessionId={tabData.sessionId}
								pid={tabData.pid}
								command={tabData.command ?? ""}
								args={tabData.args ?? []}
								label={tabData.label ?? workspaceTabs.activeTab?.title ?? "Terminal"}
								startedAt={tabData.startedAt ?? new Date().toISOString()}
								visible={true}
								onClose={closeTabView}
								onKill={() => {
									if (workspaceTabs.activeTab) {
										workspaceTabs.removeTab(workspaceTabs.activeTab.id);
									}
								}}
							/>
						);
					}
					return (
						<TerminalView
							tabId={workspaceTabs.activeTab?.id || "terminal-default"}
							cwd={projectCwd}
							command={tabData.command}
							args={tabData.args}
							label={tabData.label ?? workspaceTabs.activeTab?.title}
							visible={true}
							onClose={closeTabView}
						/>
					);
				}
				case "control":
					return <ControlView visible={true} onClose={closeTabView} />;
				case "settings":
					return (
						<SettingsView
							visible={true}
							onClose={closeTabView}
							contextRows={workspaceTabs.tabs
								.filter((t) => t.type === "chat")
								.map((t) => ({
									tabId: t.id,
									title: t.title,
									model: tabDetected[t.id]?.model ?? null,
									detected: tabDetected[t.id]?.window.window ?? null,
									override: tabOverrides[t.id] ?? null,
									active: t.id === activeTabId,
								}))}
							onContextOverride={(tabId, tokens) => {
								setTabOverrides(saveOverride(tabId, tokens));
								perTabAgents.getAgent(tabId)?.setContextWindow({ override: tokens });
							}}
						/>
					);
			}
		}

		switch (viewMode) {
			case "kanban":
				return autoKanban.stats.total > 0 ? (
					<AutoPlanKanban
						columns={autoKanban.columns}
						stats={autoKanban.stats}
						visible={true}
						onClose={() => setViewMode("chat")}
						compact={false}
					/>
				) : (
					<PlanKanban
						board={kanbanBoard as any}
						visible={true}
						onClose={() => setViewMode("chat")}
						compact={false}
					/>
				);

			case "avenues":
				return (
					<AvenueDisplay
						avenues={avenues as any}
						visible={true}
						onAvenueSelect={() => setViewMode("chat")}
					/>
				);

			case "predict":
				return (
					<PredictedSteps
						steps={predictedSteps as any}
						visible={true}
						onStepAccept={(id) => {
							// Move step to in progress
							setKanbanBoard((prev) => {
								const step =
									prev.ready.find((s) => s.id === id) || prev.backlog.find((s) => s.id === id);
								if (!step) return prev;
								return {
									...prev,
									ready: prev.ready.filter((s) => s.id !== id),
									backlog: prev.backlog.filter((s) => s.id !== id),
									inProgress: [...prev.inProgress, step],
								};
							});
						}}
					/>
				);

			case "model-select":
				return modelsLoading ? (
					<Box flexDirection="column" padding={1}>
						<AppText bold>Fetching models from {currentProvider}...</AppText>
					</Box>
				) : (
					<ModelSelector
						models={availableModels}
						currentModel={currentModel}
						onSelect={(model) => {
							userChoseRef.current = currentProvider;
							setCurrentModel(model);
							addSystemMessage(`Model switched to: ${model}`);
							setViewMode("chat");
						}}
						onCancel={() => setViewMode("chat")}
						provider={currentProvider}
					/>
				);

			case "session-picker":
				return (
					<SessionPicker
						isOpen
						sessions={pickerSessions}
						cwd={process.cwd()}
						onOpen={(id) => {
							setViewMode("chat");
							openStoredSession(id);
						}}
						onRename={(id, name) => {
							sessionMgr.rename(id, name);
							setPickerSessions(listSessions());
						}}
						onDelete={(id) => {
							if (trashSession(id)) {
								try {
									forgetTrashedSession(id);
								} catch {
									// the next /history search prunes it from the index anyway
								}
								if (id === activeSessionId) setActiveSessionId(null);
								addSystemMessage(`Session ${id} moved to the sessions trash folder.`);
							}
							setPickerSessions(listSessions());
						}}
						onClose={() => setViewMode("chat")}
					/>
				);

			case "session-tree":
				return (
					<SessionTree
						isOpen
						tree={treeView?.tree ?? []}
						leafId={treeView?.leafId ?? null}
						onSelect={(entryId) => {
							setViewMode("chat");
							const store = activeSessionId ? sessionMgr.store(activeSessionId) : null;
							if (!store) return;
							try {
								store.branch(entryId);
								const onPath = store.messages(entryId);
								setMessages(storedToBubbles(onPath, store.messageTimes()));
								seedAgentHistory(activeTabIdRef.current, onPath);
								lastSaveCount.current = onPath.length;
								addSystemMessage(
									`Continuing from entry ${entryId} (${onPath.length} messages on this path).`,
								);
							} catch (e) {
								addSystemMessage(
									`Could not continue from ${entryId}: ${e instanceof Error ? e.message : String(e)}`,
								);
							}
						}}
						onClose={() => setViewMode("chat")}
					/>
				);

			case "theme-select": {
				const current = themeStatus().designSystem ?? "default";
				return (
					<SelectInput
						title={`Theme (${themeRows.length - 1} themes)`}
						options={themeRows.map((r) => ({
							label: r.label,
							value: r.value,
							description: r.description,
							swatches: r.swatches,
						}))}
						initialIndex={Math.max(
							0,
							themeRows.findIndex((r) => r.value === current),
						)}
						maxVisible={10}
						onSelect={(value) => {
							const id = value === "default" ? null : value;
							try {
								saveThemeChoice(id);
								applyDesignSystem(id);
								addSystemMessage(
									`Theme set to ${themeRows.find((r) => r.value === value)?.label ?? value}.`,
								);
							} catch (err) {
								addSystemMessage(`Could not save the theme: ${(err as Error).message}`);
							}
							setViewMode("chat");
						}}
						onCancel={() => setViewMode("chat")}
					/>
				);
			}

			case "keys":
				return <KeyVaultScreen onClose={() => setViewMode("chat")} />;

			case "provider-select":
				return (
					<ProviderSelector
						providers={orderProviders(availableProviders, providerHealth.engines)}
						currentProvider={currentProvider}
						onSelect={(provider) => {
							userChoseRef.current = provider;
							const nextModel = modelAfterProviderSwitch(currentProvider, provider, currentModel);
							setCurrentModel(nextModel);
							setCurrentProvider(provider);
							const p = availableProviders.find((pr) => pr.name === provider);
							addSystemMessage(`Provider switched to: ${p?.displayName || provider}`);
							// The picker closes. With no model pinned for the new provider, the
							// model list opens once (it highlights the default its live list picked).
							setViewMode(nextModel.trim() ? "chat" : "model-select");
						}}
						onCancel={() => setViewMode("chat")}
					/>
				);

			case "onboarding":
				return (
					<OnboardingScreen
						steps={onboardingSteps}
						currentQuestion={currentOnboardingQuestion || ""}
						stepIndex={onboardingStepIndex}
						// totalSteps reads from the manager so the indicator stays accurate
						// when questions are added/removed without code churn.
						totalSteps={
							onboardingTotalSteps > 0 ? onboardingTotalSteps : onboardingManager.getTotalSteps()
						}
						userName={onboardingManager.getUser()?.identity?.name || undefined}
						agentName={
							(onboardingManager.getUser()?.preferences?.voice as any)?.agentName || undefined
						}
						selectChoices={onboardingSelectChoices ?? undefined}
						onSelect={onboardingSelectChoices ? (value: string) => handleSubmit(value) : undefined}
						providerCheck={onboardingProviderCheck ?? undefined}
						onProviderResolve={
							onboardingProviderCheck
								? (result: "live" | "skip") => handleSubmit(result)
								: undefined
						}
						agentNameDefault={onboardingAgentDefault ?? undefined}
					/>
				);

			case "message-viewer":
				return (
					<MessageViewer
						messages={messages}
						initialIndex={messageViewerIndex}
						onClose={() => setViewMode("chat")}
						contentWidth={chatContentWidth}
						height={Math.max(10, viewport.height - 10)}
					/>
				);

			case "history":
				return (
					<HistoryScreen
						conversations={historyConversations}
						onSelect={(conv) => {
							if (historyPickDaemonRef.current) {
								historyPickDaemonRef.current = false;
								setViewMode("chat");
								void linkDaemonSession(conv.sessionId);
								return;
							}
							const resumed = sessionMgr.resume(conv.sessionId);
							if (resumed) {
								setActiveSessionId(resumed.id);
								if (resumed.messages.length > 0) {
									const restoredHistory = resumed.messages.map((m, i) => ({
										id: `restored-${i}`,
										role: m.role as "user" | "assistant" | "system",
										content: m.content,
										timestamp: new Date(),
									}));
									setMessages(restoredHistory as Message[]);
								}
								addSystemMessage(
									`Resumed: "${conv.title}"\n  ${conv.messageCount} messages - ${conv.model}\n  Last active: ${new Date(conv.lastActiveAt).toLocaleString()}`,
								);
							} else {
								addSystemMessage(`Session "${conv.title}" could not be loaded.`);
							}
							setViewMode("chat");
						}}
						onBack={() => setViewMode("chat")}
					/>
				);

			case "animations":
				// Animation showcase/gallery
				return (
					<AnimationShowcase animation={currentAnimation} onClose={() => setViewMode("chat")} />
				);

			case "design":
				// Design system selector
				return (
					<DesignSuggestionPanel
						intro={designIntro}
						suggestions={designSuggestions.map((s) => ({
							id: s.id,
							name: s.name,
							description: s.description,
							reasoning: s.reasoning,
							score: s.score,
							stack: s.stack,
							preview: s.preview,
						}))}
						followUp="Which direction speaks to you? (1, 2, or 3)"
						onSelect={(option) => {
							designAgent.selectDesign(option.id).then((result) => {
								if (result.success && result.selectedDesign) {
									setSelectedDesign(result.selectedDesign);
									addSystemMessage(
										`\u2713 Design selected: **${result.selectedDesign.name}**\n\nStack: ${result.selectedDesign.stack.join(", ")}\n\n${
											result.commands.length > 0
												? `Setup commands:\n${result.commands.map((c) => `  $ ${c}`).join("\n")}\n\n`
												: ""
										}I'll use this design system for the implementation.`,
									);
								}
								setViewMode("chat");
							});
						}}
						onSkip={() => {
							addSystemMessage("Skipping design selection. I'll pick something sensible.");
							setViewMode("chat");
						}}
						visible={true}
					/>
				);

			case "music":
				return (
					<MusicPlayerView
						visible={true}
						isPlaying={getADHDAudio().isPlaying}
						currentTrack={getADHDAudio().current}
						duration={getADHDAudio().config.duration}
						onPlay={(soundscape) => {
							const audio = getADHDAudio();
							audio.onProgress = (msg) => addSystemMessage(msg);
							audio.play(soundscape as any).then((r) => {
								addSystemMessage(r.message);
								audio.onProgress = null;
							});
						}}
						onPlayFile={(filePath) => {
							const audio = getADHDAudio();
							const result = audio.playFile(filePath);
							addSystemMessage(result.message);
						}}
						onStop={() => {
							getADHDAudio().stop();
							addSystemMessage("Music stopped.");
						}}
						onClose={() => setViewMode("chat")}
						onGenerate={(prompt) => {
							addSystemMessage(`Custom gen: "${prompt}". Use /music gen ${prompt}`);
							setViewMode("chat");
						}}
					/>
				);
			default:
				// Voice chat mode: minimal render to avoid Ink repaint collisions
				// (audio level + timer + message updates all fire simultaneously → ghost text)
				if (voiceChat.isActive) {
					const voiceMessages = messages
						.filter((m) => m.role === "user" || m.role === "assistant")
						.slice(-8);
					return (
						<Stack minHeight={0} flexGrow={1}>
							<Box paddingX={1} paddingY={1} flexDirection="column" gap={1}>
								<AppText color="cyan" bold>
									🎙 Voice Chat:{" "}
									{voiceChat.state === "listening"
										? "Listening..."
										: voiceChat.state === "transcribing"
											? "Transcribing..."
											: voiceChat.state === "speaking"
												? "Speaking..."
												: voiceChat.state === "thinking"
													? "Thinking..."
													: "Ready"}
								</AppText>
								{voiceChat.error ? <AppText color="red">{voiceChat.error}</AppText> : null}
								{voiceMessages.map((m) => (
									<Box key={m.id} flexDirection="column">
										<MutedText>{m.role === "user" ? "You:" : "8gent:"}</MutedText>
										<AppText wrap="wrap">{(m.content || "").slice(0, 400)}</AppText>
									</Box>
								))}
							</Box>
						</Stack>
					);
				}

				// TV Mode: show task cards when agent is using tools
				// Fall back to message list for text-only conversation
				if (tvTasks.length > 0) {
					return (
						<NarratorView
							tasks={tvTasks}
							narratorText={narratorText}
							maxHeight={Math.max(viewport.height - 12, 10)}
						/>
					);
				}
				return (
					<Box flexDirection="column" flexGrow={1} minHeight={0} overflow="hidden">
						{/* Bubble strip — compact one-line-per-message view */}
						<MessageBubbleStrip
							messages={messages}
							isFocused={isBubbleNavMode}
							selectedIndex={selectedBubbleIndex}
							contentWidth={chatContentWidth}
							maxVisible={Math.max(5, viewport.height - (isProcessing ? 18 : 10))}
						/>
						{voice.state === "recording" && (
							<Box flexShrink={0}>
								<VoiceIndicator
									state={voice.state}
									audioLevel={voice.audioLevel}
									durationMs={voice.recordingDurationMs}
									micName={micName}
									micChecking={micChecking}
									backendLabel={voiceBackendLabel}
								/>
							</Box>
						)}
						{/* Thinking zone — strict 4-row compact box, full content width */}
						{isProcessing && (
							<Box flexShrink={0}>
								<ActivityMonitor
									activeTool={activeTool}
									waitLine={waitLine}
									stepCount={stepCount}
									toolCount={toolCount}
									processingStage={processingStage}
									showAnimations={showAnimations}
									compact={true}
									contentWidth={chatContentWidth}
								/>
							</Box>
						)}
					</Box>
				);
		}
	};

	const PROCESS_DETAIL_CHROME_ROWS = 10;

	if (introVisible) {
		return (
			<ADHDModeContext.Provider value={{ enabled: adhdMode, ratio: 0.5 }}>
				<FixedFrame>
					<IntroBanner
						version={pkgInfo.version}
						animate={showAnimations}
						onDone={(carried) => {
							bootTrace("intro-done", carried ? "by-key" : "timeout");
							setIntroVisible(false);
							// Keys typed to skip the splash land in the input, not the void.
							if (carried) setVoiceTranscript(carried);
						}}
					/>
				</FixedFrame>
			</ADHDModeContext.Provider>
		);
	}

	if (!firstShellTraced) {
		firstShellTraced = true;
		bootTrace("first-prompt-render");
	}

	// V2 three-zone shell - the only render path.
	const cols = viewport.width;
	// During first-run setup the chat is the whole width: no rails, no PLAN
	// column. A new user meets one question, not forty labels (intro audit #12).
	const inSetup = showOnboarding;
	const wideShell = cols >= 120 && !inSetup;
	// No left rail (#3238): its rows each have a home already. perm is the
	// footer segment and the tab tag, risk restated the perm mode, context is
	// the NOW strip meter, and ADHD mode is a footer segment while on.
	// The PLAN column shows on wide terminals, rail or not, and only while it
	// is open (Ctrl+X, or a plan exists).
	const showPlanColumn =
		wideShell && planColumnOpen(planPref, planSteps.length > 0 || savedTasks.length > 0);
	const showActivityRail = cols >= 90 && !inSetup;
	// Keys-up (#4967): a phone with the keyboard open folds the chrome so the
	// answer keeps its rows. Recomputed from the live viewport on every resize,
	// so closing the keyboard restores the full layout at once.
	const keysUp = chromeTier(viewport.height, cols) === "keys-up";
	// The chat column's real width: the NOW strip and every bubble size from it.
	const chatWidth = chatColumnWidth(viewport.width, {
		planWidth: showPlanColumn ? PLAN_COLUMN_WIDTH : 0,
		activity: showActivityRail,
		framed: !keysUp,
	});
	// Smart session timer (#2367). Resets on every TUI restart — startTime
	// is held in useState (line 686) so the value is captured once at
	// mount and never persisted across restarts.
	const sessionTime = formatSessionTime(Date.now() - startTime.getTime());
	const tokenStr = hudContextTokens(contextUsed);
	const micOn =
		Boolean(voice?.isAvailable) && (voice?.state === "recording" || voiceChat?.isActive);
	const isApprovalPending = approvalPending !== null;
	const ctxMeter = shownWindow
		? contextMeter(contextUsed > 0 ? contextUsed : null, shownWindow)
		: ({ kind: "fresh" } as const);
	const contextPct = ctxMeter.kind === "measured" ? ctxMeter.pct : null;
	const contextState = ctxMeter.kind === "measured" ? ctxMeter.source : ctxMeter.kind;
	void sessionTick;
	void tokenMeterColWidth;

	// Derived ActivityRail data. Every row traces to real state or is absent:
	// the fallback row is the next hop in the real failover chain for the
	// configured model (none when the chain has no entry), no latency is shown
	// because none is measured, and MEMORY is not passed because the memory
	// store exposes no hit/miss/cache counter yet (#3070).
	// TASKS reads the same plan as the PLAN column, so the two never disagree.
	const activeTasks = deriveActiveTasks(planSteps, isProcessing, approvalPending !== null);
	const recentTools = deriveTools(messages, isProcessing, 5);
	// The model that ran the turn, not only the one asked for (#3102). Read
	// from the active agent's reroute event and live config, for display only.
	// The provider follows the route that ran, like the model does.
	const shownModel = routeOnScreen({
		asked: currentModel,
		askedProvider: currentProvider,
		built: agent ? builtSpecRef.current.get(agent)?.model : undefined,
		live: agent ? (agent as unknown as { config?: { model?: string } }).config?.model : undefined,
		routed: agent ? routedModelRef.current.get(agent) : undefined,
	});
	const shownProvider = shownModel.provider;
	// One answer to "can this tab run a turn?", re-derived from live facts on
	// every render. The NOW strip and the NO MODEL card both read it, so they
	// cannot disagree, and neither says READY or names a model when it is not
	// (#3290).
	const readiness = deriveReadiness({
		provider: currentProvider,
		model: shownModel.ran,
		firstProbeLanded: providerHealth.checked,
		engines: providerHealth.engines,
		keyStatus: providerKeyState,
		unreachable: unreachableNote,
		build: buildResultFor(buildFact, readinessBuildKey(activeTabId, currentProvider, currentModel)),
		turnError,
	});
	readinessRef.current = readiness;
	const providerRows = deriveProviders(
		currentModel
			? routeSnapshot({
					canAnswer: readiness.state !== "none",
					route: { name: `${shownProvider}:${shownModel.ran}`, asked: shownModel.asked },
					fallback: railFallback(shownProvider, shownModel.ran),
				})
			: {
					primary: { name: currentProvider },
					fallback: railFallback(shownProvider, shownModel.ran),
					offline: null,
				},
	);
	const orchestrationAgents: OrchestrationAgentSnapshot[] = orchestration.agents.map((a) => ({
		id: a.id,
		name: a.name,
		status: a.status,
	}));
	const agentRows = deriveAgents(orchestrationAgents);
	// The header's braille 8 lives only on the plain HUD: motion on, the chat
	// view up, nothing over it. Anything that asks for attention (the palette,
	// an approval card, setup) gets a still mark. A scrolled chat holds it from
	// MessageList; the terminal's own limits are checked in lib/living-mark.ts.
	// The body of a non-chat tab (settings, notes, kanban, terminal, ...). The
	// chat shell below gives way to it; without this no tab body was drawn at
	// all and the previous tab's content stayed on screen (#4588).
	const tabBody = activeTabType !== "chat" ? renderMainContent() : null;
	const headerMarkLiving =
		motionEnabled(showAnimations) &&
		viewMode === "chat" &&
		activeTabType === "chat" &&
		!paletteOpen &&
		!isApprovalPending &&
		!showOnboarding &&
		!nameQuestionOpen &&
		!isBubbleNavMode &&
		!bgPanelOpen;
	return (
		<ADHDModeContext.Provider value={{ enabled: adhdMode, ratio: 0.5 }}>
			<FixedFrame>
				{keysUp ? (
					<Box flexShrink={0}>
						<KeysUpTitleRow
							tabs={workspaceTabs.tabs}
							onSwitch={workspaceTabs.switchTab}
							isTabProcessing={perTabAgents.isTabProcessing}
							lampFor={tabLampFor}
							permFor={tabPermView}
							version={pkgInfo.version}
							branch={git.noRepo ? "no repo" : git.branch}
							approvalPending={isApprovalPending}
							width={cols}
						/>
					</Box>
				) : (
					<>
						<Box flexShrink={0}>
							<HeaderBar
								updateAvailable={updateInfo}
								version={pkgInfo.version}
								workspacePath={process.cwd()}
								branch={git.branch}
								syncStatus={git.noRepo ? "no repo" : git.sync}
								micOn={Boolean(micOn)}
								approvalPending={isApprovalPending}
								width={cols}
								living={headerMarkLiving}
							/>
						</Box>

						<Box flexShrink={0}>
							<TabBar
								tabs={workspaceTabs.tabs}
								onSwitch={workspaceTabs.switchTab}
								isTabProcessing={perTabAgents.isTabProcessing}
								lampFor={tabLampFor}
								animate={showAnimations}
								permFor={tabPermView}
							/>
						</Box>
					</>
				)}

				<Box
					borderStyle={keysUp ? undefined : "single"}
					borderColor={t.frame}
					paddingX={keysUp ? 0 : 1}
					flexGrow={1}
					minHeight={0}
				>
					<Box flexGrow={1} minHeight={0} gap={1}>
						{showPlanColumn &&
							(planSteps.length > 0 ? (
								<PlanPanel
									steps={planSteps}
									running={isProcessing}
									elapsedMs={planElapsedMs}
									width={PLAN_COLUMN_WIDTH}
									animate={showAnimations}
									toggleHint="^X"
									planFile={planFile}
								/>
							) : savedTasks.length > 0 ? (
								<PlanRail tasks={savedTasks} limit={8} />
							) : (
								<PlanEmpty width={PLAN_COLUMN_WIDTH} />
							))}

						<Box flexGrow={1} flexDirection="column" minWidth={0}>
							{!tabBody && !(slashMenuOpen && slashMenuCompact(viewport.height)) && (
								<LiveFocalStripWithGoal
									goalClient={goalClient}
									adhdMode={adhdMode}
									mode={
										agentMode === "Planning"
											? "Planning"
											: agentMode === "Implementing"
												? "Implementing"
												: agentMode === "Testing"
													? "Testing"
													: agentMode === "Debugging"
														? "Debugging"
														: "Researching"
									}
									activeStep={activeTool || (isProcessing ? "thinking..." : "idle")}
									route={readiness.model || "-"}
									routeAsked={shownModel.asked}
									tokens={tokenStr}
									contextPct={contextPct}
									contextState={contextState}
									approvalPending={isApprovalPending}
									autonomous={infiniteModeActive}
									isProcessing={isProcessing}
									lastTurnEndedAt={lastTurnEndedAt}
									lastTurnSuccess={lastTurnSuccess}
									animate={showAnimations}
									width={chatWidth}
									readiness={readiness}
									compact={keysUp}
								/>
							)}

							<Box
								ref={chatBoxRef}
								flexGrow={1}
								minHeight={0}
								flexDirection="column"
								overflow="hidden"
							>
								{tabBody ?? (
									<MessageList
										messages={visibleMessages(liveSteerLines(messages, isProcessing), showThinking)}
										turnRunning={isProcessing}
										foldTrace={!stepsShown}
										traceOpen={traceOpen}
										onToggleTrace={() => setTraceOpen((o) => !o)}
										liveTool={activeTool}
										rowBudget={chatRowBudget(chatBoxRows, viewport.height, isProcessing)}
										contentWidth={chatWidth}
										onToggleCompaction={toggleCompaction}
										touchHints={keysUp}
										approvalPending={isApprovalPending}
										snapSeq={snapSeq}
									/>
								)}
							</Box>

							{paletteOpen && (
								<Box justifyContent="center" flexShrink={0}>
									<CommandPalette
										isOpen={paletteOpen}
										rows={viewport.height}
										animate={showAnimations}
										onClose={() => setPaletteOpen(false)}
										onExecute={(name) => {
											void handleSlashCommand(name as SlashCommand, []);
										}}
										commands={builtInCommandsCoreFirst().map((c) => ({
											name: c.name,
											description: c.description,
										}))}
									/>
								</Box>
							)}

							{PICKER_VIEWS.has(viewMode) && activeTabType === "chat" && (
								<Box flexShrink={0} flexDirection="column">
									{renderMainContent()}
									<MutedText>{ESC_RETURNS_LINE}</MutedText>
								</Box>
							)}

							{approvalPending && (
								<InlineApprovalPrompt
									target={approvalPending.target}
									reason={approvalPending.reason}
									full={approvalPending.full}
									gate={approvalPending.gate}
								/>
							)}

							<Box
								flexShrink={0}
								display={paletteOpen || PICKER_VIEWS.has(viewMode) || tabBody ? "none" : "flex"}
							>
								<CommandInput
									goalReadiness={() => readinessRef.current}
									cwd={projectCwd}
									onSlashMenuChange={setSlashMenuOpen}
									onSubmit={handleSubmit}
									onEmptyEnter={traceRowUp ? () => setTraceOpen((o) => !o) : undefined}
									isProcessing={isProcessing}
									placeholder={
										showOnboarding
											? (onboardingPlaceholder ?? "Type your answer")
											: nameQuestionOpen
												? "Your name"
												: undefined
									}
									focused={promptIsLive({
										viewMode,
										tabBodyShown: tabBody != null,
										isBubbleNavMode,
										paletteOpen,
										djKeys,
									})}
									typingPaused={djKeys}
									processingStage={processingStage}
									showAnimations={showAnimations}
									approvalPending={isApprovalPending}
									activeTool={activeTool}
									stepCount={stepCount}
									toolCount={toolCount}
									totalTokens={totalTokens}
									isGitRepo={isGitRepo}
									currentBranch={currentBranch}
									planNextStep={planNextStep}
									recentCommands={recentCommands}
									onSlashCommand={handleSlashCommand}
									onFollowUp={(text) => handleSubmit(text, undefined, "followUp")}
									restoreInput={restoreInput}
									injectedText={voiceTranscript}
									transformInputValue={transformChatInput}
									maskInput={showOnboarding && onboardingSecret}
									allowEmptySubmit={!!imageInput.currentImage || showOnboarding}
									goalClient={goalClient}
									sessionId="tui"
									onSystemMessage={(line) => {
										setMessages((prev) => [
											...prev,
											{
												id: `sys-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
												role: "system",
												content: line,
												timestamp: new Date(),
											},
										]);
									}}
								/>
							</Box>
						</Box>

						{showActivityRail && (
							<ActivityRail
								tasks={activeTasks}
								tools={recentTools}
								providers={providerRows}
								agents={agentRows}
								isProcessing={isProcessing}
								activeTool={activeTool || (isProcessing ? "reasoning" : null)}
								toolsCompleted={toolCount}
								bodyParts={bodyParts.state}
								height={viewport.height}
							/>
						)}
					</Box>
				</Box>

				<BottomBar
					ctx={{
						used: contextUsed > 0 ? contextUsed : null,
						window: shownWindow?.window ?? null,
						stale: contextStale,
					}}
					ready={providerHealth.live}
					total={providerHealth.total}
					user={authUser?.displayName}
					permissions={activePermMode}
					permHeld={activePermView.held}
					permToast={permToast}
					notice={copyNotice}
					sessionTime={sessionTime}
					mode={agentMode}
					adhd={adhdMode}
					durable={durableOn}
					tokensPerSecond={tokensPerSecond}
					localChip={localChip}
					judge={judgeState}
					sandboxOff={sandboxOff}
					verification={verificationByTab[activeTabId]}
					daemonAttached={daemonAttached}
					thinking={thinkingLevel}
					turnRunning={isProcessing}
					turnCalls={toolCount}
					traceHint={traceRowUp ? (traceOpen ? "fold" : "open") : undefined}
					djKeys={djKeys}
					onDjKeysDone={endDjKeys}
				/>
			</FixedFrame>
		</ADHDModeContext.Provider>
	);
}
