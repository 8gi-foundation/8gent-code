/**
 * The pattern is the document. Everything else - audio, frames, the surface - is a pure function of it.
 *
 * A DAW that keeps state in a TUI widget cannot be tested, cannot be replayed, and cannot be diffed. So the TUI
 * holds a `Pattern` and nothing else, and every edit returns a new one.
 *
 * Sixteen steps to a bar of four beats, which is the sixteen-step sequencer everyone already knows. `bars` makes
 * a pattern longer without inventing a second unit.
 */

export type Voice = "kick" | "snare" | "hat" | "bass" | "pluck";

export const VOICES: readonly Voice[] = ["kick", "snare", "hat", "bass", "pluck"];

/** Voices that need a pitch. The others are percussion and ignore `note`. */
export const PITCHED: ReadonlySet<Voice> = new Set<Voice>(["bass", "pluck"]);

export type Track = {
	voice: Voice;
	/** MIDI note number, only meaningful when the voice is pitched. */
	note: number;
	steps: boolean[];
};

export type Pattern = {
	bpm: number;
	/** steps per bar: 16 is sixteenth notes in 4/4 */
	steps: number;
	bars: number;
	tracks: Track[];
};

export const STEPS_PER_BAR = 16;
export const MIN_BPM = 20;
export const MAX_BPM = 300;

export function midiToHz(note: number): number {
	return 440 * 2 ** ((note - 69) / 12);
}

/** Four bars of nothing, with the four tracks a beat needs. */
export function emptyPattern(bpm = 120, bars = 1): Pattern {
	return {
		bpm,
		steps: STEPS_PER_BAR,
		bars,
		tracks: (["kick", "snare", "hat", "bass"] as Voice[]).map((voice) => ({
			voice,
			note: voice === "bass" ? 45 : voice === "pluck" ? 69 : 60,
			steps: new Array<boolean>(STEPS_PER_BAR * bars).fill(false),
		})),
	};
}

export function totalSteps(p: Pattern): number {
	return p.steps * p.bars;
}

/** Seconds per step. 16 steps per bar, four beats per bar, so a step is a sixteenth. */
export function stepSeconds(p: Pattern): number {
	return 60 / p.bpm / (p.steps / 4);
}

/**
 * Reject a pattern that would render into silence or nonsense, and say which field is wrong. A validator that
 * returns a bare boolean makes the caller guess, and guessing is how a two-bar pattern renders one bar of audio.
 */
export function validatePattern(p: Pattern): string[] {
	const problems: string[] = [];
	if (!Number.isInteger(p.bpm) || p.bpm < MIN_BPM || p.bpm > MAX_BPM) {
		problems.push(`bpm must be an integer ${MIN_BPM}..${MAX_BPM}, got ${p.bpm}`);
	}
	if (!Number.isInteger(p.steps) || p.steps < 4 || p.steps > 64) {
		problems.push(`steps must be an integer 4..64, got ${p.steps}`);
	}
	if (!Number.isInteger(p.bars) || p.bars < 1 || p.bars > 64) {
		problems.push(`bars must be an integer 1..64, got ${p.bars}`);
	}
	if (p.tracks.length === 0) problems.push("a pattern needs at least one track");
	if (p.tracks.length > 16) problems.push(`at most 16 tracks, got ${p.tracks.length}`);

	const want = totalSteps(p);
	const seen = new Set<string>();
	p.tracks.forEach((t, i) => {
		if (!VOICES.includes(t.voice)) problems.push(`track ${i}: unknown voice ${JSON.stringify(t.voice)}`);
		if (seen.has(t.voice)) problems.push(`track ${i}: ${t.voice} appears twice`);
		seen.add(t.voice);
		if (t.steps.length !== want) {
			problems.push(`track ${i} (${t.voice}): ${t.steps.length} steps, expected ${want}`);
		}
		if (PITCHED.has(t.voice) && (!Number.isInteger(t.note) || t.note < 0 || t.note > 127)) {
			problems.push(`track ${i} (${t.voice}): note must be a MIDI number 0..127, got ${t.note}`);
		}
	});
	return problems;
}

/** Immutable toggle. Out of range is a refusal, not a silent no-op - a click that does nothing is a bug report. */
export function toggleStep(p: Pattern, trackIndex: number, step: number): Pattern {
	assertIndex(p, trackIndex, step);
	return {
		...p,
		tracks: p.tracks.map((t, i) =>
			i === trackIndex ? { ...t, steps: t.steps.map((on, s) => (s === step ? !on : on)) } : t,
		),
	};
}

