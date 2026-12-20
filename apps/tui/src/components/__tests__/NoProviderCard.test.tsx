/**
 * First run with no model (T5). A bare machine opened to "READY" and
 * "providers 0/3" with no word on how to connect a model. These tests render
 * the real notice into a fake 80-column terminal: it shows while nothing can
 * answer and is gone once a provider is reachable. The frames are ANSI
 * stripped, which is exactly what NO_COLOR draws, so the snapshots also prove
 * the card reads with no colour at all.
 */

import { describe, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { render } from "ink";
import React from "react";
import { installGuideUrl } from "../../../../../packages/self-autonomy/local-servers.js";
import { guidanceCopy } from "../../lib/no-provider-guidance.js";
import { type ReadinessInputs, deriveReadiness } from "../../lib/readiness.js";
import { palettes } from "../../theme.js";
import { NO_PROVIDER_TONES, NoProviderNotice } from "../NoProviderCard.js";

function fakeStdout(cols: number, rows: number) {
	const out = new EventEmitter() as EventEmitter & {
		columns: number;
		rows: number;
		isTTY: boolean;
		frames: string[];
		write: (s: string) => boolean;
	};
	out.columns = cols;
	out.rows = rows;
	out.isTTY = false;
	out.frames = [];
	out.write = (s: string) => {
		out.frames.push(s);
		return true;
	};
	return out;
}

// The card renders from the same readiness answer as the header strip (#3290).
async function frame(props: ReadinessInputs & { compact?: boolean }, cols = 80): Promise<string> {
	const stdout = fakeStdout(cols, 40);
	const { compact, ...inputs } = props;
	const app = render(
		<NoProviderNotice
			readiness={deriveReadiness(inputs)}
			compact={compact}
			copy={guidanceCopy("linux")}
		/>,
		{
			stdout: stdout as unknown as NodeJS.WriteStream,
			debug: true,
			patchConsole: false,
			exitOnCtrlC: false,
		},
	);
	await new Promise((r) => setTimeout(r, 30));
	app.unmount();
	const last = stdout.frames.at(-1) ?? "";
	// biome-ignore lint/suspicious/noControlCharactersInRegex: strip ANSI
	return last.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "").replace(/\s+$/, "");
}

const bareMachine: ReadinessInputs = {
	provider: "ollama",
	model: "qwen3.5",
	firstProbeLanded: true,
	engines: { apfel: false, lmstudio: false, ollama: false },
	keyStatus: "not-needed",
	unreachable: null,
	build: { kind: "pending" },
	turnError: null,
};
const ollamaUp = {
	...bareMachine,
	engines: { ...bareMachine.engines, ollama: true },
	build: { kind: "built" as const },
};

