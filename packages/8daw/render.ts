/**
 * Pattern -> audio. Pure, deterministic, and measured.
 *
 * The renderer reports RMS and peak because "it sounds fine" is not a measurement, and because a test needs to
 * tell silence from a quiet mix. Normalisation happens once at the end, so a pattern with one hit and a pattern
 * with sixteen are both audible instead of the second one clipping.
 */

import { levels, type Channels } from "../audio/wav.ts";
import { stepSeconds, totalSteps, validatePattern, type Pattern } from "./pattern.ts";
import { panGains, PAN, renderHit } from "./voices.ts";

export type RenderOptions = {
	sampleRate?: number;
	/** seconds of ring-out after the last step, so a crash at the end is not cut off */
	tail?: number;
	/** target peak in dBFS; -1 leaves headroom for a player's own limiter */
	peakDb?: number;
};

export type RenderResult = {
	channels: Channels;
	sampleRate: number;
	seconds: number;
	rms: number;
	peak: number;
	/** peak after normalisation, in dBFS - what the file will actually contain */
	peakDb: number;
	steps: number;
};

/** Per-voice mix level. The kick is the loudest thing in a beat, and a hat at the same level is a mistake. */
const GAIN: Record<string, number> = { kick: 1, snare: 0.8, hat: 0.45, bass: 0.55, pluck: 0.4 };

export function renderPattern(p: Pattern, o: RenderOptions = {}): RenderResult {
	const problems = validatePattern(p);
	if (problems.length > 0) throw new Error(`cannot render: ${problems.join("; ")}`);

	const sampleRate = o.sampleRate ?? 48000;
	const tail = o.tail ?? 0.5;
	const peakDb = o.peakDb ?? -1;
	const steps = totalSteps(p);
	const stepSec = stepSeconds(p);
	const n = Math.round((steps * stepSec + tail) * sampleRate);
	if (n <= 0) throw new Error(`pattern renders to ${n} frames`);

	const left = new Float64Array(n);
	const right = new Float64Array(n);
	const stepOffset = Math.round(stepSec * sampleRate);

	for (const track of p.tracks) {
		const gain = GAIN[track.voice] ?? 0.5;
		const [gl, gr] = panGains(PAN[track.voice] ?? 0);
		const hit = renderHit(track.voice, sampleRate, track.note);
		for (let s = 0; s < steps; s++) {
			if (!track.steps[s]) continue;
			const at = s * stepOffset;
			for (let i = 0; i < hit.length; i++) {
				const j = at + i;
				if (j >= n) break;
				left[j] += hit[i] * gain * gl;
				right[j] += hit[i] * gain * gr;
			}
		}
	}

	// normalise to the target peak, then a gentle tanh so inter-sample overs do not hard-clip
	const raw = levels([left, right]);
	const target = 10 ** (peakDb / 20);
	const scale = raw.peak > 0 ? target / raw.peak : 1;
	for (let i = 0; i < n; i++) {
		left[i] = Math.tanh(left[i] * scale * 1.02);
		right[i] = Math.tanh(right[i] * scale * 1.02);
	}

	const out = levels([left, right]);
	return {
		channels: [left, right],
		sampleRate,
		seconds: n / sampleRate,
		rms: out.rms,
		peak: out.peak,
		peakDb: 20 * Math.log10(out.peak + 1e-12),
		steps,
	};
}

/** dB with one decimal, for a status line. Silence is reported as -inf, not as 0.0. */
export function db(x: number): string {
	if (x <= 0) return "-inf dB";
	return `${(20 * Math.log10(x)).toFixed(1)} dB`;
}
