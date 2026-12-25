/**
 * The phone page as a person meets it (H1 to H7): the real roam-page.html and
 * roam-page.js run in jsdom with a stubbed WebSocket and a controllable clock. This is not a
 * real phone browser; it proves what the page says and does when the socket is refused, closes
 * or never opens.
 */

import { beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import { join } from "node:path";
import { JSDOM } from "jsdom";

// biome-ignore lint/suspicious/noExplicitAny: jsdom window and the page's frames are untyped.
type Any = any;
const html = fs.readFileSync(join(import.meta.dir, "roam-page.html"), "utf8");
const js = fs.readFileSync(join(import.meta.dir, "roam-page.js"), "utf8");
const KEY = "roam.device";

class FakeWS {
	static all: FakeWS[] = [];
	readyState = 0;
	sent: Any[] = [];
	onopen: (() => void) | null = null;
	onmessage: ((e: { data: string }) => void) | null = null;
	onclose: (() => void) | null = null;
	constructor(readonly url: string) {
		FakeWS.all.push(this);
	}
	send(s: string) {
		this.sent.push(JSON.parse(s));
	}
	close() {
		this.readyState = 3;
		this.onclose?.();
	}
	// test drivers
	open() {
		this.readyState = 1;
		this.onopen?.();
	}
	say(f: Record<string, unknown>) {
		this.onmessage?.({ data: JSON.stringify(f) });
	}
	serverClose() {
		this.readyState = 3;
		this.onclose?.();
	}
}

let win: Any;
let timers: Array<{ at: number; fn: () => void; id: number }> = [];
let clock = 0;
const $ = (id: string) => win.document.getElementById(id);
const status = () => $("status").textContent as string;
const visible = (id: string) => !$(id).hidden;
const last = () => FakeWS.all[FakeWS.all.length - 1] as FakeWS;
function advance(ms: number) {
	clock += ms;
	for (const t of timers.filter((x) => x.at <= clock).sort((a, b) => a.at - b.at)) {
		timers = timers.filter((x) => x !== t);
		t.fn();
	}
}

function load(paired: boolean) {
	FakeWS.all = [];
	timers = [];
	clock = 0;
	const dom = new JSDOM(html, { url: "http://10.0.0.5:18790/roam", runScripts: "outside-only" });
	win = dom.window as Any;
	win.WebSocket = FakeWS;
	let n = 0;
	win.setTimeout = (fn: () => void, ms = 0) => {
		timers.push({ at: clock + ms, fn, id: ++n });
		return n;
	};
	win.clearTimeout = (id: number) => {
		timers = timers.filter((t) => t.id !== id);
	};
	if (paired)
		win.localStorage.setItem(KEY, JSON.stringify({ deviceId: "d1", secret: "ab".repeat(32) }));
	win.eval(js);
}

/** A paired phone, connected and attached to one session with two messages. */
function attachedPhone() {
	load(true);
	const s = last();
	s.open();
	s.say({ type: "roam:ready", role: "viewer", label: "phone" });
	s.say({ type: "session:list", live: [{ sessionId: "s_1", messageCount: 2, busy: false }] });
	$("list").querySelector("button").onclick();
	s.say({
		type: "session:attached",
		sessionId: "s_1",
		transcript: [
			{ role: "user", content: "hello" },
			{ role: "assistant", content: "hi there" },
		],
		truncated: false,
	});
	return s;
}

beforeEach(() => load(true));

describe("H1 a refused phone is never a dead end", () => {
	it("a revoked phone gets the pair form and keeps the reason after the socket closes", () => {
		const s = last();
		s.open();
		s.say({ type: "roam:refused", reason: "revoked" });
		s.serverClose();
		expect(visible("pair")).toBe(true);
		expect(status()).toContain("removed from your Mac");
		expect(status()).not.toContain("Disconnected");
		expect(win.localStorage.getItem(KEY)).toBeNull();
	});
});

describe("H2 a transient refusal keeps the pairing", () => {
	it("keeps the saved key and tries again", () => {
		const s = last();
		s.open();
		s.say({ type: "roam:refused", reason: "retry" });
		s.serverClose();
		expect(win.localStorage.getItem(KEY)).not.toBeNull();
		expect(visible("pair")).toBe(false);
		expect(FakeWS.all.length).toBe(1);
		advance(1500);
		expect(FakeWS.all.length).toBe(2);
	});
	it("after three refusals offers Try again and Pair again, still without wiping the key", () => {
		for (let i = 0; i < 4; i++) {
			const s = last();
			s.open();
			s.say({ type: "roam:refused", reason: "retry" });
			s.serverClose();
			advance(40_000);
		}
		expect(visible("repair")).toBe(true);
		expect(win.localStorage.getItem(KEY)).not.toBeNull();
	});
});

describe("H3 the Mac is offline", () => {
	it("says so plainly, keeps the transcript dimmed, offers Try again and reconnects by itself", () => {
		const s = attachedPhone();
		s.serverClose();
		expect(status()).toContain("Can't reach your Mac");
		expect(visible("retry")).toBe(true);
		expect($("retry").textContent).toBe("Try again");
		expect($("log").textContent).toContain("hi there");
		expect($("log").className).toContain("offline");
		expect(visible("view")).toBe(true);
		advance(1500);
		expect(FakeWS.all.length).toBe(2);
		const s2 = last();
		s2.open();
		s2.say({ type: "roam:ready", role: "viewer", label: "phone" });
		expect($("log").className).not.toContain("offline");
		expect(s2.sent.some((f) => f.type === "session:attach" && f.sessionId === "s_1")).toBe(true);
	});
	it("a phone that never reaches the Mac says the same, and Try again reconnects at once", () => {
		const s = last();
		s.serverClose(); // never opened
		expect(status()).toContain("Can't reach your Mac");
		$("retry").onclick();
		expect(FakeWS.all.length).toBe(2);
	});
});

describe("H5 stop asks first and No is the default", () => {
	it("one tap sends nothing; No sends nothing; Yes sends one abort", () => {
		const s = attachedPhone();
		const abort = () => s.sent.filter((f) => f.type === "session:abort").length;
		$("stop").onclick();
		expect(abort()).toBe(0);
		expect(visible("confirmstop")).toBe(true);
		expect(win.document.activeElement.id).toBe("stopno");
		$("stopno").onclick();
		expect(abort()).toBe(0);
		$("stop").onclick();
		advance(9000); // no answer means No
		expect(abort()).toBe(0);
		expect(visible("confirmstop")).toBe(false);
		$("stop").onclick();
		$("stopyes").onclick();
		expect(abort()).toBe(1);
	});
});

describe("H6 reading and focus", () => {
	it("the log is a log that does not announce chunks; a finished reply is announced once", () => {
		const s = attachedPhone();
		expect($("log").getAttribute("role")).toBe("log");
		expect($("log").getAttribute("aria-live")).toBe("off");
		s.say({
			type: "event",
			event: "agent:stream",
			payload: { sessionId: "s_1", chunk: "par", final: false },
		});
		s.say({
			type: "event",
			event: "agent:stream",
			payload: { sessionId: "s_1", chunk: "tial", final: false },
		});
		advance(100);
		expect($("announce").textContent).not.toContain("Reply finished");
		s.say({
			type: "event",
			event: "agent:stream",
			payload: { sessionId: "s_1", chunk: "!", final: true },
		});
		advance(100);
		expect($("announce").textContent).toBe("Reply finished.");
		expect($("log").textContent).toContain("partial!");
	});
	it("moves focus to the session title on attach and to the list on leave", () => {
		const s = attachedPhone();
		expect(win.document.activeElement.id).toBe("title");
		$("leave").onclick();
		s.say({ type: "session:detached", sessionId: "s_1" });
		s.say({ type: "session:list", live: [{ sessionId: "s_1", messageCount: 2, busy: false }] });
		advance(10);
		expect(win.document.activeElement.id).toBe("sessions-title");
	});
	it("follows the newest line unless the reader scrolled up, then offers a New reply button", () => {
		const s = attachedPhone();
		const log = $("log");
		Object.defineProperty(log, "scrollHeight", { value: 1000, configurable: true });
		Object.defineProperty(log, "clientHeight", { value: 300, configurable: true });
		log.scrollTop = 0;
		log.onscroll();
		s.say({ type: "event", event: "user:message", payload: { sessionId: "s_1", text: "later" } });
		expect(visible("newmsg")).toBe(true);
		$("newmsg").onclick();
		expect(visible("newmsg")).toBe(false);
	});
});

describe("H7 pairing says what happened", () => {
	function pairWith(frame: Record<string, unknown> | null) {
		load(false);
		expect(visible("pair")).toBe(true);
		expect(status()).toContain("Enter the code");
		expect(FakeWS.all.length).toBe(0); // nothing to say to the Mac until a code is typed
		$("code").value = "ABCD2345";
		$("label").value = "my phone";
		$("pair").onsubmit({ preventDefault() {} });
		const s = last();
		s.open();
		expect(s.sent[0]).toEqual({ type: "roam:pair", code: "ABCD2345", label: "my phone" });
		if (frame) s.say(frame);
		s.serverClose();
	}
	it("wrong code", () => {
		pairWith({ type: "roam:pair-bad" });
		expect(status()).toBe("That code did not work. Check it and try again.");
		expect($("pairgo").disabled).toBe(false);
	});
	it("the Mac said no", () => {
		pairWith({ type: "roam:pair-denied", reason: "no" });
		expect(status()).toContain("Your Mac said no");
	});
	it("no answer in time", () => {
		pairWith({ type: "roam:pair-denied", reason: "timeout" });
		expect(status()).toContain("No answer from your Mac");
	});
	it("the code window was not open", () => {
		pairWith(null);
		expect(status()).toContain("not open any more");
	});
	it("success stores the key once and opens the sessions without a reload", () => {
		load(false);
		$("code").value = "ABCD2345";
		$("label").value = "my phone";
		$("pair").onsubmit({ preventDefault() {} });
		const s = last();
		s.open();
		s.say({ type: "roam:pair-wait" });
		expect(status()).toContain("Waiting for your Mac");
		s.say({ type: "roam:paired", deviceId: "d9", secret: "cd".repeat(32) });
		s.serverClose();
		expect(JSON.parse(win.localStorage.getItem(KEY)).deviceId).toBe("d9");
		expect(FakeWS.all.length).toBe(2);
		expect(visible("pair")).toBe(false);
	});
});

describe("round 2: offline and error lines", () => {
	it("a pending Stop confirm timer never brings Stop back, or focus, while offline", () => {
		const s = attachedPhone();
		$("stop").onclick();
		expect(visible("confirmstop")).toBe(true);
		s.serverClose();
		advance(9000);
		expect(visible("stop")).toBe(false);
		expect(visible("confirmstop")).toBe(false);
		expect(win.document.activeElement.id).not.toBe("stop");
	});
	it("shows one plain line whatever an error event carries", () => {
		const s = attachedPhone();
		for (const err of ["ENOENT /Users/x/.ssh/id key=sk-ant-SECRET", undefined, "", { a: 1 }]) {
			s.say({ type: "event", event: "agent:error", payload: { sessionId: "s_1", error: err } });
			expect(status()).toBe("Your Mac hit a problem on that turn.");
			expect(status()).not.toContain("SECRET");
			win.document.getElementById("status").textContent = "";
		}
	});
});

describe("minors", () => {
	it("says Watching only, not viewer, and no raw session id as a title", () => {
		load(true);
		const s = last();
		s.open();
		s.say({ type: "roam:ready", role: "viewer", label: "phone" });
		expect(status()).toContain("Watching only");
		s.say({
			type: "session:list",
			live: [{ sessionId: "s_rawid_123", messageCount: 3, busy: true }],
		});
		const label = $("list").querySelector("button").textContent;
		expect(label).not.toContain("s_rawid_123");
		expect(label).toContain("Session 1");
	});
	it("maps server error text to plain words", () => {
		const s = attachedPhone();
		s.say({ type: "error", message: "viewer cannot send prompts" });
		expect(status()).not.toContain("viewer");
	});
});
