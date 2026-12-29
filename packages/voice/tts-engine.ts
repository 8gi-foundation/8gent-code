/**
 * @8gent/voice — TTS Provider Abstraction Layer
 *
 * Pluggable TTS engine supporting multiple providers:
 * - macOS `say` command (built-in, zero deps)
 * - KittenTTS (local neural TTS via Python)
 * - ElevenLabs (future, placeholder)
 *
 * Uses Bun.spawn for non-blocking subprocess management.
 */

import { findOutside, ownProgram, ownPython } from "../core/outside-project";
import { TERMUX_TTS_HINT, findOnPath, isAndroidHost, voiceOutputOn } from "./termux.js";

// ============================================
// Types
// ============================================

export interface TTSSpeakOptions {
	voice?: string;
	/** Words per minute */
	rate?: number;
	/** Volume 0-1 (provider-dependent support) */
	volume?: number;
}

export interface TTSProcess {
	kill: () => void;
	exited: Promise<number>;
}

export type TTSProviderName = "macos" | "kitten" | "elevenlabs" | "termux";

export interface TTSProvider {
	name: string;
	speak(text: string, options?: TTSSpeakOptions): Promise<TTSProcess>;
	interrupt(): Promise<void>;
	isAvailable(): Promise<boolean>;
	voices(): string[];
}

// ============================================
// MacOS TTS Provider
// ============================================

export class MacOSTTSProvider implements TTSProvider {
	readonly name = "macos";
	private currentProcess: ReturnType<typeof Bun.spawn> | null = null;

	async speak(text: string, options?: TTSSpeakOptions): Promise<TTSProcess> {
		const voice = options?.voice ?? "Ava";
		const rate = options?.rate ?? 200;
		const safe = text.slice(0, 2000);

		const args = [ownProgram("say"), "-v", voice, "-r", String(rate), safe];
		const proc = Bun.spawn(args, { stdout: "ignore", stderr: "ignore" });
		this.currentProcess = proc;

		return {
			kill: () => {
				try {
					proc.kill();
				} catch {}
				this.currentProcess = null;
			},
			exited: proc.exited.then((code) => {
				if (this.currentProcess === proc) this.currentProcess = null;
				return code;
			}),
		};
	}

	async interrupt(): Promise<void> {
		if (this.currentProcess) {
			try {
				this.currentProcess.kill();
			} catch {}
			this.currentProcess = null;
		}
	}

	async isAvailable(): Promise<boolean> {
		return findOutside("say") !== null;
	}

	voices(): string[] {
		return ["Ava", "Daniel", "Moira", "Samantha", "Alex"];
	}
}

// ============================================
// Termux TTS Provider (Android, #4706)
// ============================================

/**
 * Speaks with `termux-tts-speak` (Termux:API). Output is gated: nothing is
 * spoken unless EIGHT_VOICE=1 or the raw settings file literally has
 * voice.outputEnabled true. `env` and `spawn` are injectable for tests.
 */
export class TermuxTTSProvider implements TTSProvider {
	readonly name = "termux";
	private currentProcess: ReturnType<typeof Bun.spawn> | null = null;

	private hinted = false;

	constructor(
		private readonly env: Record<string, string | undefined> = process.env,
		private readonly outputOn: () => boolean = () => voiceOutputOn(env),
		private readonly spawnFn: (cmd: string[]) => ReturnType<typeof Bun.spawn> = (cmd) =>
			Bun.spawn(cmd, { stdout: "ignore", stderr: "ignore" }),
		/** Receives the one-line hint, once, when output is on but termux-tts-speak cannot run. Default: nowhere (stderr would garble Ink). */
		private readonly onHint: (message: string) => void = () => {},
	) {}

	private hint(): TTSProcess {
		if (!this.hinted) {
			this.hinted = true;
			try {
				this.onHint(TERMUX_TTS_HINT);
			} catch {}
		}
		return { kill: () => {}, exited: Promise.resolve(127) };
	}

