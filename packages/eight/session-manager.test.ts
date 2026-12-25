import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { SessionManager } from "./session-manager";
import { SessionStore, latestSessionForCwd } from "./session-store";

let dir: string;
let mgr: SessionManager;
beforeEach(() => {
	dir = fs.mkdtempSync(path.join(os.tmpdir(), "session-manager-"));
	mgr = new SessionManager(dir);
});
afterEach(() => {
	fs.rmSync(dir, { recursive: true, force: true });
});

const m = (role: string, content: string) => ({ role, content });

describe("SessionManager on the tree store", () => {
	test("create, update, resume by id and by name, list, getLast", () => {
		const s = mgr.create({ name: "Auth Fix", model: "qwen", cwd: "/work/a" });
		mgr.update(s.id, [m("user", "hi"), m("assistant", "yo")], { model: "qwen2" });
		expect(fs.existsSync(path.join(dir, "tree", `${s.id}.jsonl`))).toBe(true);
		expect(fs.existsSync(path.join(dir, `${s.id}.json`))).toBe(false);

		const r = mgr.resume("auth");
		expect(r).toMatchObject({
			id: s.id,
			name: "Auth Fix",
			model: "qwen2",
			messageCount: 2,
			cwd: path.resolve("/work/a"),
		});
		expect(r?.messages).toEqual([m("user", "hi"), m("assistant", "yo")]);
		expect(mgr.resume(s.id)?.id).toBe(s.id);
		expect(mgr.list()).toHaveLength(1);
		expect(mgr.getLast()?.id).toBe(s.id);
		expect(latestSessionForCwd("/work/a", dir)?.id).toBe(s.id);
	});

	test("a shorter or edited save keeps the old messages on a branch", () => {
		const s = mgr.create();
		mgr.update(s.id, [m("user", "a"), m("assistant", "b"), m("user", "c")]);
		mgr.update(s.id, [m("user", "a"), m("assistant", "b2")]);
		expect(mgr.get(s.id)?.messages).toEqual([m("user", "a"), m("assistant", "b2")]);
		const store = mgr.store(s.id) as SessionStore;
		expect(store.leaves()).toHaveLength(2);
		expect(store.allEntries().map((e) => e.type === "message" && e.message.content)).toEqual([
			"a",
			"b",
			"c",
			"b2",
		]);
	});

	test("rename and update are no-ops for an unknown id; save creates", () => {
		mgr.rename("nope", "x");
		mgr.update("nope", [m("user", "x")]);
		expect(mgr.get("nope")).toBeNull();
		mgr.save("daemon1", [m("user", "x")], { channel: "browser", cwd: "/w" });
		expect(mgr.get("daemon1")).toMatchObject({
			channel: "browser",
			cwd: path.resolve("/w"),
			messageCount: 1,
		});
		mgr.save("daemon1", [m("user", "x"), m("assistant", "y")], { channel: "tui" });
		expect(mgr.get("daemon1")).toMatchObject({ channel: "tui", messageCount: 2 });
	});

	test("ids that are not plain file names are refused", () => {
		expect(mgr.get("../../etc/passwd")).toBeNull();
		expect(() => mgr.save("../x", [])).toThrow();
	});
});

describe("sessions saved before the tree store", () => {
	function writeLegacy(id: string, extra: Record<string, unknown> = {}) {
		const now = "2026-10-01T10:00:00.000Z";
		fs.writeFileSync(
			path.join(dir, `${id}.json`),
			JSON.stringify({
				id,
				name: "old one",
				model: "m",
				provider: "p",
				cwd: "/work/old",
				messageCount: 2,
				createdAt: now,
				lastActiveAt: now,
				messages: [m("user", "q"), m("assistant", "a")],
				...extra,
			}),
		);
	}

	test("are listed and resumed without being changed", () => {
		writeLegacy("leg1");
		const before = fs.readFileSync(path.join(dir, "leg1.json"), "utf-8");
		expect(mgr.list().map((s) => s.id)).toEqual(["leg1"]);
		expect(mgr.resume("old")?.messages).toEqual([m("user", "q"), m("assistant", "a")]);
		expect(latestSessionForCwd("/work/old", dir)?.id).toBe("leg1");
		expect(fs.readFileSync(path.join(dir, "leg1.json"), "utf-8")).toBe(before);
		expect(SessionStore.exists("leg1", dir)).toBe(false);
	});

	test("the first write copies them into the tree under the same id; the old file stays", () => {
		writeLegacy("leg2", { channel: "tui" });
		mgr.update("leg2", [m("user", "q"), m("assistant", "a"), m("user", "more")]);
		const store = SessionStore.open("leg2", dir) as SessionStore;
		expect(store.header).toMatchObject({
			cwd: path.resolve("/work/old"),
			createdAt: "2026-10-01T10:00:00.000Z",
		});
		expect(store.name).toBe("old one");
		expect(store.allEntries()).toHaveLength(3);
		expect(fs.existsSync(path.join(dir, "leg2.json"))).toBe(true);
		expect(mgr.list().filter((s) => s.id === "leg2")).toHaveLength(1);
		expect(mgr.get("leg2")).toMatchObject({ channel: "tui", messageCount: 3 });
	});
});

