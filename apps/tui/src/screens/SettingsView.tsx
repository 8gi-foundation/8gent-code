/**
 * 8gent Code - Settings View
 *
 * In-TUI settings editor backed by @8gent/settings.
 * Categories on the left, widgets on the right.
 *
 * Widgets:
 *   - toggle  (boolean)        space to flip
 *   - text    (string)         type to edit, Enter to commit
 *   - number  (number)         up/down arrows or type, clamped to range
 *   - select  (enum string[])  left/right arrows to cycle
 *
 * Persistence: live save to ~/.8gent/settings.json on every commit, debounced 500ms.
 * Mirrors the NotesView "tab takeover" shape for consistency with other utility tabs.
 */

import { Box, Text, useInput, useStdout } from "ink";
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
// Cross-workspace import of a package's public entrypoint (packages/*/index.ts).
// These are the canonical surface for inter-package use; deep imports would
// bypass each package's documented API. Suppressed by design.
// react-doctor-disable-next-line react-doctor/no-barrel-import
import {
	SECRET_NAME_REFUSAL,
	type Settings,
	loadSettings,
	looksLikeSecret,
	saveSettings,
	settingsFileIsReadable,
	settingsNotSavedLine,
} from "../../../../packages/settings/index.js";
import { isAndroidHost } from "../../../../packages/voice/termux.js";
import { AppText, Heading, MutedText } from "../components/primitives/AppText.js";
import { Divider } from "../components/primitives/Divider.js";
import { Stack } from "../components/primitives/Stack.js";
import { useLive } from "../hooks/useLive.js";
import { fmtTokens } from "../lib/context-view.js";
import { parseWindowInput } from "../lib/tab-context-window.js";
import { KeyVaultScreen } from "./KeyVaultScreen.js";

// ----------------------------------------------------------------------------
// Field descriptors
// ----------------------------------------------------------------------------

type FieldKind = "toggle" | "text" | "number" | "select";

interface BaseField {
	id: string;
	label: string;
	description: string;
	kind: FieldKind;
	get: (s: Settings) => unknown;
	set: (s: Settings, value: unknown) => Settings;
}

interface NumberField extends BaseField {
	kind: "number";
	min: number;
	max: number;
	step: number;
}

interface SelectField extends BaseField {
	kind: "select";
	options: readonly string[];
}

type Field = BaseField | NumberField | SelectField;

interface Category {
	id: string;
	label: string;
	fields: Field[];
}

