/**
 * I cannot hear the file, so measure what the patch claims: the filter MOVES within each note.
 *
 * A ladder with an envelope should start bright and end dark. Goertzel energy at three fixed frequencies, in a window
 * at the attack and another near the tail of the same note, is enough to show it - and a bypassed filter, or a cutoff
 * set once, would show a flat ratio instead.
 */
import { levels } from "../audio/wav.ts";
import { FAT_BASS, renderNote, renderBassline } from "./moog.ts";
import { Ladder } from "./ladder.ts";

const SR = 48000;

/** Energy at one frequency over a window, by Goertzel. Cheap and enough for a ratio. */
function goertzel(x: Float64Array, from: number, len: number, hz: number): number {
	const k = (2 * Math.PI * hz) / SR;
	const coeff = 2 * Math.cos(k);
	let s0 = 0;
	let s1 = 0;
	let s2 = 0;
	const end = Math.min(x.length, from + len);
	for (let i = from; i < end; i++) {
		s0 = x[i] + coeff * s1 - s2;
		s2 = s1;
		s1 = s0;
	}
	return Math.sqrt(Math.max(0, s1 * s1 + s2 * s2 - coeff * s1 * s2)) / Math.max(1, end - from);
}

function db(x: number): string {
	return x <= 0 ? "-inf" : (20 * Math.log10(x)).toFixed(1);
}

const note = renderNote(FAT_BASS, 33, 0.6, SR);
const win = Math.round(0.02 * SR);
const attackAt = Math.round(0.005 * SR);
const tailAt = Math.round(0.5 * SR);

console.log("=== does the filter move within one note? (A1, cutoff 180 Hz swept 3.2 octaves)");
console.log("  freq    attack    tail    change");
for (const hz of [220, 440, 880, 1760, 3520]) {
	const a = goertzel(note, attackAt, win, hz);
	const t = goertzel(note, tailAt, win, hz);
	console.log(
		`  ${String(hz).padStart(5)}  ${db(a).padStart(7)}  ${db(t).padStart(7)}  ${(db(t) === "-inf" ? "n/a" : (20 * Math.log10(t / a)).toFixed(1)).padStart(7)} dB`,
	);
}

console.log("\n=== the same note with resonance 0.82 vs 0.05 (resonance should lift the corner)");
for (const r of [0.05, 0.82]) {
	const n = renderNote({ ...FAT_BASS, resonance: r }, 33, 0.6, SR);
	const low = goertzel(n, attackAt, win, 220);
	const mid = goertzel(n, attackAt, win, 660);
	console.log(`  res ${r.toFixed(2)}   220 Hz ${db(low).padStart(6)} dB   660 Hz ${db(mid).padStart(6)}   ratio ${(db(mid) === "-inf" ? "-inf" : (20 * Math.log10(mid / low)).toFixed(1))} dB`);
}

console.log("\n=== bypassed: the same saws with no filter at all, for comparison");
{
	const hz = 440 * 2 ** ((33 - 69) / 12);
	let pa = 0;
	let pb = 0;
	const n = Math.round((0.6 + 0.12) * SR);
	const raw = new Float64Array(n);
	const detune = 2 ** (9 / 1200);
	for (let i = 0; i < n; i++) {
		const a = 2 * ((pa += hz / SR) % 1) - 1;
		const b = 2 * ((pb += (hz * detune) / SR) % 1) - 1;
		raw[i] = (a + b) * 0.5;
	}
	for (const f of [220, 880, 3520]) {
		const a = goertzel(raw, attackAt, win, f);
		console.log(`  unfiltered ${String(f).padStart(5)} Hz  ${db(a).padStart(7)} dB`);
	}
}

console.log("\n=== the demo file again, with its own measurements");
{
	const r = renderBassline(FAT_BASS, [33, 33, 36, 33, 28, 31, 33, 36].map((note) => ({ note, seconds: 0.25 })), SR);
	const l = levels([r.samples]);
	console.log(`  seconds ${r.seconds.toFixed(3)}  peak ${db(l.peak)}  rms ${db(l.rms)}  silence ${l.peak === 0 ? "YES - defect" : "no"}`);
}