describe("no-model card in the chat area (T5)", () => {
	test("providers 0/3: the card shows both paths and /provider", async () => {
		const out = await frame(bareMachine);
		expect(out).toContain("NO MODEL");
		// The local path is llama.cpp's llama-server and this OS's install guide (c2cf6350);
		// the card runs nothing: no fetch-and-run install line.
		expect(out).toContain("Start llama.cpp's llama-server");
		expect(out).toContain("In 8gent: /provider llama-server");
		expect(out).not.toContain("ollama.com/install");
		expect(await frame(bareMachine, 100)).toContain(installGuideUrl("linux"));
		// The documented key flow (8gent.dev models/hosted): keys.env via
		// `8gent keys`, then /provider openrouter and /model auto:free.
		expect(out).toContain("8gent keys set openrouter");
		expect(out).toContain("edit ~/.8gent/keys.env with 8gent keys");
		expect(out).toContain("/provider openrouter, then /model auto:free");
		expect(out).not.toContain("~/.8gent/.env");
		expect(out).not.toContain("openrouter-free");
		expect(out).toContain("Pick one, or type /provider.");
		// Meaning is in text, not colour: the state word and numbered paths.
		expect(out).toMatch(/│ 1\s+Run a model/);
		expect(out).toMatch(/│ 2\s+Use a free hosted model/);
		expect(out).toMatchSnapshot();
	});

	test("fits the chat column of an 80-column terminal: no line wraps or clips", async () => {
		// The chat column is about 76 wide in an 80-column terminal; 72 leaves room.
		const lines = (await frame(bareMachine, 72)).split("\n").filter(Boolean);
		for (const line of lines) expect(line.length).toBeLessThanOrEqual(72);
		// Border, lead, reason, 1 + 3 steps, 2 + 3 steps, border: twelve rows, and no
		// prose wraps. The one exception is the install guide's address (76 characters,
		// one unbreakable word, the rule no-provider-guidance.test.ts already states):
		// it cannot fit a 65-cell row, so it takes exactly one continuation row.
		const inner = lines.map((l) => l.replace(/^│\s?|\s*│$/g, "").trim());
		const url = installGuideUrl("linux");
		const at = inner.findIndex((r) => r.length > 0 && r !== url && url.startsWith(r));
		expect(at).toBeGreaterThan(-1);
		expect((inner[at] + inner[at + 1]).startsWith(url)).toBe(true);
		expect(lines.length).toBe(13);
	});

	test("carries agent init's reason line in place of a chat notice", async () => {
		const out = await frame({
			...bareMachine,
			unreachable: "LM Studio at localhost:1234 did not answer.",
		});
		expect(out).toMatch(/│ {10}LM Studio at localhost:1234 did not answer\.\s+│/);
		expect(out).toMatchSnapshot();
	});

	test("short terminal (80x24): compact form keeps the reason, no command splits", async () => {
		const lines = (
			await frame(
				{ ...bareMachine, compact: true, unreachable: "Ollama at 127.0.0.1:11434 did not answer." },
				76,
			)
		)
			.split("\n")
			.filter(Boolean);
		// Border, reason, path 1 on two rows, path 2 on its two lines, path 3, border.
		// Since c2cf6350 path 1 is one line longer than the row and wraps once, at a word:
		// its command stays whole on the second row.
		expect(lines.length).toBe(8);
		for (const line of lines) expect(line.length).toBeLessThanOrEqual(76);
		const out = lines.join("\n");
		expect(out).toMatch(/│ 1\s+Start llama\.cpp's llama-server - see the install guide,/);
		expect(out).toMatch(/│\s{4}(then )?\/provider llama-server\s+│/);
		expect(out).toMatch(/│ 3\s+Already run Ollama\? \/provider ollama/);
		// After onboarding nothing else says why, so the compact form keeps it.
		expect(out).toMatch(/│ NO MODEL Ollama at 127\.0\.0\.1:11434 did not answer\./);
		expect(out).toMatch(/│ 2\s+8gent keys set openrouter, restart 8gent/);
		expect(out).toMatch(/│\s{4}\/provider openrouter, then \/model auto:free/);
		expect(out).toMatchSnapshot();
	});

	test("hosted provider with no key: the card shows", async () => {
		const out = await frame({ ...bareMachine, provider: "openrouter", keyStatus: "missing" });
		expect(out).toContain("NO MODEL");
		expect(out).toContain("openrouter needs an API key.");
	});

	test("one provider ready: nothing renders", async () => {
		const out = await frame(ollamaUp);
		expect(out).not.toContain("NO MODEL");
		expect(out).toMatchSnapshot();
	});

	test("hosted provider with its key: nothing renders", async () => {
		const out = await frame({ ...ollamaUp, provider: "openrouter", keyStatus: "present" });
		expect(out).toBe("");
	});

	test("before the first probe lands: nothing renders (no flash)", async () => {
		const out = await frame({ ...bareMachine, firstProbeLanded: false });
		expect(out).toBe("");
	});

	test("compact form carries the readiness reason in the header row", async () => {
		const out = await frame({ ...bareMachine, compact: true }, 76);
		expect(out).toContain("NO MODEL Ollama is not answering.");
	});

	test("compact form at 40 columns never splits a command across rows", async () => {
		const out = await frame({ ...bareMachine, compact: true }, 40);
		const flat = out.split("\n").map((l) => l.replace(/^[│╭╰]\s?|\s*[│╮╯]$/g, "").trim());
		for (const cmd of ["/provider llama-server", "/model auto:free", "/provider ollama"]) {
			expect(flat.some((l) => l.includes(cmd))).toBe(true);
		}
		// Three compact paths since c2cf6350 (the third names Ollama for those who run it).
		expect(out.split("\n").length).toBeLessThanOrEqual(12);
	});

	test("a built agent whose engine is lost mid-session: the card shows (#3290)", async () => {
		const out = await frame({ ...ollamaUp, engines: { ...ollamaUp.engines, ollama: false } });
		expect(out).toContain("NO MODEL");
		expect(out).toContain("Ollama is not answering.");
	});

	test("copy names no AI vendor and uses no em dash", () => {
		const text = JSON.stringify(guidanceCopy("linux")) + JSON.stringify(guidanceCopy("darwin"));
		expect(text).not.toContain(String.fromCharCode(0x2014)); // em dash
		expect(text).not.toMatch(/claude|anthropic|openai|gpt|gemini/i);
	});

	test("every OS points at its own install guide, not a shell script", () => {
		for (const p of ["darwin", "win32", "linux"] as const) {
			const steps = guidanceCopy(p).paths[0]?.steps ?? [];
			expect(steps[0]).toBe("Start llama.cpp's llama-server");
			expect(steps[1]?.startsWith(`${installGuideUrl(p)}   #`)).toBe(true);
			for (const step of steps) expect(step).not.toMatch(/\|\s*(ba|z)?sh\b/);
		}
	});
});

function luminance(hex: string): number {
	const [r, g, b] = [1, 3, 5].map((i) => {
		const c = Number.parseInt(hex.slice(i, i + 2), 16) / 255;
		return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
	});
	return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrast(a: string, b: string): number {
	const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
	return (hi + 0.05) / (lo + 0.05);
}

describe("no-model card contrast, both themes", () => {
	for (const [mode, p] of Object.entries(palettes)) {
		test(`${mode}: every text tone is AA (4.5:1), the border is 3:1`, () => {
			for (const [role, token] of Object.entries(NO_PROVIDER_TONES)) {
				const ratio = contrast(p[token], p.bg);
				if (ratio < 4.5) throw new Error(`${mode} ${role} (${token}): ${ratio.toFixed(2)}:1`);
			}
			expect(contrast(p.frame, p.bg)).toBeGreaterThanOrEqual(3);
		});
	}
});

describe("no-model card at 40 columns", () => {
	test("the lead wraps under the label at full width, not in a label-wide column", async () => {
		const f = await frame(bareMachine, 40);
		const rows = f.split("\n");
		expect(rows.some((r) => r.startsWith("│ answer. Pick one"))).toBe(true);
	});
	test("at 80 columns the label column stays", async () => {
		const f = await frame(bareMachine, 80);
		expect(f).toContain("NO MODEL 8gent needs a model to answer.");
	});
});

describe("no-model card notes stay whole at 40 columns", () => {
	test("'the install guide for this OS' and 'hidden prompt' never split across rows", async () => {
		const f = (await frame(bareMachine, 40)).replace(/ /g, " ");
		const rows = f.split("\n");
		expect(rows.some((r) => r.includes("# the install guide for this OS"))).toBe(true);
		expect(rows.some((r) => r.includes("# hidden prompt, then restart"))).toBe(true);
	});
});

describe("the card carries no fetch-and-run install line (c2cf6350)", () => {
	// The Ollama install script was the only thing on the card that ran something, and
	// the local-first gate has no pattern for a script piped into a shell. The card now
	// points at a guide; fitInstallStep still keeps such a line pasteable if one returns.
	for (const cols of [40, 100]) {
		test(`at ${cols} columns no row pipes a download into a shell`, async () => {
			const f = await frame(bareMachine, cols);
			expect(f).not.toContain("cu" + "rl");
			expect(f).not.toMatch(/\|\s*(ba|z)?sh\b/);
		});
	}
});