const CATEGORIES: Category[] = [
	{
		id: "voice",
		label: "Voice",
		fields: [
			{
				id: "voice.silenceThresholdMs",
				label: "Silence threshold (ms)",
				description: "How long of a pause ends a voice utterance. Range 500-5000.",
				kind: "number",
				min: 500,
				max: 5000,
				step: 100,
				get: (s) => s.voice.silenceThresholdMs,
				set: (s, v) => ({
					...s,
					voice: { ...s.voice, silenceThresholdMs: Number(v) },
				}),
			} as NumberField,
			{
				id: "voice.bargeIn",
				label: "Barge-in",
				description: "Allow speaking to interrupt TTS playback.",
				kind: "toggle",
				get: (s) => s.voice.bargeIn,
				set: (s, v) => ({ ...s, voice: { ...s.voice, bargeIn: Boolean(v) } }),
			},
			{
				id: "voice.ttsVoice",
				label: "TTS voice (fallback)",
				description:
					"macOS voice name used when a tab has no per-8gent voice (e.g. Ava, Samantha, Daniel).",
				kind: "text",
				get: (s) => s.voice.ttsVoice,
				set: (s, v) => ({ ...s, voice: { ...s.voice, ttsVoice: String(v) } }),
			},
			{
				id: "voice.outputEnabled",
				label: "Speak 8gent replies",
				description: "When on, 8gent responses are spoken via macOS TTS by default.",
				kind: "toggle",
				get: (s) => s.voice.outputEnabled,
				set: (s, v) => ({
					...s,
					voice: { ...s.voice, outputEnabled: Boolean(v) },
				}),
			},
			{
				id: "voice.perAgent.orchestrator",
				label: "Orchestrator voice",
				description: "macOS voice for the Orchestrator tab.",
				kind: "text",
				get: (s) => s.voice.perAgent.orchestrator,
				set: (s, v) => ({
					...s,
					voice: {
						...s.voice,
						perAgent: { ...s.voice.perAgent, orchestrator: String(v) },
					},
				}),
			},
			{
				id: "voice.perAgent.engineer",
				label: "Engineer voice",
				description: "macOS voice for the Engineer tab.",
				kind: "text",
				get: (s) => s.voice.perAgent.engineer,
				set: (s, v) => ({
					...s,
					voice: {
						...s.voice,
						perAgent: { ...s.voice.perAgent, engineer: String(v) },
					},
				}),
			},
			{
				id: "voice.perAgent.qa",
				label: "QA voice",
				description: "macOS voice for the QA tab.",
				kind: "text",
				get: (s) => s.voice.perAgent.qa,
				set: (s, v) => ({
					...s,
					voice: {
						...s.voice,
						perAgent: { ...s.voice.perAgent, qa: String(v) },
					},
				}),
			},
		],
	},
	{
		id: "performance",
		label: "Performance",
		fields: [
			{
				id: "performance.mode",
				label: "Mode",
				description:
					"auto = honor env vars. lite = fast launch (no AST/kernel). full = everything on.",
				kind: "select",
				options: ["auto", "lite", "full"] as const,
				get: (s) => s.performance.mode,
				set: (s, v) => ({
					...s,
					performance: { ...s.performance, mode: v as Settings["performance"]["mode"] },
				}),
			} as SelectField,
			{
				id: "performance.introBanner",
				label: "Intro banner",
				description: "auto = honor env vars. on = always show. off = never show.",
				kind: "select",
				options: ["auto", "on", "off"] as const,
				get: (s) => s.performance.introBanner,
				set: (s, v) => ({
					...s,
					performance: {
						...s.performance,
						introBanner: v as Settings["performance"]["introBanner"],
					},
				}),
			} as SelectField,
		],
	},
	{
		id: "models",
		label: "Models",
		fields: [
			{
				id: "models.tabs.orchestrator.provider",
				label: "Orchestrator provider",
				description: "Provider for the Orchestrator tab.",
				kind: "text",
				get: (s) => s.models.tabs.orchestrator.provider,
				set: (s, v) => ({
					...s,
					models: {
						...s.models,
						tabs: {
							...s.models.tabs,
							orchestrator: { ...s.models.tabs.orchestrator, provider: String(v) },
						},
					},
				}),
			},
			{
				id: "models.tabs.orchestrator.model",
				label: "Orchestrator model",
				description: "Model id for the Orchestrator tab.",
				kind: "text",
				get: (s) => s.models.tabs.orchestrator.model,
				set: (s, v) => ({
					...s,
					models: {
						...s.models,
						tabs: {
							...s.models.tabs,
							orchestrator: { ...s.models.tabs.orchestrator, model: String(v) },
						},
					},
				}),
			},
			{
				id: "models.tabs.engineer.provider",
				label: "Engineer provider",
				description: "Provider for the Engineer tab.",
				kind: "text",
				get: (s) => s.models.tabs.engineer.provider,
				set: (s, v) => ({
					...s,
					models: {
						...s.models,
						tabs: {
							...s.models.tabs,
							engineer: { ...s.models.tabs.engineer, provider: String(v) },
						},
					},
				}),
			},
			{
				id: "models.tabs.engineer.model",
				label: "Engineer model",
				description: "Model id for the Engineer tab.",
				kind: "text",
				get: (s) => s.models.tabs.engineer.model,
				set: (s, v) => ({
					...s,
					models: {
						...s.models,
						tabs: {
							...s.models.tabs,
							engineer: { ...s.models.tabs.engineer, model: String(v) },
						},
					},
				}),
			},
			{
				id: "models.tabs.qa.provider",
				label: "QA provider",
				description: "Provider for the QA tab.",
				kind: "text",
				get: (s) => s.models.tabs.qa.provider,
				set: (s, v) => ({
					...s,
					models: {
						...s.models,
						tabs: {
							...s.models.tabs,
							qa: { ...s.models.tabs.qa, provider: String(v) },
						},
					},
				}),
			},
			{
				id: "models.tabs.qa.model",
				label: "QA model",
				description: "Model id for the QA tab.",
				kind: "text",
				get: (s) => s.models.tabs.qa.model,
				set: (s, v) => ({
					...s,
					models: {
						...s.models,
						tabs: {
							...s.models.tabs,
							qa: { ...s.models.tabs.qa, model: String(v) },
						},
					},
				}),
			},
		],
	},
	{
		id: "providers",
		label: "Providers",
		fields: [
			{
				id: "providers.apfel.baseURL",
				label: "Apfel baseURL",
				description: "Apple Foundation Model OpenAI-compatible endpoint.",
				kind: "text",
				get: (s) => s.providers.apfel.baseURL,
				set: (s, v) => ({
					...s,
					providers: { ...s.providers, apfel: { baseURL: String(v) } },
				}),
			},
			{
				id: "providers.ollama.baseURL",
				label: "Ollama baseURL",
				description: "Local Ollama endpoint.",
				kind: "text",
				get: (s) => s.providers.ollama.baseURL,
				set: (s, v) => ({
					...s,
					providers: { ...s.providers, ollama: { baseURL: String(v) } },
				}),
			},
			{
				id: "providers.lmstudio.baseURL",
				label: "LM Studio baseURL",
				description: "Local LM Studio endpoint.",
				kind: "text",
				get: (s) => s.providers.lmstudio.baseURL,
				set: (s, v) => ({
					...s,
					providers: { ...s.providers, lmstudio: { baseURL: String(v) } },
				}),
			},
			{
				id: "providers.openrouter.baseURL",
				label: "OpenRouter baseURL",
				description: "Cloud OpenRouter endpoint.",
				kind: "text",
				get: (s) => s.providers.openrouter.baseURL,
				set: (s, v) => ({
					...s,
					providers: { ...s.providers, openrouter: { baseURL: String(v) } },
				}),
			},
		],
	},
	{
		id: "ui",
		label: "UI",
		fields: [
			{
				id: "ui.theme",
				label: "Theme",
				description: "Reserved for future themes. Default amber.",
				kind: "text",
				get: (s) => s.ui.theme,
				set: (s, v) => ({ ...s, ui: { ...s.ui, theme: String(v) } }),
			},
			{
				id: "ui.mouseCapture",
				label: "Mouse clicks",
				description:
					"On: click key caps and tabs, and drag to select text inside the TUI (copied on release). Off: the terminal selects and copies, key caps are not clickable. Takes effect on restart.",
				kind: "toggle",
				get: (s) => s.ui.mouseCapture ?? (isAndroidHost() || process.platform === "darwin"),
				set: (s, v) => ({ ...s, ui: { ...s.ui, mouseCapture: Boolean(v) } }),
			},
			{
				id: "ui.showSteps",
				label: "Show steps while working",
				description:
					"On: every step shows as its own row while 8gent works. Off: one status line, and Enter opens the full list. EIGHT_TUI_TRACE=on forces it on.",
				kind: "toggle",
				get: (s) => s.ui.showSteps ?? false,
				set: (s, v) => ({ ...s, ui: { ...s.ui, showSteps: Boolean(v) } }),
			},
			{
				id: "ui.thinkingVisualiser.enabled",
				label: "Thinking Visualiser",
				description: "Procedural canvas inside the Thinking box. Disable for plain text.",
				kind: "toggle",
				get: (s) => s.ui.thinkingVisualiser.enabled,
				set: (s, v) => ({
					...s,
					ui: {
						...s.ui,
						thinkingVisualiser: { ...s.ui.thinkingVisualiser, enabled: Boolean(v) },
					},
				}),
			},
			{
				id: "ui.thinkingVisualiser.operatorRotationMs",
				label: "Operator rotation (ms)",
				description: "Interval before the visualiser swaps to a new operator.",
				kind: "number",
				min: 1000,
				max: 60000,
				step: 500,
				get: (s) => s.ui.thinkingVisualiser.operatorRotationMs,
				set: (s, v) => ({
					...s,
					ui: {
						...s.ui,
						thinkingVisualiser: {
							...s.ui.thinkingVisualiser,
							operatorRotationMs: clampNumber(Number(v), 1000, 60000),
						},
					},
				}),
			},
			{
				id: "ui.thinkingVisualiser.boredomThresholdMs",
				label: "Boredom threshold (ms)",
				description: "Idle time before the visualiser mutates its parameters.",
				kind: "number",
				min: 5000,
				max: 600000,
				step: 1000,
				get: (s) => s.ui.thinkingVisualiser.boredomThresholdMs,
				set: (s, v) => ({
					...s,
					ui: {
						...s.ui,
						thinkingVisualiser: {
							...s.ui.thinkingVisualiser,
							boredomThresholdMs: clampNumber(Number(v), 5000, 600000),
						},
					},
				}),
			},
		],
	},
	{
		// Rendered from the contextRows prop, one row per open chat tab (#5035).
		id: "context",
		label: "Context windows",
		fields: [],
	},
	{
		// Rendered by KeyVaultScreen, not by the field list: provider keys are
		// masked, stored in the OS keychain, and kept per signed-in user.
		id: "keys",
		label: "Keys",
		fields: [],
	},
];

