/**
 * Voices, synthesised from arithmetic. No samples, no downloads, no library.
 *
 * Every voice is a pure function of (voice, sampleRate, note) - the same call always makes the same bytes. That is
 * what lets a test assert the output instead of describing it, and what lets a rendered pattern be committed and
 * diffed. The noise is a seeded generator for the same reason: an unseeded snare would make every render unique
 * and every test flaky.
 */

import { midiToHz, type Voice } from "./pattern.ts";

/** Equal-power pan, -1 hard left to +1 hard right. Returns per-channel gain. */
export function panGains(pan: number): [number, number] {
	const p = Math.max(-1, Math.min(1, pan));
	const angle = ((p + 1) / 2) * (Math.PI / 2);
	return [Math.cos(angle), Math.sin(angle)];
}

/** The stereo position each voice sits at. A kit spread across the field sounds like a kit; everything centred
 *  sounds like a phone speaker. */
export const PAN: Record<Voice, number> = {
	kick: 0,
	snare: 0.12,
	hat: 0.3,
	bass: -0.05,
	pluck: 0.35,
};

/** mulberry32: 32 bits of state, deterministic, good enough for noise and auditable in one line. */
function noiseGen(seed: number): () => number {
	let a = seed >>> 0;
	return () => {
		a = (a + 0x6d2b79f5) >>> 0;
		let t = a;
		t = Math.imul(t ^ (t >>> 15), t | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return (((t ^ (t >>> 14)) >>> 0) / 4294967296) * 2 - 1;
	};
}

/** One-pole high-pass, the cheapest way to make noise sound like a hat rather than like static. */
function highPassed(gen: () => number, n: number, sr: number, hz: number): Float64Array {
	const out = new Float64Array(n);
	const rc = 1 / (2 * Math.PI * hz);
	const dt = 1 / sr;
	const a = rc / (rc + dt);
	let prevIn = 0;
	let prevOut = 0;
	for (let i = 0; i < n; i++) {
		const x = gen();
		const y = a * (prevOut + x - prevIn);
		out[i] = y;
		prevIn = x;
		prevOut = y;
	}
	return out;
}

const DURATION: Record<Voice, number> = {
	kick: 0.4,
	snare: 0.26,
	hat: 0.09,
	bass: 0.32,
	pluck: 0.4,
};

/**
 * Render one hit. `seconds` is taken from the voice's own decay so a caller cannot ask for a 40 ms kick and then
 * wonder why it has no body.
 */
export function renderHit(voice: Voice, sampleRate: number, note = 60): Float64Array {
	if (!Number.isFinite(sampleRate) || sampleRate < 8000) {
		throw new Error(`sampleRate must be at least 8000, got ${sampleRate}`);
	}
	const dur = DURATION[voice];
	if (dur === undefined) throw new Error(`unknown voice ${JSON.stringify(voice)}`);
	const n = Math.max(1, Math.round(dur * sampleRate));
	const out = new Float64Array(n);
	const hz = midiToHz(note);

	if (voice === "kick") {
		// pitch envelope: 150 Hz down to 45 Hz in 35 ms, integrated for phase continuity
		const noise = noiseGen(0x8d4e);
		let phase = 0;
		for (let i = 0; i < n; i++) {
			const t = i / sampleRate;
			const f = 45 + 105 * Math.exp(-t / 0.035);
			phase += (2 * Math.PI * f) / sampleRate;
			const amp = Math.exp(-t / 0.11) * Math.min(1, t / 0.002);
			const click = t < 0.004 ? noise() * 0.25 * (1 - t / 0.004) : 0;
			out[i] = Math.sin(phase) * amp + click;
		}
		return out;
	}

	if (voice === "snare") {
		const noise = noiseGen(0x51a2);
		const body = highPassed(noise, n, sampleRate, 1200);
		for (let i = 0; i < n; i++) {
			const t = i / sampleRate;
			const amp = Math.exp(-t / 0.075);
			const tone = Math.sin(2 * Math.PI * 185 * t) * Math.exp(-t / 0.04) * 0.35;
			out[i] = (body[i] * 0.85 + tone) * amp;
		}
		return out;
	}

	if (voice === "hat") {
		const noise = noiseGen(0x2f19);
		const air = highPassed(noise, n, sampleRate, 6000);
		for (let i = 0; i < n; i++) {
			const t = i / sampleRate;
			out[i] = air[i] * Math.exp(-t / 0.018);
		}
		return out;
	}

	if (voice === "bass") {
		// saw with a soft attack, then a one-pole low-pass so it sits under the kick instead of fighting it
		let lp = 0;
		const rc = 1 / (2 * Math.PI * Math.min(1200, hz * 8));
		const a = rc / (rc + 1 / sampleRate);
		for (let i = 0; i < n; i++) {
			const t = i / sampleRate;
			const saw = 2 * ((t * hz) % 1) - 1;
			lp = a * lp + (1 - a) * saw;
			const amp = Math.min(1, t / 0.006) * Math.exp(-t / 0.2);
			out[i] = lp * amp * 0.9;
		}
		return out;
	}

	// pluck: odd harmonics with faster decay on the upper ones, which is what makes it read as plucked
	for (let i = 0; i < n; i++) {
		const t = i / sampleRate;
		let v = 0;
		for (let h = 1; h <= 7; h += 2) {
			v += (Math.sin(2 * Math.PI * hz * h * t) / (h * h)) * Math.exp(-t / (0.14 / h));
		}
		out[i] = v * Math.min(1, t / 0.002) * Math.exp(-t / 0.3);
	}
	return out;
}

export function hitSeconds(voice: Voice): number {
	const d = DURATION[voice];
	if (d === undefined) throw new Error(`unknown voice ${JSON.stringify(voice)}`);
	return d;
}
