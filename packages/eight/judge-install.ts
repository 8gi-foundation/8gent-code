/**
 * One-yes install of the System One safety judge (#4811).
 *
 * When no judge backend is reachable the gate runs on rules only
 * (packages/permissions/system-one-gate.ts, NO_BACKEND). This asks once, on one
 * line, whether to install the judge, installs it through the machine's local
 * Ollama (`/api/pull`), and confirms it is reachable. No yes, no install. No
 * sudo, ever: the only thing run is an HTTP pull against the local server.
 *
 * Self-contained on purpose: every side effect (probe, pull, prompt, state,
 * output) is injected, so tests stub the installer and never download.
 */

import { createHash } from "node:crypto";
import {
	existsSync,
	lstatSync,
	mkdirSync,
	readFileSync,
	realpathSync,
	renameSync,
	statSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { totalmem } from "node:os";
import { dirname, join } from "node:path";
import { resolveHome } from "../core/home";
import {
	askOneYesDetailed,
	isUnattendedReason,
	unattended as oneYesUnattended,
} from "../core/one-yes";
import { JUDGE_MODEL } from "../decide/judge-model";
import { detectBackend, resolveSharedJudgeHost } from "../decide/probe";
import { findOnPath, isAndroidHost } from "../voice/termux";
import {
	type StartResult,
	isLocalDefaultHost,
	ollamaStartAsk,
	startLlamaServer,
	startOllama,
} from "./local-runtime";
import {
	JUDGE_MODELS,
	type JudgeEntry,
	type LlamaServerResult,
	type ModelResult,
	type Pin,
	ensureLlamaServer,
	fetchJudgeModel,
	findLlamaServer,
	hasLlamaProfile,
	judgeEntryFor,
	judgeModelPath,
	judgeModelPresent,
	pinSize,
} from "./runtime-fetch";

/** The calibrated judge, fixed at build time (packages/decide/judge-model.ts), never from user config. */
export { JUDGE_MODEL };
/** `ollama list` reports 4.9 GB for this model. */
export const JUDGE_SIZE = "4.9 GB";

export type JudgeChoice = "declined" | "unsupported" | "failed";

export type JudgeOutcome =
	| "present" //      a judge is already reachable
	| "off" //          System One is switched off
	| "recorded" //     an earlier choice is on file, nothing asked
	| "no-person" //    nobody to ask; nothing recorded
	| "declined"
	| "unsupported"
	| "installed"
	| "started" //     the judge was set up before; its server was just not running
	| "deferred" //    launch mode, llama path, nothing on disk: the question waits for the running TUI
	| "failed";

type Env = Record<string, string | undefined>;

export interface JudgeDeps {
	env?: Env;
	/** Is a judge backend reachable right now? Default: decide's detectBackend. */
	probe?: () => Promise<{ backend: string; model: string | null }>;
	/** Can this machine run Ollama? "up" = server answering, "installed" = binary only, "none". */
	ollama?: () => Promise<"up" | "installed" | "none">;
	/** Pull the model, reporting percent (0-100) as it goes. Throws on failure. */
	pull?: (model: string, onPercent: (pct: number) => void) => Promise<void>;
	/** Ask one yes/no line; resolves null when nobody can answer. */
	ask?: (line: string, defaultYes: boolean) => Promise<boolean | null>;
	/** Start Ollama in the background (#4906). Default: local-runtime's startOllama. */
	startOllama?: () => Promise<StartResult>;
	/** The llama.cpp path (#4906): default on Android, EIGHT_JUDGE_RUNTIME=llama-server elsewhere. */
	llama?: LlamaDeps;
	/** What a bare Enter answers. No by default, everywhere: a stray Enter never starts a download or a server. */
	defaultYes?: boolean;
	/** A finished line. */
	say?: (line: string) => void;
	/** The single progress status line (rewritten in place on a terminal). */
	progress?: (line: string) => void;
	readChoice?: () => JudgeChoice | null | undefined;
	/**
	 * Pass null to clear. Returns false when the config could not be written. `basis` comes with
	 * "unsupported": the catalogue and device it was decided on (judgeBasis), so it can go stale.
	 */
	writeChoice?: (c: JudgeChoice | null, basis?: string) => boolean;
	/** The basis stored with the recorded choice; null when none was stored (an older record). */
	readBasis?: () => string | null;
}

export const NO_DEVICE_MODEL_LINE =
	"No judge model sized for this device yet; the safety check asks you instead.";

export interface LlamaDeps {
	/** Total RAM of this device in bytes. Default: os.totalmem(). Picks the judge model (runtime-fetch JUDGE_MODELS). */
	totalRamBytes?: () => number;
	/** Force the path on or off. Default: Android, or EIGHT_JUDGE_RUNTIME=llama-server; never with =ollama. */
	enabled?: boolean;
	/**
	 * A llama-server and a verified catalogue model already on disk (set up before): start it, ask
	 * nothing. `model` is that file's catalogue name; it is what the server is started as.
	 */
	existing?: () => { bin: string; gguf: string; model: string } | null;
	/** 8gent's own llama-server for this version; a system one only as a fallback. */
	ensureBinary?: () => Promise<LlamaServerResult>;
	/** The pinned judge model, verified. `model` names the repo it is fetched from. */
	ensureModel?: (onPercent: (pct: number) => void, pin: Pin, model: string) => Promise<ModelResult>;
	/** Start llama-server on `gguf`, recorded as `model` (the chosen catalogue entry's name). */
	start?: (bin: string, gguf: string, model: string) => Promise<StartResult>;
	/** The judge catalogue. Default: runtime-fetch JUDGE_MODELS. Tests pass their own rows. */
	catalogue?: readonly JudgeEntry[];
	/** Does a llama.cpp profile ship for exactly this model? Default: calibration/llamacpp-<model>.json. */
	hasProfile?: (model: string) => boolean;
}

/**
 * What an "unsupported" verdict was decided on: the catalogue rows that count (each one's name,
 * pin, minimum RAM, and whether its profile ships) and this device's RAM. When either changes
 * (an update adds a pin or a profile, or the device is different) the verdict is stale and
 * is decided again (#4965).
 */
export function judgeBasis(
	totalRamBytes: number,
	catalogue: readonly JudgeEntry[] = JUDGE_MODELS,
	hasProfile: (model: string) => boolean = hasLlamaProfile,
): string {
	const rows = catalogue.map((e) => [e.model, e.pin.sha256, e.minRamBytes, hasProfile(e.model)]);
	const cat = createHash("sha256").update(JSON.stringify(rows)).digest("hex").slice(0, 16);
	const ramMiB = Number.isFinite(totalRamBytes) ? Math.floor(totalRamBytes / 2 ** 20) : -1;
	return `v1 catalogue=${cat} ramMiB=${ramMiB}`;
}

export const llamaAskLine = (_defaultYes = false, size: string = JUDGE_SIZE): string =>
	`Set up the safety judge on this device? It downloads llama.cpp from 8gent's release and the judge model (~${size}, from Hugging Face), then checks risky commands before they run. [y/N]`;

export const judgeAskLine = (_defaultYes = false): string =>
	`Install the safety judge (${JUDGE_MODEL}, ~${JUDGE_SIZE})? It checks risky commands before they run. [y/N]`;
export const JUDGE_ASK_LINE = judgeAskLine(false);

export const JUDGE_UNSUPPORTED_LINE =
	"The safety judge needs Ollama, which is not available here, so risky commands are checked by the built-in safety rules only. " +
	"To enable the judge, install Ollama, start it, then run /judge install.";

const JUDGE_DECLINED_LINE =
	"OK. Risky commands are checked by the built-in safety rules only. Run /judge install if you change your mind.";

export const JUDGE_OLLAMA_DOWN_LINE =
	// local-first-gate: fallback this line only says how to start a service the person already installed; nothing is installed by it
	"Ollama is installed but not running, so the safety judge cannot be installed yet. Start it (ollama serve), then run /judge install. " +
	"Until then risky commands are checked by the built-in safety rules only.";

// ── config (~/.8gent/config.json, key judgeInstall) ──────────────────────

export function configPath(env: Env = process.env): string {
	return join(resolveHome(env), ".8gent", "config.json");
}

/** The recorded choice, "corrupt" when the file cannot be parsed (never overwritten, never asked), else null. */
export function readChoice(env: Env = process.env): JudgeChoice | "corrupt" | null {
	const p = configPath(env);
	if (!existsSync(p)) return null;
	try {
		const v = JSON.parse(readFileSync(p, "utf-8"))?.judgeInstall?.choice;
		return v === "declined" || v === "unsupported" || v === "failed" ? v : null;
	} catch {
		return "corrupt";
	}
}

/** The basis stored with the recorded choice (judgeBasis), or null when there is none. */
export function readChoiceBasis(env: Env = process.env): string | null {
	const p = configPath(env);
	if (!existsSync(p)) return null;
	try {
		const v = JSON.parse(readFileSync(p, "utf-8"))?.judgeInstall?.basis;
		return typeof v === "string" ? v : null;
	} catch {
		return null;
	}
}

/** Merge the choice into config.json, keeping every other key. Never overwrites a file it cannot parse. */
export function writeChoice(
	c: JudgeChoice | null,
	env: Env = process.env,
	now = new Date(),
	basis?: string,
): boolean {
	const p = configPath(env);
	let cfg: Record<string, unknown> = {};
	if (existsSync(p)) {
		try {
			const parsed = JSON.parse(readFileSync(p, "utf-8"));
			if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return false;
			cfg = parsed;
		} catch {
			return false;
		}
	}
	if (c === null) delete cfg.judgeInstall;
	else
		cfg.judgeInstall = basis
			? { choice: c, at: now.toISOString(), basis }
			: { choice: c, at: now.toISOString() };
	let tmp = "";
	try {
		// A symlinked config stays a symlink: write next to the real target and rename over that.
		const target = existsSync(p) && lstatSync(p).isSymbolicLink() ? realpathSync(p) : p;
		mkdirSync(dirname(target), { recursive: true });
		// Keep the existing mode; a new file is private (it can hold keys).
		const mode = existsSync(target) ? statSync(target).mode & 0o777 : 0o600;
		tmp = `${target}.tmp-${process.pid}`;
		writeFileSync(tmp, `${JSON.stringify(cfg, null, 2)}\n`, { mode });
		renameSync(tmp, target);
		return true;
	} catch {
		if (tmp) {
			try {
				unlinkSync(tmp);
			} catch {}
		}
		return false;
	}
}

/** Text from another process, safe to print: control characters (escape codes included) removed, capped. */
export function cleanText(s: string, max = 200): string {
	// biome-ignore lint/suspicious/noControlCharactersInRegex: stripping them is the point
	const t = s
		.replace(/[\u0000-\u001f\u007f-\u009f]/g, " ")
		.replace(/\s+/g, " ")
		.trim();
	return t.length > max ? `${t.slice(0, max - 3)}...` : t;
}

// ── real side effects (defaults) ─────────────────────────────────────────

async function defaultOllama(env: Env): Promise<"up" | "installed" | "none"> {
	const host = resolveSharedJudgeHost(env);
	try {
		const res = await fetch(`${host}/api/tags`, { signal: AbortSignal.timeout(1000) });
		if (res.ok) return "up";
	} catch {}
	return findOnPath("ollama", env) ? "installed" : "none";
}

export const PULL_IDLE_MS = 60_000;

/** Ollama `/api/pull`, streamed NDJSON: {status, total, completed} lines, or {error}. Fails cleanly after `idleMs` with no bytes. */
export async function pullModel(
	fetchImpl: (url: string, init?: RequestInit) => Promise<Response>,
	host: string,
	model: string,
	onPercent: (pct: number) => void,
	idleMs = PULL_IDLE_MS,
): Promise<void> {
	const ctl = new AbortController();
	let timer: ReturnType<typeof setTimeout> | undefined;
	let idled = false;
	let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
	const arm = () => {
		clearTimeout(timer);
		timer = setTimeout(() => {
			idled = true;
			ctl.abort();
			// A stalled body does not always react to the abort: end the read ourselves.
			reader?.cancel().catch(() => {});
		}, idleMs);
	};
	const idleError = () => new Error(`Ollama sent nothing for ${Math.round(idleMs / 1000)} s`);
	arm();
	try {
		// local-first-gate: fallback Ollama pull, only for a person who already runs Ollama and has no llama-server path
		const res = await fetchImpl(`${host}/api/pull`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ model, stream: true }),
			signal: ctl.signal,
		});
		if (!res.ok || !res.body) throw new Error(`Ollama answered ${res.status} to the pull`);
		reader = res.body.getReader();
		const dec = new TextDecoder();
		let buf = "";
		let done = false;
		const handle = (line: string) => {
			if (!line.trim()) return;
			const j = JSON.parse(line) as {
				error?: string;
				status?: string;
				total?: number;
				completed?: number;
			};
			if (j.error) throw new Error(cleanText(String(j.error)));
			if (j.status === "success") done = true;
			if (j.total && j.completed !== undefined)
				onPercent(Math.min(100, Math.floor((j.completed / j.total) * 100)));
		};
		for (;;) {
			const { value, done: end } = await reader.read();
			if (end) break;
			arm();
			buf += dec.decode(value, { stream: true });
			const lines = buf.split("\n");
			buf = lines.pop() ?? "";
			for (const l of lines) handle(l);
		}
		handle(buf);
		if (!done) throw new Error("the download ended before Ollama reported success");
	} catch (err) {
		if (idled) throw idleError();
		throw err;
	} finally {
		clearTimeout(timer);
	}
}

