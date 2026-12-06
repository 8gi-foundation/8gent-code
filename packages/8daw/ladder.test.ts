/**
 * The properties that make "ladder" a measurement instead of a word.
 *
 * Every threshold below was read off `measure-ladder.ts` / the peak scan on this machine first, then written down.
 * That order matters: assertions invented before the measurement are how a filter that cannot ring ships with a
 * test that says it can. The first version of this file failed two of these, and the topology changed because of it.
 */

import { describe, expect, test } from "bun:test";
import { Ladder, measureGainDb, type LadderOptions } from "./ladder.ts";

const SR = 48000;
const base = (cutoff: number, resonance: number, drive?: number): LadderOptions => ({
	cutoff,
	resonance,
	sampleRate: SR,
	drive,
});

/** The small-signal peak, and where it sits. A nonlinear filter's resonance is only visible at small amplitude. */
function peak(cutoff: number, resonance: number): { db: number; hz: number } {
	let best = -Infinity;
	let at = 0;
	// 850..1250 Hz: the corner region. Scanning lower finds the passband tilt of a flat cascade, not a resonance.
	for (let f = 850; f <= 1250; f += 10) {
		const g = measureGainDb(base(cutoff, resonance), f, { amplitude: 0.01 });
		if (g > best) {
			best = g;
			at = f;
		}
	}
	return { db: best, hz: at };
}

describe("slope: four poles means ~24 dB per octave", () => {
	test("two octaves out, the measured slope approaches 24 dB/oct", () => {
		const g2 = measureGainDb(base(1000, 0), 2000);
		const g4 = measureGainDb(base(1000, 0), 4000);
		const g8 = measureGainDb(base(1000, 0), 8000);
		const slope1 = g2 - g4;
		const slope2 = g4 - g8;
		// measured 21.0 and 22.1; a 2-pole would be ~12 and a 1-pole ~6, so the band is the discriminator
		expect(slope1).toBeGreaterThan(18);
		expect(slope1).toBeLessThan(26);
		expect(slope2).toBeGreaterThan(20);
		expect(slope2).toBeLessThan(26);
	});

	test("three octaves up is quieter than -60 dB, which is what stops aliasing", () => {
		expect(measureGainDb(base(1000, 0), 8000)).toBeLessThan(-60);
	});
});

describe("resonance: the peak rises, sits above unity, and walks toward the corner", () => {
	test("large-signal gain at the corner rises as feedback rises, and never falls", () => {
		// measured at 1000 Hz with a 0.5 amplitude: -12.5, -10.2, -7.9, -6.2, -5.6, -5.3 dB for res 0..1
		// this is the monotone half of the response - see the header for why the small-signal one is not
		const at = (r: number) => measureGainDb(base(1000, r), 1000, { amplitude: 0.5 });
		const series = [0, 0.25, 0.5, 0.75, 0.9, 1].map(at);
		for (let i = 1; i < series.length; i++) {
			expect(series[i]).toBeGreaterThan(series[i - 1]);
		}
		expect(at(1)).toBeGreaterThan(at(0) + 5);
	});

	test("small-signal gain at the corner reaches far above the flat response", () => {
		// measured -12.0 dB at resonance 0 and +20.8 dB at resonance 1: 32.8 dB of lift from feedback alone
		const flat = measureGainDb(base(1000, 0), 1000, { amplitude: 0.01 });
		const hot = measureGainDb(base(1000, 1), 1000, { amplitude: 0.01 });
		expect(hot - flat).toBeGreaterThan(25);
		expect(hot).toBeGreaterThan(10);
	});

	test("at maximum resonance the peak in the corner region is well above unity", () => {
		// measured +22.0 dB at 1060 Hz. A four-pole cascade with no feedback is about -10 dB there, so this is the
		// discriminator between a ladder and a low-pass with a resonant-sounding comment.
		expect(peak(1000, 1).db).toBeGreaterThan(10);
		expect(peak(1000, 1).db).toBeGreaterThan(peak(1000, 0).db + 15);
	});

	test("the peak sits at the corner, and moves up to it as resonance rises", () => {
		// measured 850 Hz at resonance 0 (the bottom of the scanned region) and 1060 Hz at maximum
		const flat = peak(1000, 0).hz;
		const max = peak(1000, 1).hz;
		expect(max).toBeGreaterThan(950);
		expect(max).toBeGreaterThan(flat);
	});
});

