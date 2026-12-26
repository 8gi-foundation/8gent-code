/** Keys that arrive together pick the row the marker is on by then. */
import { expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { Writable } from "node:stream";
import { render } from "ink";
import React from "react";
import { SelectInput } from "../select-input";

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

for (const [how, reads, want] of [
	["Down twice and Enter", [DOWN, DOWN, "\r"], "plum"],
	["Down twice and Enter in one read", [`${DOWN}${DOWN}\r`], "plum"],
	["a letter and Enter", ["r", "\r"], "pear"],
] as const)
	test(how, async () => {
		let last = "";
		const picked: string[] = [];
		const out = new Writable({
			write(c, _e, cb) {
				last = c.toString();
				cb();
			},
		}) as Writable & { columns: number; rows: number };
		out.columns = 100;
		out.rows = 40;
		const stdin = new In();
		const options = ["kiwi", "pear", "plum"].map((v) => ({ label: v, value: v }));
		const inst = render(<SelectInput options={options} onSelect={(v) => picked.push(v)} />, {
			stdin: stdin as unknown as NodeJS.ReadStream,
			stdout: out as unknown as NodeJS.WriteStream,
			stderr: out as unknown as NodeJS.WriteStream,
			debug: true,
			exitOnCtrlC: false,
			patchConsole: false,
		});
		for (let i = 0; i < 300 && !last.includes("plum"); i++) await wait(10);
		await wait(30);
		stdin.queue.push(...reads);
		stdin.emit("readable");
		await wait(30);
		inst.unmount();
		expect(picked).toEqual([want]);
	});
