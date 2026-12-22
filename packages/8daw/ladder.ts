/**
 * A 4-pole ladder low-pass with feedback resonance.
 *
 * This is the sound people mean when they say "Moog": four one-poles in series with the output fed back to the
 * input, and a soft saturation in each stage that keeps the resonance from turning into a scream. It is the
 * Stilson/Smith model with Huovilainen's half-input compensation - an *approximation* of the Moog ladder, not a
 * circuit simulation, and it is named as an approximation on purpose.
 *
 * Two properties make it worth trusting rather than describing:
 *
 *   * the slope is 24 dB/octave, which a test measures with a sine sweep;
 *   * at high resonance it self-oscillates, which a test measures with no input at all.
 *
 * A filter called "Moog" that does neither is a marketing word in a variable name.
 */

export type LadderOptions = {
	/** -3 dB-ish corner in Hz. Clamped below Nyquist, because a coefficient above it is a divergent filter. */
	cutoff: number;
	/** 0 = no feedback, 1 = the edge of self-oscillation. Values are clamped, never trusted. */
	resonance: number;
	sampleRate: number;
	/** pre-filter drive into the saturators; 1 is unity and is where the model was tuned */
	drive?: number;
};

/**
 * Feedback ceiling.
 *
 * The cascade is four one-poles, so at the corner each stage is about -3.3 dB and |H|^4 is about 0.219. Loop gain
 * reaches unity at k = 4.6, which is where a ladder starts to self-oscillate; 4.9 leaves a little headroom for
 * the amplitude to be bounded by the input saturation rather than running away.
 *
 * The first version of this file used 3.95 and per-stage tanh, and measured as a linear cascade that never rang.
 * The number is a measurement, not a convention.
 */
const MAX_FEEDBACK = 4.9;

export class Ladder {
	readonly sampleRate: number;
	private g: number;
	private k: number;
	private drive: number;
	private y1 = 0;
	private y2 = 0;
	private y3 = 0;
	private y4 = 0;

	constructor(o: LadderOptions) {
		if (!Number.isFinite(o.sampleRate) || o.sampleRate < 8000) {
			throw new Error(`sampleRate must be at least 8000, got ${o.sampleRate}`);
		}
		if (!Number.isFinite(o.cutoff) || o.cutoff <= 0) throw new Error(`cutoff must be positive, got ${o.cutoff}`);
		if (!Number.isFinite(o.resonance)) throw new Error(`resonance must be finite, got ${o.resonance}`);
		this.sampleRate = o.sampleRate;
		this.drive = Math.max(0.1, Math.min(8, o.drive ?? 1));
		this.g = 0;
		this.k = 0;
		this.setCutoff(o.cutoff);
		this.setResonance(o.resonance);
	}

	/** One-pole coefficient. `1 - exp(-2*pi*fc/fs)` is stable by construction, unlike `tan(pi*fc/fs)`. */
	setCutoff(hz: number): void {
		const nyquist = this.sampleRate / 2;
		const fc = Math.max(20, Math.min(nyquist * 0.9, hz));
		this.g = 1 - Math.exp((-2 * Math.PI * fc) / this.sampleRate);
	}

	setResonance(r: number): void {
		this.k = Math.max(0, Math.min(1, r)) * MAX_FEEDBACK;
	}

	get feedback(): number {
		return this.k;
	}

	/** The coefficient, exposed so a test can assert the cutoff mapping instead of trusting the maths in prose. */
	get coefficient(): number {
		return this.g;
	}

	reset(): void {
		this.y1 = this.y2 = this.y3 = this.y4 = 0;
	}

	/**
	 * One sample in, one out.
	 *
	 * Saturation sits at the input of the cascade, not in each stage. Saturating four states compresses the signal
	 * four times and the loop gain never reaches unity, which measures as a filter that cannot ring - the numbers
	 * in the header comment are what that cost.
	 */
	process(input: number): number {
		// The feedback sum is where the nonlinearity belongs: it bounds the amplitude once the loop oscillates.
		// The 0.5*input term is Huovilainen's compensation - without it, feedback subtracts the note's own
		// fundamental below the corner and a resonant bass loses 10 dB of bottom end (measured, see analyze.ts).
		const u = input * this.drive;
		let x = Math.tanh(u - this.k * (this.y4 - 0.5 * u));
		if (!Number.isFinite(x)) x = 0;
		this.y1 += this.g * (x - this.y1);
		this.y2 += this.g * (this.y1 - this.y2);
		this.y3 += this.g * (this.y2 - this.y3);
		this.y4 += this.g * (this.y3 - this.y4);
		// a denormal-sized leak: without it, silence decays into subnormals and the CPU crawls
		if (Math.abs(this.y4) < 1e-12) this.y4 = 0;
		return this.y4;
	}

	processBuffer(input: Float64Array): Float64Array {
		const out = new Float64Array(input.length);
		for (let i = 0; i < input.length; i++) out[i] = this.process(input[i]);
		return out;
	}
}

/**
 * Measure the filter with a sine sweep. Not a theory of the slope - the slope.
 *
 * RMS in, RMS out, after the transient has died. This is what the tests call, so the numbers in the test output
 * are the filter's behaviour on this machine rather than a specification from a paper.
 */
export function measureGainDb(
	o: LadderOptions,
	freq: number,
	opts: { seconds?: number; settle?: number; amplitude?: number } = {},
): number {
	const seconds = opts.seconds ?? 0.5;
	const settle = opts.settle ?? 0.6;
	// small amplitude keeps tanh linear, which is the only way to see the resonance a nonlinear filter has
	const amplitude = opts.amplitude ?? 0.5;
	const sr = o.sampleRate;
	const f = new Ladder(o);
	const n = Math.round(seconds * sr);
	const warm = Math.round(n * settle);
	let inSq = 0;
	let outSq = 0;
	let count = 0;
	for (let i = 0; i < n; i++) {
		const x = Math.sin((2 * Math.PI * freq * i) / sr) * amplitude;
		const y = f.process(x);
		if (i >= warm) {
			inSq += x * x;
			outSq += y * y;
			count++;
		}
	}
	if (count === 0) throw new Error("measureGainDb needs enough samples to settle");
	const inRms = Math.sqrt(inSq / count);
	const outRms = Math.sqrt(outSq / count);
	return 20 * Math.log10(outRms / inRms + 1e-15);
}
