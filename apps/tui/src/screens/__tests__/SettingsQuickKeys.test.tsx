/** Keys that arrive together act on what the person sees, one after the other. */
import { afterEach, beforeEach, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Writable } from "node:stream";
import { type Instance, Text, render } from "ink";
import React, { useState } from "react";
import { rmRetry } from "../../../../../tests/rm-retry";
import { SettingsView, type SettingsViewProps } from "../SettingsView";

const UP = "\u001B[A";
const DOWN = "\u001B[B";
const TAB = "\t";
const ENTER = "\r";
const ESC = "\u001B";
const OWN = "http://mine.test/a";
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

class In extends EventEmitter {
	isTTY = true;
	queue: string[] = [];
	setRawMode() {}
	setEncoding() {}
	ref() {}
	unref() {}
	read() {
		return this.queue.shift() ?? null;
	}
}

let home: string;
let savedHome: string | undefined;
let inst: Instance | null = null;
const file = () => join(home, ".8gent", "settings.json");
const close = () => {
	inst?.unmount();
	inst = null;
};
beforeEach(() => {
	savedHome = process.env.EIGHT_HOME;
	home = mkdtempSync(join(tmpdir(), "quick-keys-"));
	process.env.EIGHT_HOME = home;
	mkdirSync(join(home, ".8gent"));
	writeFileSync(
		file(),
		JSON.stringify({
			providers: {
				ollama: { baseURL: "http://mine.test/o" },
				lmstudio: { baseURL: OWN },
				openrouter: { baseURL: "https://rented.invalid/r" },
			},
		}),
	);
});
afterEach(() => {
	close();
	if (savedHome === undefined) Reflect.deleteProperty(process.env, "EIGHT_HOME");
	else process.env.EIGHT_HOME = savedHome;
	rmRetry(home);
});

