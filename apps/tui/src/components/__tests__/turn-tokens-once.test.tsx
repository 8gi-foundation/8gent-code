/**
 * The mid-turn token count is drawn once, by the NOW strip above the chat.
 *
 * The processing line above the prompt used to repeat the same total as
 * "71.0k tok" while the strip read "71K tok": one number, two formats, both
 * on screen during a turn. The strip is the canonical pulse, so the prompt's
 * spinner line keeps the step and tool counts and drops the token figure.
 *
 * Mounts the real CommandInput through Ink with an in-memory stdout.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { Writable } from "node:stream";
import { type Instance, render } from "ink";
import type React from "react";

import { CommandInput } from "../command-input.js";

class FakeStdin extends EventEmitter {
	isTTY = true;
	setRawMode() {}
	setEncoding() {}
	ref() {}
	unref() {}
	read(): string | null {
		return null;
	}
}

type FakeStdout = Writable & { columns: number; rows: number; written: string };

function makeStdout(): FakeStdout {
	const out = new Writable({
		write(chunk, _enc, cb) {
			out.written += chunk.toString();
			cb();
		},
	}) as FakeStdout;
	out.written = "";
	out.columns = 100;
	out.rows = 30;
	return out;
}

const tick = (ms = 30) => new Promise((r) => setTimeout(r, ms));

// biome-ignore lint/suspicious/noControlCharactersInRegex: stripping ANSI escapes
const stripAnsi = (s: string) => s.replace(/\u001B\[[0-9;?]*[A-Za-z]/g, "");

async function waitFor(check: () => boolean, label: string, timeoutMs = 3000) {
	const start = Date.now();
	while (!check()) {
		if (Date.now() - start > timeoutMs) throw new Error(`timed out waiting for ${label}`);
		await tick(10);
	}
}

let instance: Instance | null = null;

afterEach(() => {
	instance?.unmount();
	instance = null;
});

async function mount(props: Partial<React.ComponentProps<typeof CommandInput>>) {
	const stdout = makeStdout();
	instance = render(
		<CommandInput onSubmit={() => {}} showAnimations={false} {...props} />,
		{
			stdin: new FakeStdin() as unknown as NodeJS.ReadStream,
			stdout: stdout as unknown as NodeJS.WriteStream,
			stderr: makeStdout() as unknown as NodeJS.WriteStream,
			debug: false,
			exitOnCtrlC: false,
			patchConsole: false,
		},
	);
	await tick(50);
	return () => stripAnsi(stdout.written);
}

describe("mid-turn processing line", () => {
	test("does not repeat the token total the NOW strip already shows", async () => {
		const frame = await mount({
			isProcessing: true,
			stepCount: 2,
			toolCount: 3,
			totalTokens: 71000,
		});
		await waitFor(() => frame().includes("Reasoning"), "processing line");
		expect(frame()).toContain("step 2");
		expect(frame()).toContain("3 tools");
		expect(frame()).not.toContain("tok");
	});
});
