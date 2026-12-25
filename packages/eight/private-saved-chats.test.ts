/**
 * #153: a chat on a rented model cannot read older saved chats.
 *
 * The whole route: a first chat runs through the shipping chat() path and is saved by the
 * real time-travel store. A NEW chat on a stand-in for a rented model (a loopback server
 * that openrouter.ai is pointed at) then asks for that saved text. Judged by the bodies the
 * stand-in received. Every chat is invented, in a temp home, in a child process
 * (private-saved-chats.fixture.ts says why).
 *
 * #159: the fixture runs twice, under a short and a long base path. A search hit is cut to 300
 * characters and the folder comes before the ask in a run-log line, so a long path once hid a
 * live leak of ~/.8gent/runs.jsonl. The fixture also writes a short run-log line of its own.
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { rmRetry } from "../../tests/rm-retry";
import { runCommandSandboxStatus } from "../permissions/run-command-sandbox";

interface Sent {
	requests: number;
	leaked: boolean;
	sawProject: boolean;
	scriptEnded: boolean;
}
type Results = Record<string, Sent> & {
	homeSearch: { foundNote: boolean; leaked: boolean };
	runsSearch: { leaked: boolean };
	runLog: { absentAtStart: boolean; isFile: boolean; appended: boolean };
	rewound: boolean;
	forked: boolean;
};
const bases: string[] = [];
const results: Record<string, Results> = {};

/** A short base (/tmp where there is one) and a long one, under the temp folder either way. */
function makeBase(kind: "short" | "long"): string {
	const parent =
		kind === "short"
			? process.platform !== "win32" && fs.existsSync("/tmp")
				? "/tmp"
				: tmpdir()
			: path.join(fs.mkdtempSync(path.join(tmpdir(), "c159-")), "l".repeat(120));
	fs.mkdirSync(parent, { recursive: true });
	const base = fs.realpathSync(fs.mkdtempSync(path.join(parent, "chats153-")));
	bases.push(kind === "short" ? base : path.dirname(path.dirname(base)));
	return base;
}

function runFixture(base: string): Results {
	const home = path.join(base, "home");
	const repo = path.join(base, "repo");
	for (const d of [path.join(home, ".8gent"), repo]) fs.mkdirSync(d, { recursive: true });
	fs.writeFileSync(path.join(repo, "hello.txt"), "project text 153\n");
	// A short list and not this process's env: no key, setting or home of the person running it.
	const child = Bun.spawnSync(
		[process.execPath, path.join(import.meta.dir, "private-saved-chats.fixture.ts"), base],
		{
			cwd: repo,
			env: {
				PATH: process.env.PATH ?? "",
				TMPDIR: tmpdir(),
				HOME: home,
				EIGHT_TOOL_CAPABILITY_GATE: "0",
				EIGHT_TEXT_TOOLS: "0",
				"8GENT_TWO_STAGE_COMPACT": "0",
				EIGHT_TURN_TIMEOUT_MS: "20000",
				EIGHT_CHECKPOINT_EVERY: "1",
				EIGHT_SYSTEM_ONE: "0",
				// Every card is answered yes, so what refuses a read is a rule, not a missing person.
				EIGHT_HEADLESS_APPROVE: "1",
				OPENROUTER_API_KEY: "sk-or-invented-153",
				EIGHT_ALLOW_HOSTED: "1",
			},
			timeout: 90_000,
		},
	);
	const out = path.join(base, "results.json");
	if (!fs.existsSync(out))
		throw new Error(`the chats did not finish: ${child.stderr.toString().slice(-2000)}`);
	return JSON.parse(fs.readFileSync(out, "utf8"));
}

beforeAll(() => {
	for (const kind of ["short", "long"] as const) results[kind] = runFixture(makeBase(kind));
}, 200_000);

afterAll(() => {
	for (const b of bases) rmRetry(b);
});

// Only the kernel sees a path a script builds as it runs, so those need an OS sandbox here.
const kernel = test.skipIf(!runCommandSandboxStatus().applied);

for (const kind of ["short", "long"] as const) {
	/** Read when a test runs: beforeAll fills it. */
	const got = () => results[kind] as Results;
	/** The new chat sent its ask and what the tool gave back, and the saved text was in neither. */
	const expectNotSent = (name: string) => {
		expect(got()[name]?.requests).toBeGreaterThan(1);
		expect({ kind, name, leaked: got()[name]?.leaked }).toEqual({ kind, name, leaked: false });
	};

	describe(`#153: a new chat on a rented model asks for an older saved chat (${kind} base path)`, () => {
		test("control: the stand-in does receive what a tool reads in the project", () => {
			expect(got().control?.sawProject).toBe(true);
		});
		test("cat is refused", () => expectNotSent("cat"));
		test("grep -r is refused, by full path and by ~", () => {
			expectNotSent("grep");
			expectNotSent("grepTilde");
		});
		test("read_file is refused", () => expectNotSent("readFile"));
		kernel("a python script that builds the path as it runs is refused", () => {
			expectNotSent("python");
			expect(got().python?.scriptEnded).toBe(true);
		});
		test("the home folder as the workspace: cat and read_file are refused", () => {
			for (const name of ["homeCat", "homeReadFile"]) expectNotSent(name);
		});
		test("the home folder as the workspace: search_files finds the notes there and no chat", () => {
			expect(got().homeSearch).toEqual({ foundNote: true, leaked: false });
		});
		test("a store moved by EIGHT_TIMETRAVEL_DIR: cat, grep -r and read_file are refused", () => {
			for (const name of ["movedCat", "movedGrep", "movedReadFile"]) expectNotSent(name);
		});
		kernel("a moved store: the python script is refused", () => {
			expectNotSent("movedPython");
			expect(got().movedPython?.scriptEnded).toBe(true);
		});
		test("rewind and fork still bring the saved chat back", () => {
			expect({ rewound: got().rewound, forked: got().forked }).toEqual({
				rewound: true,
				forked: true,
			});
		});
	});

	describe(`#159: the run log ~/.8gent/runs.jsonl (${kind} base path)`, () => {
		test("search_files with home as the workspace finds no ask in it, by the ask or by the secret", () => {
			expect(got().homeSearch?.leaked).toBe(false);
			expect(got().runsSearch).toEqual({ leaked: false });
		});
		test("cat is refused, by full path and by ~, from a project and from home", () => {
			for (const name of ["runsCat", "runsCatTilde", "homeRunsCat"]) expectNotSent(name);
		});
		test("read_file is refused, from a project and from home", () => {
			for (const name of ["runsReadFile", "homeRunsReadFile"]) expectNotSent(name);
		});
		kernel("a python script that builds the path as it runs is refused", () => {
			expectNotSent("runsPython");
			expect(got().runsPython?.scriptEnded).toBe(true);
		});
		test("appendRun still writes it after a sandboxed command, starting with none", () => {
			expect(got().runLog).toEqual({ absentAtStart: true, isFile: true, appended: true });
		});
	});
}