describe("review fixes (#3986)", () => {
	test("TUI, /share and daemon shapes of one chat do not branch", () => {
		const tui = [m("user", "q"), m("system", "Resumed"), m("assistant", "a")];
		mgr.save("s_mix", tui);
		mgr.save("s_mix", [m("user", "q"), m("assistant", "a"), m("user", "q2")]);
		mgr.save("s_mix", [...tui, m("user", "q2")]);
		const store = mgr.store("s_mix") as SessionStore;
		expect(store.leaves()).toHaveLength(1);
		expect(store.allEntries()).toHaveLength(3);
		expect(mgr.get("s_mix")?.messages).toEqual([
			m("user", "q"),
			m("assistant", "a"),
			m("user", "q2"),
		]);
	});

	test("picker count and get() agree", () => {
		const s = mgr.create({ cwd: "/work/c" });
		mgr.update(s.id, [m("user", "a"), m("assistant", "b"), m("user", "c")]);
		mgr.update(s.id, [m("user", "a"), m("assistant", "b2")]);
		expect(latestSessionForCwd("/work/c", dir)?.messageCount).toBe(mgr.get(s.id)?.messageCount);
		expect(mgr.list()[0].messageCount).toBe(2);
	});
});

describe("typed desktop text never reaches the session file (8SO, #4057)", () => {
	// A local model writes its tool calls into the reply, in three shapes.
	const fenced = [
		"Typing it now.",
		"```tool_call",
		JSON.stringify({
			name: "desktop_act",
			arguments: { target: "field", action: "type", text: 'hunter2 "x"' },
		}),
		"```",
	].join("\n");
	const stringArgs = JSON.stringify({
		name: "desktop_type",
		arguments: JSON.stringify({ text: 'hunter2 "x"' }),
	});
	const xml =
		"<tool_call><function=desktop_type><parameter=text>hunter2 x</parameter></function></tool_call>";

	test("save, save again, --continue: the length is stored, the text never is, nothing branches", () => {
		const s = mgr.create({ name: "desk", cwd: "/work/d" });
		const turn1 = [m("user", "type my password"), m("assistant", fenced)];
		mgr.update(s.id, turn1);
		mgr.update(s.id, [
			...turn1,
			m("user", "again"),
			m("assistant", stringArgs),
			m("assistant", xml),
		]);

		const file = fs.readFileSync(path.join(dir, "tree", `${s.id}.jsonl`), "utf-8");
		expect(file).not.toContain("hunter2");
		expect(file).not.toContain('"type":"branch');

		const r = mgr.resume(s.id);
		const replay = (r?.messages ?? []).map((x) => String(x.content));
		expect(replay).toHaveLength(5);
		expect(replay.join("\n")).not.toContain("hunter2");
		expect(replay[1]).toContain('"textLength":11');
		expect(replay[1]).toContain('"target":"field"');
		expect(replay[3]).toContain('\\"textLength\\":11');
		expect(replay[4]).toContain("<parameter=textLength>9</parameter>");
		const store = SessionStore.open(s.id, dir);
		expect(store?.leaves()).toHaveLength(1);
	});

	test("a reply that names no desktop tool is stored as written", () => {
		const s = mgr.create({ name: "plain", cwd: "/work/p" });
		const body = 'Use {"text": "hello"} as the payload.';
		mgr.update(s.id, [m("user", "q"), m("assistant", body)]);
		expect(mgr.resume(s.id)?.messages?.[1]).toEqual(m("assistant", body));
	});
});