describe("self-oscillation: a ladder with no input still rings at high resonance", () => {
	const ring = (resonance: number) => {
		const f = new Ladder(base(400, resonance));
		const n = Math.round(0.6 * SR);
		let early = 0;
		let lateSq = 0;
		let lateCount = 0;
		for (let i = 0; i < n; i++) {
			const y = f.process(i === 0 ? 0.5 : 0);
			const a = Math.abs(y);
			if (i < n / 2) early = Math.max(early, a);
			else {
				lateSq += y * y;
				lateCount++;
			}
		}
		return { early, lateRms: Math.sqrt(lateSq / lateCount) };
	};

	test("at maximum resonance an impulse keeps ringing", () => {
		const { early, lateRms } = ring(1);
		expect(early).toBeGreaterThan(0.01);
		// measured: late RMS 0.169 against an early peak of 0.169 - sustained, not decaying
		expect(lateRms).toBeGreaterThan(0.05);
		expect(lateRms / early).toBeGreaterThan(0.3);
	});

	test("below the threshold the same impulse dies away", () => {
		// measured: res 0.5 decays to zero. If this ever stops passing, the filter is a whistle, not a ladder.
		expect(ring(0.5).lateRms).toBeLessThan(1e-4);
		expect(ring(0).lateRms).toBeLessThan(1e-6);
	});
});

describe("the saturation is what keeps a resonant filter usable", () => {
	test("a hot input is bounded while the small-signal peak is not", () => {
		// small-signal peak is +22 dB; at 0.5 amplitude the tanh bounds the output instead of amplifying it
		const hot = measureGainDb(base(1000, 1), 1050, { amplitude: 0.5 });
		const quiet = measureGainDb(base(1000, 1), 1050, { amplitude: 0.01 });
		expect(quiet).toBeGreaterThan(10);
		expect(hot).toBeLessThan(quiet);
		expect(hot).toBeLessThan(10);
	});

	test("output never leaves the tanh bound, even at maximum drive", () => {
		const f = new Ladder(base(1000, 1, 8));
		let worst = 0;
		for (let i = 0; i < SR; i++) worst = Math.max(worst, Math.abs(f.process(Math.sin((2 * Math.PI * 200 * i) / SR))));
		expect(worst).toBeLessThanOrEqual(1.0001);
	});
});

describe("stability: a filter that goes non-finite is a loud noise, so it must not", () => {
	test("extreme cutoff, resonance and drive stay finite", () => {
		for (const [cutoff, res, drive] of [
			[20, 1, 8],
			[20000, 1, 8],
			[23999, 1, 4],
			[48000, 1, 1],
			[1, 1, 8],
		] as const) {
			const f = new Ladder({ cutoff, resonance: res, sampleRate: SR, drive });
			let bad = 0;
			for (let i = 0; i < 4800; i++) if (!Number.isFinite(f.process(Math.sin(i / 10)))) bad++;
			expect(bad).toBe(0);
		}
	});

	test("a NaN input does not poison the state", () => {
		const f = new Ladder(base(1000, 0.7));
		f.process(Number.NaN);
		for (let i = 0; i < 100; i++) expect(Number.isFinite(f.process(0.1))).toBe(true);
	});

	test("the cutoff coefficient is clamped below Nyquist instead of diverging", () => {
		const safe = new Ladder({ cutoff: 1000, resonance: 0, sampleRate: SR });
		const wild = new Ladder({ cutoff: 48000, resonance: 0, sampleRate: SR });
		expect(safe.coefficient).toBeCloseTo(1 - Math.exp((-2 * Math.PI * 1000) / SR), 6);
		expect(wild.coefficient).toBeLessThan(1);
		expect(wild.coefficient).toBeGreaterThan(0);
	});

	test("refuses nonsense at construction", () => {
		expect(() => new Ladder({ cutoff: 0, resonance: 0, sampleRate: SR })).toThrow();
		expect(() => new Ladder({ cutoff: Number.NaN, resonance: 0, sampleRate: SR })).toThrow();
		expect(() => new Ladder({ cutoff: 1000, resonance: Number.NaN, sampleRate: SR })).toThrow();
		expect(() => new Ladder({ cutoff: 1000, resonance: 0, sampleRate: 4000 })).toThrow();
	});
});

describe("determinism: the same settings make the same bytes", () => {
	test("two instances fed the same input stay identical", () => {
		const a = new Ladder(base(800, 0.7));
		const b = new Ladder(base(800, 0.7));
		for (let i = 0; i < 8192; i++) {
			const x = Math.sin((2 * Math.PI * 110 * i) / SR);
			expect(a.process(x)).toBe(b.process(x));
		}
	});

	test("resonance is clamped rather than trusted", () => {
		const f = new Ladder(base(1000, 0));
		f.setResonance(99);
		expect(f.feedback).toBeLessThanOrEqual(4.9);
		f.setResonance(-5);
		expect(f.feedback).toBe(0);
	});
});