/** CI, EIGHT_UNATTENDED, or no terminal: nobody can answer, so nothing is asked and nothing is installed. */
export const unattended = (env: Env = process.env): boolean => oneYesUnattended(env);

function askerFor(deps: JudgeDeps, env: Env): NonNullable<JudgeDeps["ask"]> {
	return (
		deps.ask ??
		((line, defaultYes) => (unattended(env) ? Promise.resolve(null) : askYesNoLine(line)))
	);
}

/** One-line y/n on stdin through the shared one-yes resolver. Bare Enter, a timeout and a closed input are no. Null when nobody can answer. */
export async function askYesNoLine(line: string): Promise<boolean | null> {
	const r = await askOneYesDetailed(line, { label: "judge-install" });
	return isUnattendedReason(r.reason) ? null : r.answer;
}

function terminalProgress(line: string): void {
	if (process.stdout.isTTY) process.stdout.write(`\r\x1b[2K${line}`);
}

// ── the flow ─────────────────────────────────────────────────────────────

type InstallDeps = Required<Pick<JudgeDeps, "probe" | "pull" | "say" | "progress" | "writeChoice">>;

async function install(d: InstallDeps, from: "auto" | "command"): Promise<JudgeOutcome> {
	let last = -1;
	const status = (pct: number) => {
		if (pct === last) return;
		last = pct;
		d.progress(`Installing the safety judge (${JUDGE_MODEL}, ~${JUDGE_SIZE}): ${pct}%`);
	};
	d.progress(`Installing the safety judge (${JUDGE_MODEL}, ~${JUDGE_SIZE}): 0%`);
	try {
		await d.pull(JUDGE_MODEL, status);
		const after = await d.probe();
		if (after.backend === "none") throw new Error("it downloaded, but no judge answers yet");
		d.say(`Safety judge ready: ${after.model ?? after.backend} via ${after.backend}.`);
		d.writeChoice(null);
		return "installed";
	} catch (err) {
		const why = cleanText(err instanceof Error ? err.message : String(err));
		d.say(
			`Could not install the safety judge: ${why}. Risky commands are checked by the built-in safety rules only. Run /judge install to try again.`,
		);
		if (from === "auto") d.writeChoice("failed");
		return "failed";
	}
}