	async speak(text: string, _options?: TTSSpeakOptions): Promise<TTSProcess> {
		if (!this.outputOn()) return { kill: () => {}, exited: Promise.resolve(0) };
		const bin = findOnPath("termux-tts-speak", this.env);
		if (!bin) return this.hint();
		let proc: ReturnType<typeof Bun.spawn>;
		try {
			proc = this.spawnFn([bin, text.slice(0, 2000)]);
		} catch {
			return this.hint();
		}
		this.currentProcess = proc;
		return {
			kill: () => {
				try {
					proc.kill();
				} catch {}
				this.currentProcess = null;
			},
			exited: proc.exited.then((code) => {
				if (this.currentProcess === proc) this.currentProcess = null;
				return code;
			}),
		};
	}

	async interrupt(): Promise<void> {
		try {
			this.currentProcess?.kill();
		} catch {}
		this.currentProcess = null;
	}

	async isAvailable(): Promise<boolean> {
		return findOnPath("termux-tts-speak", this.env) !== null;
	}

	voices(): string[] {
		return ["default"];
	}
}

// ============================================
// KittenTTS Provider (Local Neural)
// ============================================

export class KittenTTSProvider implements TTSProvider {
	readonly name = "kitten";
	private currentProcess: ReturnType<typeof Bun.spawn> | null = null;
	private static readonly MODEL = "KittenML/kitten-tts-nano-0.8";

	async speak(text: string, options?: TTSSpeakOptions): Promise<TTSProcess> {
		const voice = options?.voice ?? "Bruno";
		const outPath = `/tmp/kitten-out-${Date.now()}.wav`;

		// Escape text for Python string literal
		const escaped = text
			.replace(/\\/g, "\\\\")
			.replace(/"/g, '\\"')
			.replace(/\n/g, "\\n")
			.slice(0, 2000);

		const script = [
			"from kittentts import KittenTTS",
			`m = KittenTTS("${KittenTTSProvider.MODEL}")`,
			`m.generate_to_file("${escaped}", "${outPath}", voice="${voice}")`,
			"import subprocess",
			`subprocess.run([${JSON.stringify(ownProgram("afplay"))}, "${outPath}"])`,
			"import os",
			`os.remove("${outPath}")`,
		].join("; ");

		const python = ownPython();
		const proc = Bun.spawn([python.command, "-c", script], {
			cwd: python.cwd,
			env: python.env,
			stdout: "ignore",
			stderr: "ignore",
		});
		this.currentProcess = proc;

		return {
			kill: () => {
				try {
					proc.kill();
				} catch {}
				// Also kill afplay in case it's playing the generated audio
				try {
					Bun.spawn([ownProgram("killall"), "afplay"], {
						stdout: "ignore",
						stderr: "ignore",
					});
				} catch {}
				this.currentProcess = null;
			},
			exited: proc.exited.then((code) => {
				if (this.currentProcess === proc) this.currentProcess = null;
				return code;
			}),
		};
	}

	async interrupt(): Promise<void> {
		if (this.currentProcess) {
			try {
				this.currentProcess.kill();
			} catch {}
			this.currentProcess = null;
		}
		// Kill any lingering afplay from kitten output
		try {
			Bun.spawn([ownProgram("killall"), "afplay"], { stdout: "ignore", stderr: "ignore" });
		} catch {}
	}

	async isAvailable(): Promise<boolean> {
		try {
			const python = ownPython();
			const proc = Bun.spawn([python.command, "-c", "import kittentts"], {
				cwd: python.cwd,
				env: python.env,
				stdout: "ignore",
				stderr: "ignore",
			});
			const code = await proc.exited;
			return code === 0;
		} catch {
			return false;
		}
	}

	voices(): string[] {
		return ["Bella", "Jasper", "Luna", "Bruno", "Rosie", "Hugo", "Kiki", "Leo"];
	}
}

// ============================================
// TTSEngine — orchestrator with fallback
// ============================================

const PROVIDERS: Record<TTSProviderName, () => TTSProvider> = {
	macos: () => new MacOSTTSProvider(),
	kitten: () => new KittenTTSProvider(),
	termux: () => new TermuxTTSProvider(),
	elevenlabs: () => {
		// Placeholder — not yet implemented
		throw new Error("ElevenLabs TTS provider not yet implemented");
	},
};

export class TTSEngine {
	private preferred: TTSProviderName;
	private providerCache: Map<TTSProviderName, TTSProvider> = new Map();
	private resolvedProvider: TTSProvider | null = null;

