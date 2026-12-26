/**
 * Harness for settings-file-safe.test.tsx (#295), one launch of the real app per SCENE:
 * Settings and /voice, naming an 8gent, and the check of saved names at start.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { OnboardingManager } from "../../../../packages/self-autonomy/onboarding.js";
import { type DrivenApp, bootApp, finish, settle, tick, waitFor } from "./app-driver.js";

const dir = process.env.EIGHT_DATA_DIR ?? "";
const file = path.join(dir, "settings.json");
const LINE = "settings.json could not be read";
const ADVICE = "Fix the file, then start 8gent again";
const BROKEN = '{ "ui": { "theme": "amber" }, "note": "mine", }';
/** Three choices Settings has no row for, and the save used to drop. */
const MINE = {
	routing: { policy: "local-only" },
	postMessage: { allowedChats: ["1"] },
	updateCheck: false,
};
const write = (text: string) => fs.writeFileSync(file, text);
const read = () => fs.readFileSync(file, "utf8");
const saved = () => JSON.parse(read());
const kept = () => {
	const { routing, postMessage, updateCheck } = saved();
	return JSON.stringify({ routing, postMessage, updateCheck }) === JSON.stringify(MINE);
};
const screen = (app: DrivenApp) => app.frame().join("\n");
/** The screen as running text, so a line that wraps is still found. */
const flat = (app: DrivenApp) => screen(app).replace(/[\s│]+/g, " ");
const see = (app: DrivenApp, text: string) =>
	waitFor(() => screen(app).includes(text), text, 8000).catch((e) => {
		throw new Error(`${e.message}\n${screen(app)}`);
	});

async function openSettings(app: DrivenApp) {
	await app.submit("/settings");
	await see(app, "Categories");
	await tick(1000);
}
async function closeSettings(app: DrivenApp) {
	await settle();
	app.feed("q");
	await waitFor(() => !screen(app).includes("Categories"), "chat");
	await tick(800);
}
/** The first row is a number: right makes it larger. */
async function change(app: DrivenApp) {
	await settle();
	app.feed("\u001b[C");
	await tick(1000);
}
/** Lines on the screen now that were not there before `/voice`; a redraw is not an answer. */
async function voice(app: DrivenApp, word: "on" | "off") {
	const count = (text: string) => screen(app).split(text).length - 1;
	const done = word === "on" ? "TTS output enabled" : "TTS output disabled";
	const before = [count(LINE), count(done)];
	await app.submit(`/voice ${word}`);
	await tick(1200);
	return { said: count(LINE) > before[0], claimed: count(done) > before[1] };
}

async function settingsAndVoice() {
	write(JSON.stringify(MINE));
	const app = await bootApp(120, 70, {});
	const atStart = read();
	await openSettings(app);
	const quiet = !screen(app).includes(LINE);
	await closeSettings(app);
	const untouched = read() === atStart;
	await openSettings(app);
	await change(app);
	app.emit({ phase: "settings", quiet, untouched, changed: "voice" in saved(), kept: kept() });

	// The file is broken in an editor while the screen is open.
	write(BROKEN);
	await change(app);
	const said = screen(app).includes(LINE) && flat(app).includes(ADVICE);
	await closeSettings(app);
	app.emit({ phase: "settings, broken while open", said, same: read() === BROKEN });
	await openSettings(app);
	const saidAtOnce = flat(app).includes(ADVICE);
	await change(app);
	await closeSettings(app);
	app.emit({ phase: "settings, broken", said: saidAtOnce, same: read() === BROKEN });

	for (const word of ["on", "off"] as const) {
		write(BROKEN);
		const answer = await voice(app, word);
		app.emit({
			phase: `voice ${word}, broken`,
			...answer,
			same: read() === BROKEN,
		});
		write(JSON.stringify({ ...MINE, voice: { outputEnabled: word === "off" } }));
		const good = await voice(app, word);
		app.emit({
			phase: `voice ${word}`,
			...good,
			changed: saved().voice.outputEnabled === (word === "on"),
			kept: kept(),
		});
	}
}

/** Submit, and wait until the input is drawn empty: a key before that is added to the text just sent. */
async function send(app: DrivenApp, text: string) {
	await app.submit(text);
	await waitFor(() => !app.frame().some((row) => row.includes(`❯ ${text}`)), `${text} sent`);
	await settle();
}

/**
 * Skip setup questions until `step` is open, as saved in user.json. With other tests
 * beside it the screen lags behind, and one skip too many answers another question.
 */
async function skipTo(app: DrivenApp, step: string) {
	const open = () => new OnboardingManager(process.cwd()).getNextQuestion();
	for (let q = open(); q && q.step !== step; q = open()) {
		const was = q.step;
		await send(app, "/skip");
		// The app answers a provider check by itself, so that step is not one to skip.
		await waitFor(() => open()?.step !== was && open()?.kind !== "providerCheck", `after ${was}`);
	}
}

async function naming() {
	write(JSON.stringify(MINE));
	const app = await bootApp(120, 40, {});
	await send(app, "/onboarding");
	await skipTo(app, "agent-name-orchestrator");
	await see(app, "Name your Orchestrator");
	await send(app, "Plato");
	await see(app, "Name your Engineer");
	app.emit({ phase: "name", changed: saved().agents.names.orchestrator === "Plato", kept: kept() });
	write(BROKEN);
	await app.submit("Hera");
	await tick(1000);
	const said = screen(app).includes(LINE);
	app.emit({
		phase: "name, broken",
		said,
		same: read() === BROKEN,
		screen: said ? "" : screen(app),
	});
}

async function start() {
	const key = "sk-ant-api03-AbCdEf1234567890AbCdEf1234567890";
	write(JSON.stringify({ ...MINE, agents: { names: { orchestrator: key, later: "x" } } }));
	const app = await bootApp(120, 34, {});
	await see(app, "looked like a key, so I reset it");
	const later = saved().agents.names.later === "x";
	app.emit({ phase: "start", changed: !read().includes(key), kept: kept() && later });
}

async function startBroken() {
	write(BROKEN);
	const app = await bootApp(120, 34, {});
	await see(app, LINE);
	app.emit({ phase: "start, broken", same: read() === BROKEN });
}

fs.mkdirSync(dir, { recursive: true });
fs.writeFileSync(
	path.join(dir, "providers.json"),
	JSON.stringify({ activeProvider: "ollama", activeModel: "shell-test:1b" }),
);
const scenes = { settingsAndVoice, naming, start, startBroken };
scenes[process.env.SCENE as keyof typeof scenes]()
	.catch((e) => console.log(JSON.stringify({ phase: "error", message: String(e?.stack ?? e) })))
	.finally(() => finish(0));