// ----------------------------------------------------------------------------
// Helpers
// ----------------------------------------------------------------------------

function clampNumber(value: number, min: number, max: number): number {
	if (Number.isNaN(value)) return min;
	return Math.max(min, Math.min(max, value));
}

function formatValue(field: Field, value: unknown): string {
	if (field.kind === "toggle") return value ? "on" : "off";
	if (field.kind === "number") return String(value);
	return String(value ?? "");
}

// ----------------------------------------------------------------------------
// Component
// ----------------------------------------------------------------------------

/** One open chat tab's window: what its provider reported, and what the owner set. */
export interface ContextRow {
	tabId: string;
	title: string;
	model: string | null;
	detected: number | null;
	override: number | null;
	active: boolean;
}

export interface SettingsViewProps {
	visible: boolean;
	onClose: () => void;
	contextRows?: ContextRow[];
	/** Set a tab's window (tokens) or clear it back to detected (null). */
	onContextOverride?: (tabId: string, tokens: number | null) => void;
}

type Mode = "browse" | "edit" | "keys";

// Splitting this component changes prop surface and file structure; tracked separately from the lint sweep.
// Multiple useState calls model independent slices with different update sources; a reducer would conflate orthogonal events.
// react-doctor-disable-next-line react-doctor/no-giant-component
// react-doctor-disable-next-line react-doctor/prefer-useReducer
export function SettingsView({
	visible,
	onClose,
	contextRows = [],
	onContextOverride,
}: SettingsViewProps) {
	const [settings, setSettings, settingsNow] = useLive<Settings>(() => loadSettings());
	// Why the person's file was not saved, shown until it is (8gent-code#295).
	const [notSaved, setNotSaved] = useState<string | null>(() =>
		settingsFileIsReadable() ? null : settingsNotSavedLine(),
	);
	const unreadable = useRef(notSaved !== null);
	const { stdout } = useStdout();
	// Under 60 columns a long label wraps whole instead of ending in an ellipsis.
	const narrow = (stdout?.columns ?? 100) < 60;
	// The rule never outruns the row: 60 wide, or the screen minus the side padding.
	const rule = Math.min(60, (stdout?.columns ?? 100) - 2);
	const [categoryIndex, setCategoryIndex, categoryNow] = useLive(0);
	const [fieldIndex, setFieldIndex, fieldNow] = useLive(0);
	const [ctxRowIndex, setCtxRowIndex, ctxRowNow] = useLive(0);
	const [mode, setMode, modeNow] = useLive<Mode>("browse");
	const [editBuffer, setEditBuffer, editNow] = useLive("");
	// The row whose text is being typed. It is saved there, wherever the marker is by then.
	const opened = useRef<{ field?: Field; tabId?: string }>({});
	// Set when a typed value looked like a key and was refused (#5098). Never holds the value.
	const [refusal, setRefusal] = useState<string | null>(null);
	// State value is read in render or feeds a derived value used in render — useRef would break visible output.
	// react-doctor-disable-next-line react-doctor/rerender-state-only-in-handlers
	const [showHelp, setShowHelp, helpNow] = useLive(false);

	const saveTimeout = useRef<ReturnType<typeof setTimeout> | null>(null);

	const category = CATEGORIES[categoryIndex];
	const field = category?.fields[fieldIndex];

	// Debounced persistence on every change the person makes, never for just opening the screen.
	const shown = useRef(settings);
	const atClose = useRef<Settings | null>(null);
	const save = useCallback((next: Settings) => {
		saveTimeout.current = null;
		if (unreadable.current) return;
		if (saveSettings(next)) return setNotSaved(null);
		// From here on this screen holds defaults or old values: it saves no more until reopened.
		unreadable.current = !settingsFileIsReadable();
		setNotSaved(settingsNotSavedLine());
	}, []);

	useEffect(() => {
		if (settings === shown.current) return;
		shown.current = settings;
		atClose.current = null;
		if (saveTimeout.current) clearTimeout(saveTimeout.current);
		saveTimeout.current = setTimeout(() => save(settings), 500);
	}, [settings, save]);

	// Flush on unmount
	useEffect(() => {
		return () => {
			if (saveTimeout.current) {
				clearTimeout(saveTimeout.current);
				save(settings);
			}
		};
	}, [settings, save]);

	// Closed before the last change was drawn: it is saved all the same. A key after that is not.
	useEffect(
		() => () => {
			const last = atClose.current ?? settingsNow.current;
			if (last !== shown.current) save(last);
		},
		[save, settingsNow],
	);

	// Reset edit state if view becomes hidden
	useEffect(() => {
		if (!visible && mode !== "browse") {
			setMode("browse");
			setEditBuffer("");
		}
	}, [visible, mode]);

	// Clamp indices when category changes
	useEffect(() => {
		const cat = CATEGORIES[categoryIndex];
		if (cat && fieldIndex >= cat.fields.length) {
			setFieldIndex(Math.max(0, cat.fields.length - 1));
		}
	}, [categoryIndex, fieldIndex]);

	const updateField = useCallback((f: Field, value: unknown) => {
		setSettings((prev) => f.set(prev, value));
	}, []);

	const beginEdit = (f: Field) => {
		opened.current = { field: f };
		setEditBuffer(formatValue(f, f.get(settingsNow.current)));
		setMode("edit");
	};

	const commitEdit = () => {
		const { field: f, tabId } = opened.current;
		const text = editNow.current;
		if (tabId !== undefined) {
			const tokens = text.trim() === "" ? null : parseWindowInput(text);
			// Not a size (try 128k or 200000): keep editing, change nothing.
			if (tokens === null && text.trim() !== "") return;
			// The chat may have closed in the meantime.
			if (contextRows.some((r) => r.tabId === tabId)) onContextOverride?.(tabId, tokens);
		} else if (f?.kind === "number") {
			const nf = f as NumberField;
			updateField(nf, clampNumber(Number.parseFloat(text), nf.min, nf.max));
		} else if (f?.kind === "text" && looksLikeSecret(text)) {
			// A key is not a name or a voice: refuse, clear, never echo.
			setRefusal(SECRET_NAME_REFUSAL);
		} else if (f) {
			setRefusal(null);
			updateField(f, text);
		}
		setMode("browse");
		setEditBuffer("");
	};

	const cancelEdit = () => {
		setMode("browse");
		setEditBuffer("");
	};

	useInput(
		function onKey(input, key) {
			// What is true at this key, which may come before the key before it is drawn.
			const mode = modeNow.current;
			const showHelp = helpNow.current;
			const settings = settingsNow.current;
			const fieldIndex = fieldNow.current;
			const ctxRowIndex = ctxRowNow.current;
			const category = CATEGORIES[categoryNow.current];
			const field = category?.fields[fieldIndex];
			// The key screen has just opened and takes the keyboard.
			if (mode === "keys") return;
			// Enter and the keys after it can arrive in one piece too: Enter first, then the rest.
			if (mode === "browse" && !showHelp && !key.return && input.startsWith("\r")) {
				onKey("\r", { ...key, return: true });
				if (input.length > 1) onKey(input.slice(1), key);
				return;
			}

			// Help overlay swallows all input except dismiss
			if (showHelp) {
				if (input === "?" || key.escape || input === "q") setShowHelp(false);
				return;
			}

			// EDIT mode (text or number): keystrokes feed editBuffer
			if (mode === "edit") {
				if (key.return) {
					commitEdit();
					return;
				}
				if (key.escape) {
					cancelEdit();
					return;
				}
				if (key.backspace || key.delete) {
					setEditBuffer((prev) => prev.slice(0, -1));
					return;
				}
				if (input && !key.ctrl && !key.meta) {
					// Letters and Enter can arrive in one piece.
					const end = input.search(/[\r\n]/);
					setEditBuffer((prev) => prev + (end < 0 ? input : input.slice(0, end)));
					if (end >= 0) commitEdit();
				}
				return;
			}

			// BROWSE mode

			if (input === "?") {
				setShowHelp(true);
				return;
			}

			if (key.escape || input === "q") {
				atClose.current = settings;
				onClose();
				return;
			}

			// Left/right: switch category
			if (key.leftArrow && !field) {
				setCategoryIndex((prev) => Math.max(0, prev - 1));
				return;
			}
			if (key.rightArrow && !field) {
				setCategoryIndex((prev) => Math.min(CATEGORIES.length - 1, prev + 1));
				return;
			}

			// Context windows: rows are tabs, not fields.
			if (category?.id === "context" && contextRows.length > 0) {
				const row = contextRows[Math.min(ctxRowIndex, contextRows.length - 1)];
				if (key.upArrow && ctxRowIndex > 0) {
					setCtxRowIndex(ctxRowIndex - 1);
					return;
				}
				if (key.downArrow && ctxRowIndex < contextRows.length - 1) {
					setCtxRowIndex(ctxRowIndex + 1);
					return;
				}
				if (row && (key.return || input === "e")) {
					opened.current = { tabId: row.tabId };
					setEditBuffer(row.override !== null ? String(row.override) : "");
					setMode("edit");
					return;
				}
				if (row && input === "r") {
					onContextOverride?.(row.tabId, null);
					return;
				}
			}

			// Up/down: walk fields within category
			if (key.upArrow) {
				if (fieldIndex === 0) {
					setCategoryIndex((prev) => {
						const next = Math.max(0, prev - 1);
						setFieldIndex(Math.max(0, (CATEGORIES[next]?.fields.length || 1) - 1));
						return next;
					});
				} else {
					setFieldIndex((prev) => Math.max(0, prev - 1));
				}
				return;
			}
			if (key.downArrow) {
				if (category && fieldIndex >= category.fields.length - 1) {
					setCategoryIndex((prev) => {
						const next = Math.min(CATEGORIES.length - 1, prev + 1);
						setFieldIndex(0);
						return next;
					});
				} else {
					setFieldIndex((prev) => prev + 1);
				}
				return;
			}

			if (category?.id === "keys" && key.return) {
				setMode("keys");
				return;
			}

			// Tab cycles categories, including the ones with no fields
			if (key.tab) {
				setCategoryIndex((prev) => (prev + 1) % CATEGORIES.length);
				setFieldIndex(0);
				return;
			}

			if (!field) return;

			// Field interactions
			if (field.kind === "toggle") {
				if (input === " " || key.return) {
					updateField(field, !field.get(settings));
				}
				return;
			}

			if (field.kind === "select") {
				const sf = field as SelectField;
				const current = String(sf.get(settings));
				const idx = sf.options.indexOf(current);
				if (key.leftArrow) {
					const next = sf.options[(idx - 1 + sf.options.length) % sf.options.length];
					updateField(sf, next);
					return;
				}
				if (key.rightArrow || input === " " || key.return) {
					const next = sf.options[(idx + 1) % sf.options.length];
					updateField(sf, next);
					return;
				}
				return;
			}

			if (field.kind === "number") {
				const nf = field as NumberField;
				const current = Number(nf.get(settings));
				if (key.leftArrow) {
					updateField(nf, clampNumber(current - nf.step, nf.min, nf.max));
					return;
				}
				if (key.rightArrow) {
					updateField(nf, clampNumber(current + nf.step, nf.min, nf.max));
					return;
				}
				if (key.return || input === "e") {
					beginEdit(nf);
					return;
				}
				return;
			}

			if (field.kind === "text") {
				if (key.return || input === "e") {
					beginEdit(field);
					return;
				}
				return;
			}
		},
		{ isActive: visible && mode !== "keys" },
	);

	if (!visible) return null;

	// Keys section: the masked entry screen owns the keyboard until it closes.
	if (mode === "keys") return <KeyVaultScreen onClose={() => setMode("browse")} />;

	// Help overlay
	if (showHelp) {
		return (
			<Box flexDirection="column" paddingX={1}>
				<Box marginBottom={1}>
					<Heading>Settings - Help</Heading>
				</Box>
				<Divider />
				<Box flexDirection="column" paddingY={1}>
					<AppText>Up/Down Move between fields and categories</AppText>
					<AppText>Left/Right Cycle select values, or adjust numbers by step</AppText>
					<AppText>Tab Next category</AppText>
					<AppText>Space / Enter Toggle a boolean, or cycle a select</AppText>
					<AppText>e / Enter Edit a text or number field</AppText>
					<AppText>Esc Cancel an edit, or close the view</AppText>
					<AppText>q Close the view</AppText>
					<AppText>? Show this help</AppText>
				</Box>
				<Divider />
				<MutedText>Press ? or Esc to dismiss</MutedText>
			</Box>
		);
	}

	const valueDisplay = field ? formatValue(field, field.get(settings)) : "";

	return (
		<Box flexDirection="column" paddingX={1}>
			<Box marginBottom={1}>
				<Heading>Settings</Heading>
				<MutedText>
					{"  "}
					{narrow ? "" : "~/.8gent/settings.json - "}
					{CATEGORIES.length} categor
					{CATEGORIES.length === 1 ? "y" : "ies"}
				</MutedText>
			</Box>

			<Divider width={rule} />

			<Box flexDirection="row" paddingY={narrow ? 0 : 1}>
				{/* Left column: categories (under 60 columns it becomes the one-row strip below) */}
				{narrow ? null : (
					<Box flexDirection="column" width={20} marginRight={2}>
						<Text bold color="yellow">
							Categories
						</Text>
						<Box marginTop={1} flexDirection="column">
							{CATEGORIES.map((c, i) => (
								<Box key={c.id}>
									<Text color={i === categoryIndex ? "yellow" : undefined}>
										{i === categoryIndex ? ">" : " "}{" "}
									</Text>
									<AppText bold={i === categoryIndex}>{c.label}</AppText>
								</Box>
							))}
						</Box>
					</Box>
				)}

				{/* Right column: fields */}
				<Box flexDirection="column" flexGrow={1}>
					{narrow ? (
						<Text wrap="truncate-end">
							<Text bold color="yellow">
								{category?.label || ""}
							</Text>
							<Text dimColor>
								{"  "}
								{categoryIndex + 1} of {CATEGORIES.length}, Tab for next
							</Text>
						</Text>
					) : (
						<Text bold color="yellow">
							{category?.label || ""}
						</Text>
					)}
					<Box marginTop={1} flexDirection="column">
						{category?.id === "context" ? (
							contextRows.length === 0 ? (
								<MutedText>No chat tab is open.</MutedText>
							) : (
								<Stack>
									{contextRows.map((r, i) => {
										const selected = i === ctxRowIndex;
										const editing = mode === "edit" && selected;
										const used = r.override ?? r.detected;
										const detected = r.detected !== null ? fmtTokens(r.detected) : "unknown";
										const shown = editing
											? `${editBuffer}_`
											: used !== null
												? fmtTokens(used)
												: "not set";
										return (
											<Box key={r.tabId} flexDirection="column" marginBottom={1}>
												<Box>
													<Text color={selected ? "yellow" : undefined}>
														{selected ? ">" : " "}{" "}
													</Text>
													<AppText bold={selected}>
														{r.title}
														{r.active ? " (focused)" : ""}
													</AppText>
													<Box flexGrow={1} />
													<Text color="cyan">{shown}</Text>
												</Box>
												<Box marginLeft={3}>
													<MutedText>
														{r.model ? `${r.model} - ` : ""}detected {detected}
														{r.override !== null ? `, override ${fmtTokens(r.override)}` : ""}
													</MutedText>
												</Box>
												{selected ? (
													<Box marginLeft={3}>
														<MutedText>
															e = set this tab's window (128k, 200000), empty or r = back to
															detected
														</MutedText>
													</Box>
												) : null}
											</Box>
										);
									})}
								</Stack>
							)
						) : null}
						{category?.id === "keys" ? (
							<MutedText>Press Enter to add, replace or delete provider API keys.</MutedText>
						) : null}
						<Stack>
							{(category?.fields || []).map((f, i) => {
								const selected = i === fieldIndex;
								const display =
									mode === "edit" && selected ? `${editBuffer}_` : formatValue(f, f.get(settings));
								return (
									<Box key={f.id} flexDirection="column" marginBottom={narrow ? 0 : 1}>
										<Box>
											<Text color={selected ? "yellow" : undefined}>{selected ? ">" : " "} </Text>
											<Box flexShrink={1} minWidth={0}>
												<AppText bold={selected} wrap={narrow ? "wrap" : "truncate-end"}>
													{f.label}
												</AppText>
											</Box>
											<Box flexGrow={1} minWidth={2} />
											<Box flexShrink={0}>
												<Text color="cyan" wrap="truncate-end">
													{f.kind === "toggle" ? (display === "on" ? "[x]" : "[ ]") : display}
												</Text>
											</Box>
										</Box>
										{selected ? (
											<Box marginLeft={3}>
												<MutedText>{f.description}</MutedText>
											</Box>
										) : null}
									</Box>
								);
							})}
						</Stack>
					</Box>
				</Box>
			</Box>

			<Divider width={rule} />

			{mode === "edit" ? (
				<MutedText>
					Editing {field?.label || ""} - type to change, Enter to save, Esc to cancel
				</MutedText>
			) : (notSaved ?? refusal) ? (
				<MutedText>{notSaved ?? refusal}</MutedText>
			) : (
				<MutedText>
					arrows=navigate space=toggle/cycle e=edit ? =help q=close - current: {valueDisplay}
				</MutedText>
			)}
		</Box>
	);
}