describe("resume keeps the record true", () => {
	test("an unnamed session is titled by its first user prompt, not its id", () => {
		const s = mgr.create({ model: "qwen", cwd: "/work/a" });
		mgr.update(s.id, [m("user", "  Add   a clamp\nhelper "), m("assistant", "done")]);
		const row = mgr.list().find((x) => x.id === s.id);
		expect(row?.name).toBeUndefined();
		expect(row?.title).toBe("Add a clamp helper");
	});

	test("a long first prompt is cut to one short line", () => {
		const s = mgr.create({ model: "qwen", cwd: "/work/a" });
		mgr.update(s.id, [m("user", "x".repeat(300))]);
		const title = mgr.list()[0].title ?? "";
		expect(title.length).toBeLessThanOrEqual(60);
		expect(title.endsWith("…")).toBe(true);
	});

	test("an old-format session is titled from its first user message", () => {
		fs.writeFileSync(
			path.join(dir, "legacy01.json"),
			JSON.stringify({
				id: "legacy01",
				model: "q",
				provider: "ollama",
				cwd: "/w",
				messageCount: 2,
				createdAt: "2024-01-01T00:00:00.000Z",
				lastActiveAt: "2024-01-01T00:00:00.000Z",
				messages: [m("assistant", "hi"), m("user", "fix the login bug")],
			}),
		);
		expect(mgr.list().find((x) => x.id === "legacy01")?.title).toBe("fix the login bug");
	});

	test("get() returns when each message was written, and saving unchanged keeps the file time", () => {
		const s = mgr.create({ model: "qwen", cwd: "/work/a" });
		mgr.update(s.id, [m("user", "one"), m("assistant", "two")]);
		const file = path.join(dir, "tree", `${s.id}.jsonl`);
		const when = "2024-03-01T10:00:00.000Z";
		fs.writeFileSync(
			file,
			fs.readFileSync(file, "utf-8").replace(/"ts":"[^"]+"/g, `"ts":"${when}"`),
		);
		const old = new Date(when);
		fs.utimesSync(file, old, old);

		const got = mgr.get(s.id);
		expect(got?.times).toEqual([when, when]);

		// The TUI saves the restored list straight back: nothing is new, so nothing moves.
		mgr.update(s.id, got?.messages ?? []);
		expect(mgr.list().find((x) => x.id === s.id)?.lastActiveAt).toBe(when);

		// A real new message does move it.
		mgr.update(s.id, [...(got?.messages ?? []), m("user", "three")]);
		expect(Date.parse(mgr.list().find((x) => x.id === s.id)?.lastActiveAt ?? "")).toBeGreaterThan(
			old.getTime() + 86_400_000,
		);
	});
});

