/** Separate keys handled in one go, before the picker redraws (#329): the first answer stands. */
import { afterEach, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { Writable } from "node:stream";
import { type Instance, render } from "ink";
import React from "react";
import type { SessionListItem } from "../../../../../packages/eight/session-store";
import { SessionPicker } from "../SessionPicker";

class FakeStdin extends EventEmitter {
	isTTY = true;
	private queue: string[] = [];
	setRawMode() {}
	setEncoding() {}
	ref() {}
	unref() {}
	read(): string | null {
		return this.queue.shift() ?? null;
	}
	feed(...chunks: string[]) {
		this.queue.push(...chunks);
		this.emit("readable");
	}
}
const tick = (ms: number) => new Promise((r) => setTimeout(r, ms));
let instance: Instance | null = null;
afterEach(() => {
	instance?.unmount();
	instance = null;
});

const SESSIONS = ["one", "two"].map((id) => ({
	id,
	name: id,
	cwd: "/work",
	lastActiveAt: "2026-12-26T00:00:00.000Z",
})) as SessionListItem[];
const DELETE = "\x04"; // Ctrl+D

/** What was deleted after Ctrl+D on the first session and then `keys`. */
async function deleted(...keys: string[]) {
	const gone: string[] = [];
	const stdin = new FakeStdin();
	let screen = "";
	const stdout = new Writable({
		write(chunk, _enc, cb) {
			screen += chunk.toString();
			cb();
		},
	});
	Object.assign(stdout, { columns: 100, rows: 30 });
	instance = render(
		<SessionPicker
			isOpen
			sessions={SESSIONS}
			cwd="/work"
			onOpen={() => {}}
			onRename={() => {}}
			onDelete={(id) => gone.push(id)}
			onClose={() => {}}
		/>,
		{
			stdin: stdin as unknown as NodeJS.ReadStream,
			stdout: stdout as unknown as NodeJS.WriteStream,
			exitOnCtrlC: false,
			patchConsole: false,
		},
	);
	await tick(100);
	stdin.feed(DELETE);
	for (let i = 0; i < 100 && !screen.includes("y / n"); i++) await tick(20);
	await tick(50);
	stdin.feed(...keys);
	await tick(100);
	return gone;
}

test("Y deletes the session on screen", async () => {
	expect(await deleted("y")).toEqual(["one"]);
});

test.each([[["n", "y"]], [["n\x1b[By"]], [["\x1b[B", "y"]]])(
	"%j in one burst deletes nothing",
	async (keys) => {
		expect(await deleted(...keys)).toEqual([]);
	},
);

test("Y twice deletes one session once", async () => {
	expect(await deleted("y", "y")).toEqual(["one"]);
});
