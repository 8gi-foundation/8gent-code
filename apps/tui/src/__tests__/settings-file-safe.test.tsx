/**
 * The person's settings.json is safe from every place that saves it (8gent-code#295): what
 * 8gent does not know stays, a file it cannot read is never written over, opening a screen
 * saves nothing, and the screen says when nothing was saved. Each scene is the real app.
 */
import { expect, test } from "bun:test";
import * as path from "node:path";
import { runAppHarness } from "./app-driver.js";

const run = (SCENE: string) =>
	runAppHarness(path.join(import.meta.dir, "settings-file-safe.harness.tsx"), {
		LM_STUDIO_HOST: "http://127.0.0.1:9",
		SCENE,
	});

test("the Settings screen and /voice on and off", async () => {
	expect(await run("settingsAndVoice")).toEqual([
		{ phase: "settings", quiet: true, untouched: true, changed: true, kept: true },
		{ phase: "settings, broken while open", said: true, same: true },
		{ phase: "settings, broken", said: true, same: true },
		{ phase: "voice on, broken", said: true, claimed: false, same: true },
		{ phase: "voice on", said: false, claimed: true, changed: true, kept: true },
		{ phase: "voice off, broken", said: true, claimed: false, same: true },
		{ phase: "voice off", said: false, claimed: true, changed: true, kept: true },
	]);
}, 120_000);

test("naming an 8gent in the setup", async () => {
	expect(await run("naming")).toEqual([
		{ phase: "name", changed: true, kept: true },
		{ phase: "name, broken", said: true, same: true, screen: "" },
	]);
}, 120_000);

test("the check at start that resets a name that looks like a key", async () => {
	expect(await run("start")).toEqual([{ phase: "start", changed: true, kept: true }]);
}, 120_000);

test("a start with a file that cannot be read says so", async () => {
	expect(await run("startBroken")).toEqual([{ phase: "start, broken", same: true }]);
}, 120_000);