export function setStep(p: Pattern, trackIndex: number, step: number, on: boolean): Pattern {
	assertIndex(p, trackIndex, step);
	return {
		...p,
		tracks: p.tracks.map((t, i) =>
			i === trackIndex ? { ...t, steps: t.steps.map((v, s) => (s === step ? on : v)) } : t,
		),
	};
}

export function setBpm(p: Pattern, bpm: number): Pattern {
	if (!Number.isInteger(bpm) || bpm < MIN_BPM || bpm > MAX_BPM) {
		throw new Error(`bpm must be an integer ${MIN_BPM}..${MAX_BPM}, got ${bpm}`);
	}
	return { ...p, bpm };
}

export function setNote(p: Pattern, trackIndex: number, note: number): Pattern {
	const t = p.tracks[trackIndex];
	if (!t) throw new Error(`no track ${trackIndex}`);
	if (!PITCHED.has(t.voice)) throw new Error(`${t.voice} is percussion and takes no note`);
	if (!Number.isInteger(note) || note < 0 || note > 127) throw new Error(`note must be 0..127, got ${note}`);
	return { ...p, tracks: p.tracks.map((x, i) => (i === trackIndex ? { ...x, note } : x)) };
}

export function clear(p: Pattern): Pattern {
	return { ...p, tracks: p.tracks.map((t) => ({ ...t, steps: t.steps.map(() => false) })) };
}

/** How many steps are on, per track. The frame shows it and a test uses it to prove a toggle landed. */
export function density(p: Pattern): Record<string, number> {
	return Object.fromEntries(p.tracks.map((t) => [t.voice, t.steps.filter(Boolean).length]));
}

function assertIndex(p: Pattern, trackIndex: number, step: number): void {
	if (!p.tracks[trackIndex]) throw new Error(`no track ${trackIndex} (have 0..${p.tracks.length - 1})`);
	if (!Number.isInteger(step) || step < 0 || step >= totalSteps(p)) {
		throw new Error(`step must be 0..${totalSteps(p) - 1}, got ${step}`);
	}
}

export function serialize(p: Pattern): string {
	return JSON.stringify(p);
}

/**
 * Parse and validate. `JSON.parse` plus trust is how a hand-edited pattern renders two bars of silence: the steps
 * array length is the field that silently disagrees, so it is checked rather than defaulted.
 */
export function parsePattern(text: string): Pattern {
	let raw: unknown;
	try {
		raw = JSON.parse(text);
	} catch (err) {
		throw new Error(`pattern is not JSON: ${(err as Error).message}`);
	}
	const p = raw as Pattern;
	const problems = validatePattern(p);
	if (problems.length > 0) throw new Error(`invalid pattern: ${problems.join("; ")}`);
	// normalise: booleans are the only thing the renderer understands
	return { ...p, tracks: p.tracks.map((t) => ({ ...t, steps: t.steps.map((s) => s === true) })) };
}

// ---- starter patterns: three genres, so the first run makes a beat instead of an empty grid ----

export function preset(name: "house" | "boombap" | "trap"): Pattern {
	const p = emptyPattern(name === "trap" ? 140 : name === "boombap" ? 90 : 124);
	const put = (voice: Voice, indices: number[], note?: number): void => {
		const i = p.tracks.findIndex((t) => t.voice === voice);
		if (i < 0) return;
		for (const s of indices) p.tracks[i] = { ...p.tracks[i], steps: p.tracks[i].steps.map((v, k) => (k === s ? true : v)) };
		if (note !== undefined && PITCHED.has(voice)) p.tracks[i] = { ...p.tracks[i], note };
	};
	if (name === "house") {
		for (const s of [0, 4, 8, 12]) put("kick", [s]);
		for (const s of [4, 12]) put("snare", [s]);
		for (const s of [2, 6, 10, 14]) put("hat", [s]);
		put("bass", [2, 6, 10, 14], 33);
	} else if (name === "boombap") {
		for (const s of [0, 3, 8, 10]) put("kick", [s]);
		for (const s of [4, 12]) put("snare", [s]);
		for (const s of [0, 2, 4, 6, 8, 10, 12, 14]) put("hat", [s]);
		put("bass", [0, 8], 40);
	} else {
		for (const s of [0, 7, 10]) put("kick", [s]);
		for (const s of [4, 12]) put("snare", [s]);
		for (let s = 0; s < 16; s += 2) put("hat", [s]);
		put("bass", [0, 7, 10], 28);
	}
	return p;
}
