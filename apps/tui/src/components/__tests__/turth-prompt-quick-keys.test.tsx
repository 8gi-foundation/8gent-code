/** Keys that arrive together answer the permission question with the row the person went to. */
import { expect, spyOn, test } from "bun:test";
import { EventEmitter } from "node:events";
import { Writable } from "node:stream";
import { render } from "ink";
import React from "react";
import * as turth from "../../../../../packages/permissions/turth";
import { TurthPrompt } from "../turth-prompt";

const DOWN = "\u001B[B";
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

for (const [how, reads] of [
	["one after the other at once", [DOWN, DOWN, DOWN, DOWN, "\r"]],
	["in one read", [`${DOWN.repeat(4)}\r`]],
] as const)
	test(`down to Deny and Enter, ${how}: denied`, async () => {
		// The question is asked directly, so no answer is written to anybody's policy file.
		let ask: turth.PromptSurface | null = null;
		const register = spyOn(turth, "registerPromptSurface").mockImplementation((s) => {
			ask = s ?? ask;
		});
		let last = "";
		const out = new Writable({
			write(c, _e, cb) {
				last = c.toString();
				cb();
			},
		}) as Writable & { columns: number; rows: number };
		out.columns = 100;
		out.rows = 40;
		const stdin = new In();
		const inst = render(<TurthPrompt />, {
			stdin: stdin as unknown as NodeJS.ReadStream,
			stdout: out as unknown as NodeJS.WriteStream,
			stderr: out as unknown as NodeJS.WriteStream,
			debug: true,
			exitOnCtrlC: false,
			patchConsole: false,
		});
		try {
			for (let i = 0; i < 300 && !ask; i++) await wait(10);
			const answer = (ask as unknown as turth.PromptSurface)({
				capability: "test:quick-keys",
				summary: "Write a file",
			});
			for (let i = 0; i < 300 && !last.includes("Deny"); i++) await wait(10);
			await wait(30);
			stdin.queue.push(...reads);
			stdin.emit("readable");
			expect(await answer).toBe("deny");
		} finally {
			inst.unmount();
			register.mockRestore();
		}
	});
