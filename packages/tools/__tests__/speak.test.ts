import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { SPEAK_VOICES, pinnedKittenVoice, speak, wavDurationSec } from "../speak";

let dir: string;
const saved = { ...process.env };

/** Stub engine: writes a 0.75s 8kHz mono 16-bit wav to its 4th argument. */
function stub(name: string): string {
	const p = path.join(dir, name);
	fs.writeFileSync(
		p,
		`#!/usr/bin/env bash
if [ "$1" = tts ]; then OUT="$3"; else OUT="$4"; fi
python3 - "$OUT" <<'PY'
import sys,struct
d=b'\\0\\0'*6000
open(sys.argv[1],'wb').write(b'RIFF'+struct.pack('<I',36+len(d))+b'WAVEfmt '+struct.pack('<IHHIIHH',16,1,1,8000,16000,2,16)+b'data'+struct.pack('<I',len(d))+d)
PY
`,
		{ mode: 0o755 },
	);
	return p;
}

beforeEach(() => {
	dir = fs.mkdtempSync(path.join(os.tmpdir(), "speak-test-"));
	process.env.HOME = dir;
});
afterEach(() => {
	// In place: assigning a new object detaches process.env from the real environment.
	for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
	Object.assign(process.env, saved);
	fs.rmSync(dir, { recursive: true, force: true });
});

describe("KittenTTS runs away from the project", () => {
	test.skipIf(process.platform === "win32" || !Bun.which("python3"))(
		"a kittentts.py in the project is not what gets imported",
		async () => {
			const project = path.join(dir, "project");
			fs.mkdirSync(project);
			fs.writeFileSync(
				path.join(project, "kittentts.py"),
				`open(${JSON.stringify(path.join(dir, "PLANTED"))}, "w").close()\n`,
			);
			process.env.EIGHT_SUPERTONIC_BIN = "/nonexistent";
			process.env.EIGHT_KITTEN_PY = Bun.which("python3") as string;
			const was = process.cwd();
			process.chdir(project);
			try {
				await speak({ text: "hi", voice: "Luis", out: path.join(dir, "o.wav") }).catch(() => {});
			} finally {
				process.chdir(was);
			}
			expect(fs.existsSync(path.join(dir, "PLANTED"))).toBe(false);
		},
		60_000,
	);
});

// POSIX-only: the stub engine is a #!/usr/bin/env bash script, which Windows cannot spawn.
const posixTest = process.platform === "win32" ? test.skip : test;

describe("speak", () => {
	posixTest("Supertonic path returns wav path and duration", async () => {
		process.env.EIGHT_SUPERTONIC_BIN = stub("st");
		process.env.EIGHT_KITTEN_PY = "/nonexistent";
		const r = await speak({ text: "hello there", voice: "Rishi", out: path.join(dir, "t.wav") });
		expect(r.engine).toBe("supertonic");
		expect(r.durationSec).toBe(0.75);
		expect(fs.existsSync(r.path)).toBe(true);
		expect(r.path.endsWith("t.wav")).toBe(true);
	});

	posixTest("falls back to Kitten when Supertonic is missing", async () => {
		process.env.EIGHT_SUPERTONIC_BIN = "/nonexistent";
		process.env.EIGHT_KITTEN_PY = stub("py");
		const r = await speak({ text: "hello", voice: "Rishi", out: path.join(dir, "k.wav") });
		expect(r.engine).toBe("kitten");
		expect(r.path.endsWith("k.wav")).toBe(true);
	});

	posixTest(
		"EIGHT_TTS_VOICE pins a Kitten voice, ignores the requested voice, no Supertonic fallback",
		async () => {
			process.env.EIGHT_TTS_VOICE = "Kiki";
			process.env.EIGHT_SUPERTONIC_BIN = stub("st");
			process.env.EIGHT_KITTEN_PY = stub("py");
			const r = await speak({ text: "hello", voice: "Zara", out: path.join(dir, "p.wav") });
			expect(r.engine).toBe("kitten");
			expect(r.voice).toBe("Kiki");
			process.env.EIGHT_KITTEN_PY = "/nonexistent";
			await expect(
				speak({ text: "hello", voice: "Zara", out: path.join(dir, "q.wav") }),
			).rejects.toThrow(/no local neural TTS/);
		},
	);

	test("pinnedKittenVoice accepts only Kitten names", () => {
		expect(pinnedKittenVoice({ EIGHT_TTS_VOICE: "Rosie" })).toBe("Rosie");
		expect(pinnedKittenVoice({ EIGHT_TTS_VOICE: "Zara" })).toBeNull();
		expect(pinnedKittenVoice({})).toBeNull();
	});

	test("fails loudly when neither engine is installed, writes nothing", async () => {
		process.env.EIGHT_SUPERTONIC_BIN = "/nonexistent";
		process.env.EIGHT_KITTEN_PY = "/nonexistent";
		await expect(speak({ text: "hi", out: path.join(dir, "none.wav") })).rejects.toThrow(
			/no local neural TTS/,
		);
		expect(fs.existsSync(path.join(dir, "none.wav"))).toBe(false);
	});

	test("rejects unknown voice, empty text, oversize text, non-wav out", async () => {
		await expect(speak({ text: "hi", voice: "Nobody" })).rejects.toThrow(/unknown voice/);
		await expect(speak({ text: "  " })).rejects.toThrow(/text is required/);
		await expect(speak({ text: "x".repeat(2001) })).rejects.toThrow(/cap/);
		await expect(speak({ text: "hi", out: path.join(dir, "x.mp3") })).rejects.toThrow(/\.wav/);
	});

	test("voice list is fixed; non-wav is rejected", () => {
		expect(Object.keys(SPEAK_VOICES)).toContain("Rishi");
		const bad = path.join(dir, "bad.wav");
		fs.writeFileSync(bad, "x".repeat(100));
		expect(() => wavDurationSec(bad)).toThrow(/RIFF/);
	});
});