/** Is llama.cpp this device's default judge runtime (a phone, or EIGHT_JUDGE_RUNTIME=llama-server)? */
export function judgeUsesLlama(env: Env = process.env): boolean {
	return llamaPathApplies(env, {});
}

function llamaPathApplies(env: Env, deps: JudgeDeps): boolean {
	if (deps.llama?.enabled !== undefined) return deps.llama.enabled;
	const pick = env.EIGHT_JUDGE_RUNTIME?.trim().toLowerCase();
	if (pick === "ollama") return false;
	return pick === "llama-server" || isAndroidHost(process.platform, env);
}

/**
 * Set up, or just start, the judge on llama.cpp. One yes covers the whole setup (8gent's
 * llama-server from its release, the pinned model from Hugging Face, the background start).
 * Nothing is installed through pkg, brew or Ollama. Returns "fallback" only when llama-server
 * could not be had and Ollama is on this machine.
 */
async function llamaJudge(
	mode: "auto" | "command",
	deferFirstOffer: boolean,
	deps: JudgeDeps,
	d: {
		probe: () => Promise<{ backend: string; model: string | null }>;
		ollama: () => Promise<"up" | "installed" | "none">;
		say: (l: string) => void;
		progress: (l: string) => void;
		writeChoice: (c: JudgeChoice | null) => boolean;
	},
	env: Env,
): Promise<JudgeOutcome | "fallback"> {
	const L = deps.llama ?? {};
	const ask = askerFor(deps, env);
	const catalogue = L.catalogue ?? JUDGE_MODELS;
	const hasProfile = L.hasProfile ?? hasLlamaProfile;
	// The server is started as the chosen catalogue entry's own model, never a fixed name (#4965).
	const start =
		L.start ??
		((bin: string, gguf: string, model: string) => startLlamaServer(bin, gguf, model, { env }));
	const existing =
		L.existing ??
		(() => {
			const bin = findLlamaServer(env);
			if (!bin) return null;
			const e = catalogue.find((m) => hasProfile(m.model) && judgeModelPresent(env, m.pin));
			return e ? { bin: bin.bin, gguf: judgeModelPath(env, e.pin), model: e.model } : null;
		});
	const fail = (why: string): JudgeOutcome => {
		d.say(
			`Could not set up the safety judge: ${cleanText(why, 300)}. Risky commands are checked by the built-in safety rules only. Run /judge install to try again.`,
		);
		if (mode === "auto") d.writeChoice("failed");
		return "failed";
	};
	const finish = async (
		bin: string,
		gguf: string,
		model: string,
		how: JudgeOutcome,
	): Promise<JudgeOutcome> => {
		const r = await start(bin, gguf, model);
		if (!r.ok) return fail(r.line);
		const after = await d.probe();
		if (after.backend === "none") return fail("the server started, but no judge answers yet");
		d.say(`Safety judge ready: ${after.model ?? after.backend} via ${after.backend}.`);
		d.writeChoice(null);
		return how;
	};

	// Set up before and just not running (a reboot, a closed Termux): the person said yes once.
	// A model with no profile of its own is never started: it would judge at no one's thresholds.
	const have = existing();
	if (have && hasProfile(have.model)) {
		d.say("Starting the safety judge in the background.");
		return finish(have.bin, have.gguf, have.model, "started");
	}

	// Before the TUI has drawn (launch mode) nothing first-time is asked: a 4.9 GB question is never
	// the first thing a phone shows. The running TUI makes the offer once (judgeUsesLlama + "auto").
	if (deferFirstOffer) return "deferred";

	// Nothing is asked or downloaded for a device no calibrated judge model is sized for.
	const entry = judgeEntryFor((L.totalRamBytes ?? totalmem)(), catalogue, hasProfile);
	if (!entry) {
		if (mode === "auto" && !d.writeChoice("unsupported")) return "no-person";
		d.say(NO_DEVICE_MODEL_LINE);
		return "unsupported";
	}

	if (mode === "auto") {
		const defaultYes = deps.defaultYes ?? false;
		const yes = await ask(llamaAskLine(defaultYes, pinSize(entry.pin)), defaultYes);
		if (yes === null) return "no-person";
		if (!yes) {
			d.writeChoice("declined");
			d.say(
				"OK. Risky commands are checked by the built-in safety rules only. Run /judge install if you change your mind.",
			);
			return "declined";
		}
	}

	d.progress("Getting llama-server for this device...");
	const bin = await (L.ensureBinary ?? (() => ensureLlamaServer({ env })))();
	if (!bin.ok) {
		// Ollama stays as the fallback for a person who already has it.
		if ((await d.ollama()) !== "none") {
			d.say(`Could not get llama-server (${cleanText(bin.why)}). Using Ollama instead.`);
			return "fallback";
		}
		return fail(bin.why);
	}
	if (bin.source === "system")
		d.say(
			`Using the llama-server on this machine (${bin.bin}): ${cleanText(bin.note ?? "8gent's own build was not available")}.`,
		);

	let last = -1;
	const model = await (
		L.ensureModel ??
		((p: (n: number) => void, pn: Pin, m: string) =>
			fetchJudgeModel({ env, onPercent: p, pin: pn, model: m }))
	)(
		(pct) => {
			if (pct === last) return;
			last = pct;
			d.progress(`Downloading the safety judge (${entry.model}, ~${pinSize(entry.pin)}): ${pct}%`);
		},
		entry.pin,
		entry.model,
	);
	if (!model.ok) return fail(model.why);
	return finish(bin.bin, model.path, entry.model, "installed");
}

