/**
 * A Moog-style voice on top of the measured ladder: two detuned saws, a sub, an ADSR, and a filter envelope.
 *
 * The point of a ladder is not that it filters. It is that the filter *moves*: the envelope sweeps the cutoff while the
 * resonance sits near the edge, and the note gets its character from that sweep. So the cutoff is recomputed per
 * sample from the envelope, not set once.
 *
 * Everything is a pure function of (patch, notes, sampleRate). Same input, same bytes.
 */

import { encodeWav, levels, wavInfo } from "../audio/wav.ts";
import { Ladder } from "./ladder.ts";
import { midiToHz } from "./pattern.ts";

export type Adsr = { attack: number; decay: number; sustain: number; release: number };

export type MoogPatch = {
	/** Hz at the start of the note, before the envelope */
	cutoff: number;
	/** 0..1, maps to the ladder's feedback ceiling - 0.9 is where it starts to sing */
	resonance: number;
	/** how far the envelope lifts the cutoff, in octaves */
	envAmount: number;
	adsr: Adsr;
	/** detune of the second saw, in cents */
	detuneCents: number;
	/** level of the sine one octave below, 0 to disable */
	sub: number;
	drive: number;
};

export const FAT_BASS: MoogPatch = {
	cutoff: 180,
	resonance: 0.82,
	envAmount: 3.2,
	adsr: { attack: 0.004, decay: 0.22, sustain: 0.35, release: 0.12 },
	detuneCents: 9,
	sub: 0.35,
	drive: 1.4,
};

/** The envelope as a function of time, 0..1. Release starts when `held` ends. */
export function adsrAt(e: Adsr, t: number, heldFor: number): number {
	if (t < 0) return 0;
	const { attack, decay, sustain, release } = e;
	if (t < attack) return attack === 0 ? 1 : t / attack;
	if (t < attack + decay) {
		const k = (t - attack) / decay;
		return 1 + (sustain - 1) * k;
	}
	if (t < heldFor) return sustain;
	const r = t - heldFor;
	if (r >= release) return 0;
	// linear release from wherever the envelope was when the key came up
	const level = heldFor < attack ? heldFor / Math.max(attack, 1e-9) : sustain;
	return level * (1 - r / release);
}

export type NoteEvent = { note: number; seconds: number };

/**
 * One note through the patch. Two saws, a sub, an ADSR on amplitude, and the same envelope lifting the cutoff -
 * which is what makes the first millisecond bright and the tail dark.
 */
export function renderNote(patch: MoogPatch, note: number, seconds: number, sampleRate: number): Float64Array {
	const total = Math.ceil((seconds + patch.adsr.release) * sampleRate);
	const out = new Float64Array(total);
	const hz = midiToHz(note);
	const detune = 2 ** (patch.detuneCents / 1200);
	const filter = new Ladder({ cutoff: patch.cutoff, resonance: patch.resonance, sampleRate, drive: patch.drive });
	let phaseA = 0;
	let phaseB = 0;
	let phaseSub = 0;

	for (let i = 0; i < total; i++) {
		const t = i / sampleRate;
		const env = adsrAt(patch.adsr, t, seconds);
		// the filter envelope follows the amplitude envelope but keeps a floor, so a released note does not go silent
		// because the filter closed rather than because the amplitude did
		filter.setCutoff(patch.cutoff * 2 ** (patch.envAmount * Math.max(env, 0.02)));

		const sawA = 2 * ((phaseA += hz / sampleRate) % 1) - 1;
		const sawB = 2 * ((phaseB += (hz * detune) / sampleRate) % 1) - 1;
		const sub = Math.sin(2 * Math.PI * (phaseSub += hz / 2 / sampleRate));
		const mixed = (sawA + sawB) * 0.5 + sub * patch.sub;
		out[i] = filter.process(mixed * env);
	}
	return out;
}

/** Notes in sequence, summed into one buffer. A tail keeps the last release from being cut off. */
export function renderBassline(
	patch: MoogPatch,
	notes: NoteEvent[],
	sampleRate: number,
	tail = 0.4,
): { samples: Float64Array; seconds: number } {
	const at: number[] = [];
	let cursor = 0;
	for (const n of notes) {
		at.push(cursor);
		cursor += n.seconds;
	}
	const total = Math.ceil((cursor + tail) * sampleRate);
	const out = new Float64Array(total);
	notes.forEach((n, idx) => {
		const voice = renderNote(patch, n.note, n.seconds, sampleRate);
		const offset = Math.round(at[idx] * sampleRate);
		for (let i = 0; i < voice.length && offset + i < total; i++) out[offset + i] += voice[i];
	});
	return { samples: out, seconds: total / sampleRate };
}

/** dBFS of a peak, for a status line. */
export function dbfs(x: number): string {
	return x <= 0 ? "-inf dBFS" : `${(20 * Math.log10(x)).toFixed(1)} dBFS`;
}

/**
 * The demo: eight sixteenths of a bassline at 120 bpm, rendered to a wav, with the measurements printed. This is the
 * artifact - a file that plays, not a claim that it would.
 */
export function moogDemo(outPath: string): {
	path: string;
	seconds: number;
	peakDb: string;
	rmsDb: string;
	info: ReturnType<typeof wavInfo>;
} {
	const sr = 48000;
	// A minor: A1 A1 C2 A1 E1 G1 A1 C2 - a bassline that shows the sweep on every note
	const notes: NoteEvent[] = [33, 33, 36, 33, 28, 31, 33, 36].map((note) => ({ note, seconds: 0.25 }));
	const { samples, seconds } = renderBassline(FAT_BASS, notes, sr);

	// normalise to -1 dBFS so the file is audible without clipping
	const measured = levels([samples]);
	const gain = measured.peak > 0 ? 10 ** (-1 / 20) / measured.peak : 1;
	const scaled = new Float64Array(samples.length);
	for (let i = 0; i < samples.length; i++) scaled[i] = samples[i] * gain;

	const buf = encodeWav([scaled], sr);
	Bun.write(outPath, buf);
	const info = wavInfo(buf);
	const after = levels([scaled]);
	return {
		path: outPath,
		seconds,
		peakDb: dbfs(after.peak),
		rmsDb: dbfs(after.rms),
		info,
	};
}

if (import.meta.main) {
	const out = process.argv[2] ?? "/tmp/8daw-moog.wav";
	const r = moogDemo(out);
	console.log(`  wrote      ${r.path}`);
	console.log(`  header     ${r.info.channels} ch, ${r.info.sampleRate} Hz, ${r.info.bitsPerSample}-bit, ${r.info.samples} frames`);
	console.log(`  duration   ${r.seconds.toFixed(3)} s (header says ${r.info.seconds.toFixed(3)} s)`);
	console.log(`  peak       ${r.peakDb}`);
	console.log(`  rms        ${r.rmsDb}`);
	console.log(`  ladder     cutoff 180 Hz, resonance ${FAT_BASS.resonance}, env ${FAT_BASS.envAmount} octaves`);
}