	constructor(preferred: TTSProviderName = isAndroidHost() ? "termux" : "macos") {
		this.preferred = preferred;
	}

	/**
	 * Get the active provider. Returns preferred if available, falls back to macos.
	 */
	async getProvider(): Promise<TTSProvider> {
		if (this.resolvedProvider) return this.resolvedProvider;

		// Try preferred first
		const pref = this.getOrCreateProvider(this.preferred);
		// Termux is never swapped for macOS `say`: if the tool is missing the provider says how to install it.
		if (pref && (this.preferred === "termux" || (await pref.isAvailable()))) {
			this.resolvedProvider = pref;
			return pref;
		}

		// Fallback to macos
		if (this.preferred !== "macos") {
			const fallback = this.getOrCreateProvider("macos");
			if (fallback && (await fallback.isAvailable())) {
				this.resolvedProvider = fallback;
				return fallback;
			}
		}

		// Last resort: return macos anyway (speak will just fail gracefully)
		const macos = this.getOrCreateProvider("macos");
		this.resolvedProvider = macos;
		return macos;
	}

	/** Install a ready-made provider (the TUI passes one whose hint goes to the chat). */
	registerProvider(name: TTSProviderName, provider: TTSProvider): void {
		this.providerCache.set(name, provider);
		this.resolvedProvider = null;
	}

	private getOrCreateProvider(name: TTSProviderName): TTSProvider {
		let provider = this.providerCache.get(name);
		if (!provider) {
			try {
				provider = PROVIDERS[name]();
				this.providerCache.set(name, provider);
			} catch {
				// If provider construction fails (e.g. elevenlabs), fall through
				provider = new MacOSTTSProvider();
			}
		}
		return provider;
	}

	/**
	 * Speak text using the active provider.
	 */
	async speak(text: string, options?: TTSSpeakOptions): Promise<TTSProcess> {
		const provider = await this.getProvider();
		return provider.speak(text, options);
	}

	/**
	 * Interrupt any currently playing speech.
	 */
	async interrupt(): Promise<void> {
		const provider = await this.getProvider();
		return provider.interrupt();
	}

	/**
	 * Get the name of the active provider.
	 */
	async getProviderName(): Promise<string> {
		const provider = await this.getProvider();
		return provider.name;
	}

	/**
	 * List voices for the active provider.
	 */
	async voices(): Promise<string[]> {
		const provider = await this.getProvider();
		return provider.voices();
	}

	/**
	 * Switch preferred provider. Clears resolved cache to re-evaluate.
	 */
	setPreferred(name: TTSProviderName): void {
		this.preferred = name;
		this.resolvedProvider = null;
	}
}

// ============================================
// Singleton
// ============================================

let _engine: TTSEngine | null = null;

/**
 * Get the global TTS engine singleton.
 */
export function getTTSEngine(): TTSEngine {
	if (!_engine) {
		_engine = new TTSEngine();
	}
	return _engine;
}

/**
 * Replace the global TTS engine singleton.
 */
export function setTTSEngine(engine: TTSEngine): void {
	_engine = engine;
}

/**
 * Android: make the global engine speak through termux-tts-speak and route the
 * one-line "how to install it" hint to `onHint` (the TUI passes addSystemMessage).
 */
export function installTermuxTTSEngine(onHint: (message: string) => void): TTSEngine {
	const engine = new TTSEngine("termux");
	engine.registerProvider("termux", new TermuxTTSProvider(undefined, undefined, undefined, onHint));
	setTTSEngine(engine);
	return engine;
}