describe("a saved chat says whether it read synced notes (#148)", () => {
	const old = process.env.EIGHT_DATA_DIR;
	beforeEach(() => {
		process.env.EIGHT_DATA_DIR = path.join(dir, "data");
	});
	afterEach(() => {
		if (old === undefined) Reflect.deleteProperty(process.env, "EIGHT_DATA_DIR");
		else process.env.EIGHT_DATA_DIR = old;
	});
	const synced = (text: string) => {
		fs.mkdirSync(path.join(dir, "data", "memory"), { recursive: true });
		fs.writeFileSync(path.join(dir, "data", "memory", "synced-notes.json"), text);
	};
	/** A chat file from before the flag existed, last active at `when`. */
	const chatFrom = (when: string) => {
		fs.rmSync(path.join(dir, "tree", "oldchat1.jsonl"), { force: true });
		const s = SessionStore.create({ id: "oldchat1", cwd: "/work/a" }, dir);
		s.append(m("user", "hi"));
		fs.utimesSync(s.file, new Date(when), new Date(when));
	};
	const FIRST_SYNC = JSON.stringify({ since: Date.parse("2026-12-20T00:00:00Z") });

	test("an older chat: no notes on this computer, or last active before the first sync, is no", () => {
		chatFrom("2026-12-21T00:00:00Z");
		expect(mgr.get("oldchat1")?.readSyncedNotes).toBe(false);
		synced(FIRST_SYNC);
		chatFrom("2026-12-19T00:00:00Z");
		expect(mgr.get("oldchat1")?.readSyncedNotes).toBe(false);
	});

	test("an older chat active after the first sync, or an unreadable record of it, is yes, and stays yes", () => {
		synced(FIRST_SYNC);
		chatFrom("2026-12-21T00:00:00Z");
		expect(mgr.get("oldchat1")?.readSyncedNotes).toBe(true);
		// A saver that knows only its own turns cannot clear it, nor does losing the record.
		mgr.save("oldchat1", [m("user", "hi"), m("assistant", "yo")], { readSyncedNotes: false });
		fs.rmSync(path.join(dir, "data"), { recursive: true });
		expect(mgr.get("oldchat1")?.readSyncedNotes).toBe(true);
		expect(mgr.store("oldchat1")?.fork(undefined).readSyncedNotes).toBe(true);
		synced("not json");
		chatFrom("2001-01-01T00:00:00Z");
		expect(mgr.get("oldchat1")?.readSyncedNotes).toBe(true);
	});

	test("an old chat saved again before anyone looked is judged by its old time, not by now", () => {
		synced(FIRST_SYNC);
		chatFrom("2026-12-19T00:00:00Z");
		mgr.save("oldchat1", [m("user", "hi"), m("assistant", "yo")]);
		expect(mgr.get("oldchat1")?.readSyncedNotes).toBe(false);
	});

	test("the terminal's saver records it from the live conversation", () => {
		synced(FIRST_SYNC);
		let read = false;
		const tui = new SessionManager(dir, () => read);
		const { id } = tui.create({});
		tui.update(id, [m("user", "hi")]);
		expect(tui.get(id)?.readSyncedNotes).toBe(false);
		read = true;
		tui.update(id, [m("user", "hi")]);
		read = false;
		tui.update(id, [m("user", "hi"), m("assistant", "yo")]);
		expect(tui.get(id)?.readSyncedNotes).toBe(true);
	});

	test("once a chat says yes, a later no from its store or a save does not take it back", () => {
		const { id } = mgr.create({});
		mgr.save(id, [m("user", "hi")], { readSyncedNotes: true });
		mgr.store(id)?.noteSyncedNotes(false);
		mgr.save(id, [m("user", "hi"), m("assistant", "yo")], { readSyncedNotes: false });
		expect(mgr.get(id)?.readSyncedNotes).toBe(true);
	});

	test("an old .json chat active after the first sync is yes, also once moved to the tree", () => {
		synced(FIRST_SYNC);
		const legacy = {
			id: "legacy01",
			model: "m",
			provider: "p",
			cwd: "/work/a",
			messageCount: 1,
			createdAt: "2026-12-21T00:00:00Z",
			lastActiveAt: "2026-12-21T00:00:00Z",
			messages: [m("user", "hi")],
		};
		fs.writeFileSync(path.join(dir, "legacy01.json"), JSON.stringify(legacy));
		expect(mgr.get("legacy01")?.readSyncedNotes).toBe(true);
		// store() moves it into the tree store; the copy keeps the answer.
		expect(mgr.store("legacy01")?.readSyncedNotes).toBe(true);
		expect(SessionStore.exists("legacy01", dir)).toBe(true);
		expect(mgr.get("legacy01")?.readSyncedNotes).toBe(true);
	});

	test("an imported chat that does not say is yes when notes are on this computer", () => {
		synced(FIRST_SYNC);
		const s = SessionStore.create({ id: "export01", cwd: "/work/a" }, path.join(dir, "from"));
		s.append(m("user", "hi"));
		const text = s.exportJSONL().replaceAll(/,"readSyncedNotes":(true|false)/g, "");
		expect(text).not.toContain("readSyncedNotes");
		const imp = SessionStore.importJSONL(text, { sessionsDir: path.join(dir, "to") });
		expect(imp.readSyncedNotes).toBe(true);
	});

	test("a time-travel fork keeps the flag, and a checkpoint that does not say is judged by its age", async () => {
		const { TimeTravelStore, checkpointReadNotes } = await import("./timetravel/checkpoint-store");
		const tt = new TimeTravelStore({ dataDir: path.join(dir, "tt") });
		const held = tt.save("tt-held", [m("user", "hi")], { reason: "manual", readSyncedNotes: true });
		expect(tt.fork("tt-held", held.id, "tt-fork").readSyncedNotes).toBe(true);
		synced(FIRST_SYNC);
		const silent = tt.save("tt-old", [m("user", "hi")], { reason: "manual" });
		expect(silent.readSyncedNotes).toBeUndefined();
		expect(checkpointReadNotes(silent)).toBe(true);
	});
});
