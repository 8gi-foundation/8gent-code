/** One setting is saved without touching the rest of the person's file (8gent-code#293). */
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { rmRetry } from "../../tests/rm-retry";
import {
	loadGlobalSettings,
	saveSettings,
	setSetting,
	setSettingAt,
	settingsNotSavedLine,
} from "./store";

const posix = process.platform !== "win32";
const ROW = { provider: "p", model: "m" };
let home: string;
let file: string;
let saved: string | undefined;
beforeEach(() => {
	saved = process.env.EIGHT_HOME;
	home = fs.mkdtempSync(join(tmpdir(), "set-setting-"));
	process.env.EIGHT_HOME = home;
	fs.mkdirSync(join(home, ".8gent"));
	file = join(home, ".8gent", "settings.json");
});
afterEach(() => {
	if (saved === undefined) Reflect.deleteProperty(process.env, "EIGHT_HOME");
	else process.env.EIGHT_HOME = saved;
	rmRetry(home);
});

describe("saving one setting", () => {
	for (const text of ['{ "ui": { "theme": "amber" }, }', "", "[]", "null", '"text"'])
		test(`a file that is not settings stays as it was: ${text || "empty"}`, () => {
			fs.writeFileSync(file, text);
			expect(setSettingAt("models.tabs.orchestrator", ROW)).toBeFalse();
			expect(setSetting("ui", loadGlobalSettings().ui)).toBeFalse();
			expect(saveSettings(loadGlobalSettings())).toBeFalse();
			expect(fs.readFileSync(file, "utf8")).toBe(text);
		});

	test("everything else in the file stays, also what this version does not know", () => {
		const mine = { note: "mine", models: { later: 1, tabs: { qa: ROW, extra: ROW } } };
		fs.writeFileSync(file, JSON.stringify(mine));
		expect(setSettingAt("models.tabs.orchestrator", ROW)).toBeTrue();
		expect(JSON.parse(fs.readFileSync(file, "utf8"))).toEqual({
			note: "mine",
			models: { later: 1, tabs: { qa: ROW, extra: ROW, orchestrator: ROW } },
		});
	});

	test("a whole save keeps what this version does not know, at every depth", () => {
		const mine = { routing: { policy: "local-only" }, ui: { theme: "amber", later: 1 } };
		fs.writeFileSync(file, JSON.stringify(mine));
		const s = loadGlobalSettings();
		expect(saveSettings({ ...s, voice: { ...s.voice, outputEnabled: true } })).toBeTrue();
		const now = JSON.parse(fs.readFileSync(file, "utf8"));
		expect(now.routing).toEqual(mine.routing);
		expect(now.ui).toMatchObject(mine.ui);
		expect(now.voice.outputEnabled).toBeTrue();
	});

	test("a section that is a word, not a section, never makes a save throw", () => {
		fs.writeFileSync(file, JSON.stringify({ models: "mine", routing: { policy: "local-only" } }));
		expect(() => setSettingAt("models.tabs.orchestrator", ROW)).not.toThrow();
		expect(JSON.parse(fs.readFileSync(file, "utf8")).routing.policy).toBe("local-only");
	});

	test("no file yet: it is made, and the rest reads as the defaults", () => {
		expect(setSettingAt("models.tabs.orchestrator", ROW)).toBeTrue();
		expect(loadGlobalSettings().models.tabs.orchestrator).toEqual(ROW);
		expect(loadGlobalSettings().models.tabs.qa.model).not.toBe("");
	});

	test.skipIf(!posix)("a link to a file that is away is not written over", () => {
		const away = join(home, "drive", "settings.json");
		fs.symlinkSync(away, file);
		expect(saveSettings(loadGlobalSettings())).toBeFalse();
		expect(setSettingAt("models.tabs.orchestrator", ROW)).toBeFalse();
		expect(fs.readlinkSync(file)).toBe(away);
		expect(fs.existsSync(away)).toBeFalse();
	});

	test.skipIf(!posix)("links planted for the half-saved file are not written through", () => {
		const real = join(home, "dotfiles.json");
		const other = join(home, "other");
		fs.writeFileSync(real, "{}", { mode: 0o640 });
		fs.writeFileSync(other, "theirs");
		fs.symlinkSync(real, file);
		const beside = `${fs.realpathSync(real)}.${process.pid}.tmp`;
		const own = `${file}.${process.pid}.tmp`;
		for (const planted of [beside, own]) fs.symlinkSync(other, planted);
		expect(saveSettings(loadGlobalSettings())).toBeTrue();
		expect(fs.readFileSync(other, "utf8")).toBe("theirs");
		// The one beside the real file was never used, ours is gone, and the good link still stands.
		expect(fs.readlinkSync(beside)).toBe(other);
		expect(fs.lstatSync(own, { throwIfNoEntry: false })).toBeUndefined();
		expect(fs.readlinkSync(file)).toBe(real);
		expect(fs.lstatSync(real).isFile()).toBeTrue();
		expect(fs.statSync(real).mode & 0o777).toBe(0o640);
		expect(JSON.parse(fs.readFileSync(real, "utf8")).ui).toBeDefined();
	});

	test.skipIf(!posix)(
		"the linked file is on another drive: it is saved, and nothing is left over",
		() => {
			const real = join(home, "dotfiles.json");
			fs.writeFileSync(real, JSON.stringify({ routing: { policy: "local-only" } }), {
				mode: 0o640,
			});
			fs.symlinkSync(real, file);
			const rename = spyOn(fs, "renameSync").mockImplementation(() => {
				throw Object.assign(new Error("cross-device link not permitted"), { code: "EXDEV" });
			});
			try {
				expect(setSettingAt("models.tabs.orchestrator", ROW)).toBeTrue();
				expect(rename).toHaveBeenCalledTimes(1);
			} finally {
				rename.mockRestore();
			}
			expect(fs.readlinkSync(file)).toBe(real);
			expect(fs.statSync(real).mode & 0o777).toBe(0o640);
			const now = JSON.parse(fs.readFileSync(real, "utf8"));
			expect(now.routing.policy).toBe("local-only");
			expect(now.models.tabs.orchestrator).toEqual(ROW);
			expect(fs.readdirSync(join(home, ".8gent"))).toEqual(["settings.json"]);
		},
	);

	test("a byte order mark: the choices are read, and a save keeps them", () => {
		const mine = { routing: { policy: "local-only" }, voice: { ttsVoice: "Karen" } };
		fs.writeFileSync(file, `\uFEFF${JSON.stringify(mine)}`);
		const s = loadGlobalSettings();
		expect(s.voice.ttsVoice).toBe("Karen");
		expect(saveSettings({ ...s, voice: { ...s.voice, outputEnabled: true } })).toBeTrue();
		const now = JSON.parse(fs.readFileSync(file, "utf8"));
		expect(now.routing).toEqual(mine.routing);
		expect(now.voice).toMatchObject({ ttsVoice: "Karen", outputEnabled: true });
	});

	test("the line names the file and never advises removing it", () => {
		fs.writeFileSync(file, "{");
		expect(settingsNotSavedLine()).toBe(
			"~/.8gent/settings.json could not be read, so your choices are not saved. Fix the file, then start 8gent again.",
		);
	});

	test.skipIf(!posix)("a linked file stays a link, and a private one stays private", () => {
		const real = join(home, "dotfiles.json");
		fs.writeFileSync(real, "{}", { mode: 0o600 });
		fs.symlinkSync(real, file);
		expect(setSettingAt("models.tabs.orchestrator", ROW)).toBeTrue();
		expect(fs.lstatSync(file).isSymbolicLink()).toBeTrue();
		expect(JSON.parse(fs.readFileSync(real, "utf8")).models.tabs.orchestrator).toEqual(ROW);
		expect(fs.statSync(real).mode & 0o777).toBe(0o600);
	});
});