/**
 * The one line /judge install prints before it does anything: the already-installed line when a
 * judge answers, the Installing line otherwise. Never both, so a judge that is there is not
 * announced as being installed.
 */
export function judgeInstallNotice(status: { backend: string; model: string | null }): string {
	if (status.backend !== "none")
		return `The safety judge is already installed: ${status.model ?? status.backend} via ${status.backend}.`;
	return "Installing the safety judge. This can take a few minutes.";
}

/**
 * `auto`: after an update and on first launch. Asks at most once ever: any
 * recorded choice (declined, unsupported, failed) ends the asking.
 * `launch`: `auto` before the first render; on the llama path (a phone) it never asks, it only
 * starts a judge that is already on disk and returns "deferred" otherwise.
 * `command`: /judge install. Typing it is the yes; it ignores recorded choices.
 */
export async function offerJudge(
	launchOrMode: "launch" | "auto" | "command",
	deps: JudgeDeps = {},
): Promise<JudgeOutcome> {
	// `launch`: `auto` run before the TUI has drawn. Same recorded-choice rules; on the llama path
	// it only starts an already installed judge and defers the first-time offer to the TUI.
	const mode: "auto" | "command" = launchOrMode === "launch" ? "auto" : launchOrMode;
	const deferFirstOffer = launchOrMode === "launch";
	const env = deps.env ?? process.env;
	const ask = askerFor(deps, env);
	const say = deps.say ?? ((l: string) => console.log(l));
	const L = deps.llama ?? {};
	const basisNow = (): string =>
		judgeBasis((L.totalRamBytes ?? totalmem)(), L.catalogue, L.hasProfile);
	const write =
		deps.writeChoice ?? ((c: JudgeChoice | null, b?: string) => writeChoice(c, env, new Date(), b));
	const d = {
		probe: deps.probe ?? (() => detectBackend({ env })),
		ollama: deps.ollama ?? (() => defaultOllama(env)),
		// local-first-gate: fallback Ollama pull (pullModel), used only when the llama.cpp path does not apply
		pull:
			deps.pull ??
			((m: string, p: (n: number) => void) =>
				pullModel((u, i) => fetch(u, i), resolveSharedJudgeHost(env), m, p)),
		say,
		progress: deps.progress ?? terminalProgress,
		readChoice: deps.readChoice ?? (() => readChoice(env)),
		// "unsupported" carries what it was decided on, so a later catalogue or device can undo it.
		writeChoice: (c: JudgeChoice | null) => (c === "unsupported" ? write(c, basisNow()) : write(c)),
	};
	const readBasis = deps.readBasis ?? (() => readChoiceBasis(env));

	if (env.EIGHT_SYSTEM_ONE?.trim() === "0") return "off";

	if (mode === "auto") {
		const rec = d.readChoice();
		// A person's no (declined), a failure and a corrupt file stay final. "unsupported" is a fact
		// about the catalogue and this device, not a choice: decided again when either changed (or
		// was never stored, an older record), never kept forever (#4965).
		if (rec && !(rec === "unsupported" && readBasis() !== basisNow())) return "recorded";
	}
	const now = await d.probe();
	if (now.backend !== "none") {
		if (mode === "command") say(judgeInstallNotice(now));
		return "present";
	}

	// llama.cpp is the default local runtime on a phone (#4906): 8gent's own llama-server and the
	// pinned judge model. "fallback" means it could not be had and Ollama is there instead.
	if (llamaPathApplies(env, deps)) {
		const r = await llamaJudge(mode, deferFirstOffer, deps, d, env);
		if (process.stdout.isTTY && !deps.progress) process.stdout.write("\n");
		if (r !== "fallback") return r;
	}

	let o = await d.ollama();
	let downLine = o === "none" ? JUDGE_UNSUPPORTED_LINE : JUDGE_OLLAMA_DOWN_LINE;
	// Installed but stopped: start it in the background instead of handing the person a blocking
	// `ollama serve` (#4906). Auto asks once; /judge install is itself the yes. A no (a bare Enter
	// after an update is a no) is the person's choice, recorded as "declined" so no catalogue change
	// ever asks again. "unsupported" stays for Ollama absent, not started, or nobody to ask.
	if (o === "installed" && isLocalDefaultHost(resolveSharedJudgeHost(env))) {
		const defaultYes = deps.defaultYes ?? false;
		let go = mode === "command";
		if (!go) {
			const yes = await ask(ollamaStartAsk(defaultYes), defaultYes);
			if (yes === false) {
				d.writeChoice("declined");
				say(JUDGE_DECLINED_LINE);
				return "declined";
			}
			go = yes === true;
		}
		if (go) {
			say("Starting Ollama in the background.");
			// local-first-gate: fallback Ollama autostart, for a person who already has Ollama installed
			const r = await (deps.startOllama ?? (() => startOllama({ env })))();
			if (r.ok) o = "up";
			else downLine = r.line;
		}
	}
	if (o !== "up") {
		const line = downLine;
		if (mode === "auto") {
			// Say it once, then never again; /judge install says it on request.
			if (!d.writeChoice("unsupported")) return "no-person";
			say(line);
		} else say(line);
		return "unsupported";
	}

	if (mode === "auto") {
		const defaultYes = deps.defaultYes ?? false;
		const yes = await ask(judgeAskLine(defaultYes), defaultYes);
		if (yes === null) return "no-person";
		if (!yes) {
			d.writeChoice("declined");
			say(JUDGE_DECLINED_LINE);
			return "declined";
		}
	}
	const out = await install(d, mode);
	if (process.stdout.isTTY && !deps.progress) process.stdout.write("\n");
	return out;
}
