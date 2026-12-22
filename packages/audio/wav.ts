/**
 * One WAV encoder for the repo.
 *
 * It already existed inline in `packages/film-craft/bed.ts` - correct, but buried in a 368-line generator where
 * nothing else could use it. A second copy in a DAW would be the third instrument answering one question, which
 * is the exact defect this session keeps finding. So it is extracted here, unchanged in behaviour, and both
 * callers use it.
 *
 * 16-bit PCM. `wavInfo` reads the header back, so a test can prove the writer agrees with itself instead of
 * trusting the numbers it just wrote.
 */

export type Channels = Float64Array[];

export type WavInfo = {
	/** "RIFF" magic, then "WAVE" - a file that says RIFF but not WAVE is not a wav. */
	riff: string;
	wave: string;
	format: number;
	channels: number;
	sampleRate: number;
	bitsPerSample: number;
	/** frames (samples per channel), not bytes */
	samples: number;
	seconds: number;
	/** the two size fields, so a caller can check they agree with the data length */
	riffSize: number;
	dataSize: number;
};

const HEADER_BYTES = 44;

/**
 * Quantise and wrap interleaved 16-bit PCM.
 *
 * `gain` is applied before clamping, so a caller that has normalised its own mix can pass 1 and one that has not
 * can pass a peak-dependent value. Clamping happens after rounding: rounding an out-of-range value then clamping
 * is the same result, but doing it in the other order would let 32767.6 wrap to -32768.
 */
export function encodeWav(channels: Channels, sampleRate: number, gain = 1): Buffer {
	if (channels.length === 0) throw new Error("encodeWav needs at least one channel");
	if (!Number.isInteger(sampleRate) || sampleRate < 8000 || sampleRate > 192000) {
		throw new Error(`sampleRate must be an integer between 8000 and 192000, got ${sampleRate}`);
	}
	const n = channels[0].length;
	for (const ch of channels) {
		if (ch.length !== n) throw new Error("every channel must have the same number of frames");
	}
	if (n === 0) throw new Error("encodeWav needs at least one frame");
	if (!(gain > 0)) throw new Error(`gain must be positive, got ${gain}`);

	const bps = 2 * channels.length;
	const buf = Buffer.alloc(HEADER_BYTES + n * bps);
	buf.write("RIFF", 0, "ascii");
	buf.writeUInt32LE(36 + n * bps, 4);
	buf.write("WAVEfmt ", 8, "ascii");
	buf.writeUInt32LE(16, 16);
	buf.writeUInt16LE(1, 20); // PCM
	buf.writeUInt16LE(channels.length, 22);
	buf.writeUInt32LE(sampleRate, 24);
	buf.writeUInt32LE(sampleRate * bps, 28);
	buf.writeUInt16LE(bps, 32);
	buf.writeUInt16LE(16, 34);
	buf.write("data", 36, "ascii");
	buf.writeUInt32LE(n * bps, 40);

	let o = HEADER_BYTES;
	for (let i = 0; i < n; i++) {
		for (const ch of channels) {
			const v = Math.round(ch[i] * gain * 32767);
			buf.writeInt16LE(Math.max(-32768, Math.min(32767, v)), o);
			o += 2;
		}
	}
	return buf;
}

/**
 * Parse the 44-byte header. Refuses anything that is not a 16-bit PCM wav with a data chunk that fits, because a
 * header read leniently is a header that will happily describe a file that does not exist.
 */
export function wavInfo(buf: Buffer): WavInfo {
	if (buf.length < HEADER_BYTES) throw new Error(`too short for a wav header: ${buf.length} bytes`);
	const riff = buf.toString("ascii", 0, 4);
	const wave = buf.toString("ascii", 8, 12);
	if (riff !== "RIFF") throw new Error(`not a RIFF file: magic was ${JSON.stringify(riff)}`);
	if (wave !== "WAVE") throw new Error(`RIFF but not WAVE: ${JSON.stringify(wave)}`);
	if (buf.toString("ascii", 12, 16) !== "fmt ") throw new Error("missing fmt chunk");
	if (buf.toString("ascii", 36, 40) !== "data") throw new Error("missing data chunk at the canonical offset");

	const format = buf.readUInt16LE(20);
	const channels = buf.readUInt16LE(22);
	const sampleRate = buf.readUInt32LE(24);
	const bitsPerSample = buf.readUInt16LE(34);
	const riffSize = buf.readUInt32LE(4);
	const dataSize = buf.readUInt32LE(40);

	if (format !== 1) throw new Error(`only PCM is supported, got format ${format}`);
	if (channels < 1 || channels > 8) throw new Error(`implausible channel count: ${channels}`);
	if (bitsPerSample !== 16) throw new Error(`only 16-bit is supported, got ${bitsPerSample}`);
	const frameBytes = channels * (bitsPerSample / 8);
	if (dataSize % frameBytes !== 0) throw new Error(`data size ${dataSize} is not a whole number of frames`);
	if (HEADER_BYTES + dataSize > buf.length) {
		throw new Error(`header claims ${HEADER_BYTES + dataSize} bytes but the buffer is ${buf.length}`);
	}
	if (riffSize !== 36 + dataSize) throw new Error(`RIFF size ${riffSize} disagrees with data size ${dataSize}`);

	const samples = dataSize / frameBytes;
	return {
		riff,
		wave,
		format,
		channels,
		sampleRate,
		bitsPerSample,
		samples,
		seconds: samples / sampleRate,
		riffSize,
		dataSize,
	};
}

/**
 * RMS and peak of a set of channels, in linear units. The DAW reports these instead of "sounds good", and a test
 * uses them to prove a silent pattern stays silent rather than merely small.
 */
export function levels(channels: Channels): { rms: number; peak: number } {
	let sq = 0;
	let peak = 0;
	let count = 0;
	for (const ch of channels) {
		for (let i = 0; i < ch.length; i++) {
			const v = ch[i];
			sq += v * v;
			const a = Math.abs(v);
			if (a > peak) peak = a;
			count++;
		}
	}
	return { rms: count === 0 ? 0 : Math.sqrt(sq / count), peak };
}