async function open(props: Partial<SettingsViewProps> = {}) {
	let last = "";
	const out = new Writable({
		write(c, _e, cb) {
			last = c
				.toString()
				// biome-ignore lint/suspicious/noControlCharactersInRegex: stripping ANSI escapes
				.replace(/\u001B\[[0-9;?]*[A-Za-z]/g, "")
				.replace(/\s+/g, " ");
			cb();
		},
	}) as Writable & { columns: number; rows: number };
	out.columns = 100;
	out.rows = 40;
	const stdin = new In();
	// As in the app: closing takes the screen away in the same step as the key's other changes.
	function Host(p: Partial<SettingsViewProps>) {
		const [shown, setShown] = useState(true);
		if (!shown) return <Text>Settings is closed</Text>;
		return <SettingsView visible={true} onClose={() => setShown(false)} {...p} />;
	}
	const view = (more: Partial<SettingsViewProps> = {}) => <Host {...props} {...more} />;
	inst = render(view(), {
		stdin: stdin as unknown as NodeJS.ReadStream,
		stdout: out as unknown as NodeJS.WriteStream,
		stderr: out as unknown as NodeJS.WriteStream,
		debug: true,
		exitOnCtrlC: false,
		patchConsole: false,
	});
	const see = async (text: string) => {
		for (let i = 0; i < 300 && !last.includes(text); i++) await wait(10);
		if (!last.includes(text)) throw new Error(`never saw "${text}" in:\n${last}`);
		// The keyboard follows the picture a moment later; from here a key is a slow, normal one.
		await wait(30);
	};
	const send = (...reads: string[]) => {
		stdin.queue.push(...reads);
		stdin.emit("readable");
	};
	/** null: both keys at once, in one read. */
	const pair = async (a: string, b: string, gap: number | null) => {
		if (gap === null) return send(a + b);
		send(a);
		if (gap > 0) await wait(gap);
		send(b);
	};
	/** Walk to a row, slowly. */
	const goTo = async (tabs: number, downs: number, row: string) => {
		await see("Silence threshold");
		for (const k of [...Array(tabs).fill(TAB), ...Array(downs).fill(DOWN)]) {
			send(k);
			await wait(30);
		}
		await see(`> ${row}`);
	};
	return {
		see,
		send,
		pair,
		goTo,
		rerender: (p: Partial<SettingsViewProps>) => inst?.rerender(view(p)),
	};
}
const saved = () => JSON.parse(readFileSync(file(), "utf8"));
const providers = () => saved().providers;

const chat = (tabId: string) => ({
	tabId,
	title: `Chat ${tabId}`,
	model: null,
	detected: null,
	override: null,
	active: false,
});

for (const gap of [null, 0, 1, 3, 8]) {
	const when = gap === null ? "in one read" : `${gap} ms apart`;

	test(`${when}: Up and Enter open the row above with its own value`, async () => {
		const s = await open();
		await s.goTo(3, 3, "OpenRouter baseURL");
		await s.pair(UP, ENTER, gap);
		await s.see("Editing LM Studio baseURL");
		s.send(ENTER);
		await s.see("q=close");
		close();
		expect(providers().lmstudio.baseURL).toBe(OWN);
		expect(providers().openrouter.baseURL).toBe("https://rented.invalid/r");
	});

	test(`${when}: Down and Enter open the row below with its own value`, async () => {
		const s = await open();
		await s.goTo(3, 1, "Ollama baseURL");
		await s.pair(DOWN, ENTER, gap);
		await s.see("Editing LM Studio baseURL");
		s.send("2", ENTER);
		await s.see("q=close");
		close();
		expect(providers().lmstudio.baseURL).toBe(`${OWN}2`);
	});

	test(`${when}: a last letter and Enter save the whole text`, async () => {
		const s = await open();
		await s.goTo(3, 2, "LM Studio baseURL");
		s.send(ENTER);
		await s.see("Editing LM Studio baseURL");
		await s.pair("9", ENTER, gap);
		await s.see("q=close");
		close();
		expect(providers().lmstudio.baseURL).toBe(`${OWN}9`);
	});

	test(`${when}: opening a text row and its first letter: the letter is not lost`, async () => {
		const s = await open();
		await s.goTo(3, 2, "LM Studio baseURL");
		await s.pair(ENTER, "7", gap);
		await s.see(`${OWN}7_`);
		s.send(ENTER);
		await s.see("q=close");
		close();
		expect(providers().lmstudio.baseURL).toBe(`${OWN}7`);
	});

	// "e1" in one read is one piece of text, as a paste is; a terminal sends typed keys apart.
	test.skipIf(gap === null)(`${when}: e and a size: the first figure is not lost`, async () => {
		const set: unknown[] = [];
		const s = await open({ contextRows: [chat("a")], onContextOverride: (...a) => set.push(a) });
		await s.goTo(5, 0, "Chat a");
		await s.pair("e", "1", gap);
		s.send("2", "8", "k", ENTER);
		await s.see("q=close");
		expect(set).toEqual([["a", 128000]]);
	});

	test(`${when}: Enter and then Esc still save what was typed`, async () => {
		const s = await open();
		await s.goTo(3, 2, "LM Studio baseURL");
		s.send(ENTER);
		await s.see("Editing LM Studio baseURL");
		s.send("9");
		await wait(30);
		await s.pair(ENTER, ESC, gap);
		await s.see("Settings is closed");
		expect(providers().lmstudio.baseURL).toBe(`${OWN}9`);
	});
}

test("a key that comes together with the closing one changes nothing", async () => {
	const s = await open();
	await s.goTo(1, 1, "Intro banner");
	const before = readFileSync(file(), "utf8");
	s.send("q", " ");
	await s.see("Settings is closed");
	expect(readFileSync(file(), "utf8")).toBe(before);
});

test("a value changed a moment ago opens as it is now", async () => {
	const s = await open();
	await s.goTo(3, 2, "LM Studio baseURL");
	s.send(ENTER);
	await s.see("Editing LM Studio baseURL");
	s.send("9", ENTER, ENTER, ENTER);
	await s.see("q=close");
	close();
	expect(providers().lmstudio.baseURL).toBe(`${OWN}9`);
});

test("a chat that closes during typing does not pass its size to the next one", async () => {
	const set: string[] = [];
	const onContextOverride = (id: string) => void set.push(id);
	const s = await open({ contextRows: [chat("a"), chat("b")], onContextOverride });
	await s.goTo(5, 0, "Chat a");
	s.send("e");
	await wait(30);
	s.send("128k");
	await wait(30);
	s.rerender({ contextRows: [chat("b")] });
	await wait(30);
	s.send(ENTER);
	await wait(50);
	expect(set).toEqual([]);
	expect(existsSync(file())).toBeTrue();
});
