/**
 * Measure the ladder before asserting anything about it. Prints the numbers the tests will then encode.
 * Run: bun packages/8daw/measure-ladder.ts
 */
import { Ladder, measureGainDb, type LadderOptions } from "./ladder.ts";

const SR = 48000;

function row(label: string, v: string): void {
	console.log(`  ${label.padEnd(34)} ${v}`);
}

const base = (cutoff: number, resonance: number): LadderOptions => ({ cutoff, resonance, sampleRate: SR });

console.log("=== slope: cutoff 1000 Hz, no resonance (a 4-pole should lose ~24 dB per octave)");
const dB = (f: number) => measureGainDb(base(1000, 0), f).toFixed(1).padStart(7);
for (const f of [125, 250, 500, 1000, 2000, 4000, 8000]) {
	row(`${f} Hz`, `${dB(f)} dB`);
}
const at1k = measureGainDb(base(1000, 0), 1000);
const at2k = measureGainDb(base(1000, 0), 2000);
const at4k = measureGainDb(base(1000, 0), 4000);
row("slope 1k->2k", `${(at1k - at2k).toFixed(1)} dB/oct`);
row("slope 2k->4k", `${(at2k - at4k).toFixed(1)} dB/oct`);
row("slope 4k->8k", `${(at4k - measureGainDb(base(1000, 0), 8000)).toFixed(1)} dB/oct`);

console.log("\n=== resonance: gain AT cutoff as feedback rises");
for (const r of [0, 0.25, 0.5, 0.75, 0.9, 1]) {
	const g = measureGainDb(base(1000, r), 1000);
	const far = measureGainDb(base(1000, r), 4000);
	row(`resonance ${r.toFixed(2)}`, `at 1k ${g.toFixed(1).padStart(6)} dB   at 4k ${far.toFixed(1).padStart(6)} dB`);
}

console.log("\n=== self-oscillation: no input, one impulse, does it ring?");
for (const r of [0, 0.5, 0.9, 0.99, 1]) {
	const f = new Ladder(base(400, r));
	const n = Math.round(0.6 * SR);
	let peakEarly = 0;
	let peakLate = 0;
	for (let i = 0; i < n; i++) {
		const x = i === 0 ? 0.5 : 0;
		const y = f.process(x);
		const a = Math.abs(y);
		if (i < n / 2) peakEarly = Math.max(peakEarly, a);
		else peakLate = Math.max(peakLate, a);
	}
	row(
		`resonance ${r.toFixed(2)}`,
		`early peak ${peakEarly.toFixed(4)}  late peak ${peakLate.toFixed(4)}  ${peakLate > 1e-4 ? "RINGS" : "dies"}`,
	);
}

console.log("\n=== stability: extreme settings must stay finite");
for (const [cutoff, r] of [
	[20, 1],
	[20000, 1],
	[23999, 1],
	[48000, 1],
	[1000, 1],
] as const) {
	const f = new Ladder({ cutoff, resonance: r, sampleRate: SR, drive: 8 });
	let bad = 0;
	let peak = 0;
	for (let i = 0; i < SR; i++) {
		const y = f.process(Math.sin((2 * Math.PI * 220 * i) / SR));
		if (!Number.isFinite(y)) bad++;
		peak = Math.max(peak, Math.abs(y));
	}
	row(`cutoff ${cutoff} res ${r}`, `non-finite ${bad}  peak ${peak.toFixed(3)}`);
}

console.log("\n=== determinism: two identical runs must be identical");
{
	const a = new Ladder(base(800, 0.7));
	const b = new Ladder(base(800, 0.7));
	let same = true;
	for (let i = 0; i < 4800; i++) {
		const x = Math.sin((2 * Math.PI * 110 * i) / SR);
		if (a.process(x) !== b.process(x)) same = false;
	}
	row("8192 samples, two instances", same ? "identical" : "DIVERGED");
}
