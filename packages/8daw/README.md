# 8daw — a terminal instrument, measured

A step sequencer and a subtractive synthesiser that runs on arithmetic, not samples. The point is not that a terminal
*can* make sound. The point is that every claim about the sound is a measurement you can re-run.

## What is actually built

| file | what it does | tested |
|---|---|---|
| `pattern.ts` | the document: bpm, steps, tracks, notes. Immutable edits, a validator that names the broken field | no |
| `voices.ts` | kick, snare, hat, bass, pluck — deterministic, seeded noise | no |
| `render.ts` | pattern → stereo audio, peak-normalised to −1 dBFS, reports RMS and peak | no |
| `ladder.ts` | 4-pole ladder low-pass with feedback resonance | **yes, 16 properties** |
| `moog.ts` | two detuned saws + sub, ADSR, filter envelope → a bassline | no |
| `analyze.ts` | spectral proof that the filter moves within a note | it *is* the proof |

`packages/audio/wav.ts` is the RIFF writer extracted from `packages/film-craft/bed.ts`, so the repo has one encoder
rather than two. `bed.ts` does not use it yet — that is a follow-up, and pretending otherwise would be the kind of
claim this repo keeps finding.

## The numbers, on this machine

Ladder, 48 kHz, cutoff 1 kHz (`measure-ladder.ts`, `analyze.ts`):

| property | measured | why it matters |
|---|---|---|
| slope | **21.0 dB/oct** (2k→4k), **22.1** (4k→8k) | a 4-pole; a 2-pole would be ~12 |
| attenuation 3 octaves up | **−71 dB** | stops aliasing folding back |
| corner lift, small signal | **−12.0 → +20.7 dB** as resonance 0→1 (**+32.7 dB**) | resonance, not a corner |
| corner lift, 0.5 amplitude | **−12.5 → −4.3 dB**, monotone | the saturation bounds it |
| self-oscillation | impulse rings at res ≥ 0.9, dies at 0.5 | a ladder's threshold |
| fundamental loss at res 0.82 | **1.7 dB** (was **10.2 dB** before compensation) | a resonant bass keeps its bottom end |
| stability | no non-finite at cutoff 1 Hz–48 kHz, drive 8, res 1 | a diverging filter is a loud noise |

## What the measurements changed

Three defects in my own code, found by measuring rather than by looking:

1. **It never oscillated.** Saturating all four states compressed the loop gain; the first version measured as a linear
   cascade with a slight lift. Moved the saturation to the input.
2. **The resonance test compared a passband slope to a peak.** `peak()` scanned from 400 Hz, so at resonance 0 the
   "maximum" was simply the lowest frequency tested.
3. **Resonance ate 10 dB of the note's fundamental.** The half-input compensation was dropped when the saturation moved;
   `analyze.ts` caught it by comparing a resonant note against an unfiltered one.

## Run it

```console
bun packages/8daw/measure-ladder.ts              # slope, resonance, self-oscillation, stability
bun packages/8daw/analyze.ts                     # does the filter move within a note
bun packages/8daw/moog.ts /tmp/8daw-moog.wav     # render 2.4 s of resonant bassline
bun test packages/8daw/ladder.test.ts
```

## Not built yet, stated plainly

- No TUI. `pattern.ts` + `render.ts` are the model; the interface is the next piece.
- No `snapshot`/`act` surface over MCP — that is `PLAN-8UI-SURFACE.md` and it is still a plan.
- `pattern.ts`, `voices.ts`, `render.ts` and `moog.ts` have **no tests**. The ladder does, because the ladder is where a
  wrong claim would be invisible.
- Mono demo output; the mixer is stereo but the bassline is rendered as one channel.
- No sample loading, no MIDI, no recording.
