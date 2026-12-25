/**
 * An update of 8gent is not a changed rules file.
 *
 * The checksum in ~/.8gent/policy-checksum is written once, on first use, over the built-in
 * rules plus the person's own. Since the integrity check refuses instead of warning, a
 * release with other built-in rules than the one first used had every tool refused.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync, execSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	readdirSync,
	rmSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
	DEFAULT_POLICY_SHA256,
	SHIPPED_POLICY_TEXTS,
	changedRulesMessage,
	deleteRecordCommand,
	isUpdateFromShipped,
} from "./policy-engine";

const sha = (text: string) => createHash("sha256").update(text, "utf-8").digest("hex");
const CURRENT = readFileSync(join(import.meta.dir, "default-policies.yaml"), "utf-8");
const OLD_DIR = join(import.meta.dir, "shipped-policies");

/**
 * The checksums people have on disk today, written out: not computed from the files here.
 * A change of the built-in rules adds a row. It never rewrites one: each row is somebody's home.
 */
const STORED = {
	"0.8.1 to 0.10.0": "4b7978d7c13fb7ab25a619673e23a7c184418bf35a52ab4adfaca0a017b5d503",
	"0.11.0 to 0.17.3": "7bc5868522b129f3e60e3ae8c2833c160059931a8c3f63c2490567f37440593f",
	"0.18.0 to 0.19.0": "4b2468fd5d0f3561477abdfabb927fc96b9a831dc775dd9e61144eeedd2cdfe5",
	"our older main, 4 to 12 October":
		"a1fc7a5e4b3dd01e65a396af696e99c999d37a809ba3e00a0a4058a85057f113",
	"our older main, 12 October": "b0b9bffa231055231779881ef3377d55cc6939fa79a460a7c13b6c6a7d44345a",
	"0.20.0 to 0.20.49": "f3442aa9bfbd5df4fda73abcc47278f5b15d82cbd21b7c1ebebb2c2fa189cfb1",
};

const OWN = `version: 1
policies:
  - name: "my-own-block"
    action: run_command
    condition: "command contains my-own-marker"
    decision: block
    message: "Blocked by my own rule."
`;

const dirs: string[] = [];
const DATA_DIR_BEFORE = process.env.EIGHT_DATA_DIR;
afterEach(() => {
	if (DATA_DIR_BEFORE === undefined) Reflect.deleteProperty(process.env, "EIGHT_DATA_DIR");
	else process.env.EIGHT_DATA_DIR = DATA_DIR_BEFORE;
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** A data folder as an earlier release left it: its checksum, and the person's own rules. */
function home(stored: string, own?: string): string {
	const dir = mkdtempSync(join(tmpdir(), "policy-update-"));
	dirs.push(dir);
	writeFileSync(join(dir, "policy-checksum"), `${stored}\n`);
	if (own !== undefined) writeFileSync(join(dir, "policies.yaml"), own);
	return dir;
}

/** Ask a fresh engine over that folder: the module reads the folder when it loads. */
async function ask(dir: string, command: string): Promise<{ allowed: boolean; reason?: string }> {
	process.env.EIGHT_DATA_DIR = dir;
	const engine = await import(`./policy-engine.js?update=${Math.random()}`);
	return engine.evaluatePolicy("run_command", { command });
}

describe("after an update from an earlier release", () => {
	for (const [release, stored] of Object.entries(STORED)) {
		test(`${release}: a command runs, and the built-in rules still stop one`, async () => {
			const dir = home(stored);
			expect((await ask(dir, "echo hello")).allowed).toBe(true);
			const stopped = await ask(dir, "git reset --hard");
			expect(stopped.allowed).toBe(false);
			expect(stopped.reason).not.toContain("integrity");
			// Left as it was, so an older 8gent on the same machine still finds its own.
			expect(readFileSync(join(dir, "policy-checksum"), "utf-8")).toBe(`${stored}\n`);
		});
	}

	for (const old of [...SHIPPED_POLICY_TEXTS, CURRENT]) {
		const name = sha(old).slice(0, 12);
		test(`${name} with rules of your own, unchanged: they still apply`, async () => {
			const dir = home(sha(`${old}\n---\n${OWN}`), OWN);
			expect((await ask(dir, "echo hello")).allowed).toBe(true);
			expect((await ask(dir, "echo my-own-marker")).reason).toContain("Blocked by my own rule.");
		});

		test(`${name}: your own rules changed, added or removed since are refused`, async () => {
			const loosened = OWN.replace("decision: block", "decision: allow");
			const changed = home(sha(`${old}\n---\n${OWN}`), loosened);
			const added = home(sha(old), OWN);
			const removed = home(sha(`${old}\n---\n${OWN}`), OWN);
			unlinkSync(join(removed, "policies.yaml"));
			for (const dir of [changed, added, removed]) {
				const answer = await ask(dir, "echo hello");
				expect(answer.allowed).toBe(false);
				expect(answer.reason).toContain("Policy integrity check failed");
			}
		});
	}

	test("a checksum no release ever wrote is refused", async () => {
		for (const stored of ["0".repeat(64), sha(`${CURRENT}\n`), ""]) {
			expect((await ask(home(stored), "echo hello")).allowed).toBe(false);
		}
	});

	test("built-in rules edited in a source checkout do not pass as an update", () => {
		const stored = sha(SHIPPED_POLICY_TEXTS[0] ?? "");
		const edited = CURRENT.replace("decision: block", "decision: allow");
		expect(isUpdateFromShipped(stored, [CURRENT])).toBe(true);
		expect(isUpdateFromShipped(stored, [edited])).toBe(false);
		expect(isUpdateFromShipped(stored, [])).toBe(false);
	});
});

describe("the refusal says what happened and what to do", () => {
	const old = SHIPPED_POLICY_TEXTS[1] ?? "";
	const withOwn = sha(`${old}\n---\n${OWN}`);
	const cases = {
		changed: {
			make: () => home(withOwn, OWN.replace("decision: block", "decision: allow")),
			says: [
				"may have changed since 8gent first read it:",
				"another version of 8gent was used here before.",
				"8gent cannot tell which.",
				"If it was NEITHER of these, or you are not sure: do not run that command.",
			],
			ifYou:
				"If YOU changed it, or used another version of 8gent here:\nopen the file and check it says what you want.",
			ifNot: "Put the file back as it was, then start 8gent again.",
		},
		added: {
			make: () => home(sha(old), OWN),
			says: [
				"There is a new file that says what 8gent may do on this computer:",
				"If it was NOT you, or you are not sure: do not run that command.",
			],
			ifYou: "If YOU added it:\nopen the file and check it says what you want.",
			ifNot: "Move that file somewhere else, then start 8gent again.",
		},
		removed: {
			make: () => home(withOwn),
			says: [
				"may be missing:",
				"if you never had one, and another version of 8gent was used here before.",
				"8gent cannot tell which.",
				"If you HAD one and did not remove it, or you are not sure: do not run that command.",
			],
			ifYou: "If YOU removed it, or never had one:\nbe sure you want only 8gent's built-in rules.",
			ifNot: "Put the file back, then start 8gent again.",
		},
	};
	/** The command as a person copies it: the whole line, whatever is on it. */
	const givenCommand = (reason = "") => /^(?:rm|del) .*$/m.exec(reason)?.[0] ?? "";

	for (const [name, { make, says, ifYou, ifNot }] of Object.entries(cases)) {
		test(`rules ${name}: names the file, the reason, and the way out`, async () => {
			const dir = make();
			const { allowed, reason = "" } = await ask(dir, "echo hello");
			expect(allowed).toBe(false);
			const lines = reason.split("\n");
			expect(lines[0]).toBe("8gent has stopped, and every tool is off.");
			expect(lines[2]).toBe(join(dir, "policies.yaml"));
			for (const words of [...says, ifYou, ifNot]) expect(reason).toContain(words);
			expect(reason).toContain("do not run that command");
			expect(reason).toContain("8gent cannot do this for you.");
			// Look first, delete second, and the other way out after it.
			const at = [ifYou, givenCommand(reason), ifNot].map((words) => reason.indexOf(words));
			expect(at).toEqual([...at].sort((a, b) => a - b));
		});

		test(`rules ${name}: the command stands alone, also where a chat joins lines`, async () => {
			const dir = make();
			const { reason = "" } = await ask(dir, "echo hello");
			const paragraphs = reason.split("\n\n");
			expect(paragraphs).toContain(`rm '${join(dir, "policy-checksum")}'`);
		});

		test(`rules ${name}: the command is refused to 8gent, and works for the person`, async () => {
			const dir = make();
			const record = join(dir, "policy-checksum");
			const command = givenCommand((await ask(dir, "echo hello")).reason);
			expect(command).toContain("policy-checksum");

			process.env.EIGHT_DATA_DIR = dir;
			const engine = await import(`./policy-engine.js?update=${Math.random()}`);
			for (const [action, context] of [
				["run_command", { command, attended: true }],
				["run_command", { command, attended: false }],
				["delete_file", { path: record }],
				["write_file", { path: record, content: "" }],
			]) {
				expect(engine.evaluatePolicy(action, context).allowed).toBe(false);
			}
			expect(existsSync(record)).toBe(true);

			execSync(command, { stdio: "pipe" });
			expect(existsSync(record)).toBe(false);
			// The first start records the rules as they are now, and the next one accepts them.
			expect((await ask(dir, "echo hello")).allowed).toBe(true);
			expect((await ask(dir, "echo hello")).allowed).toBe(true);
		});
	}

	const edited = CURRENT.replace("decision: block", "decision: allow");
	const FROM_SOURCE = "/code/packages/permissions/default-policies.yaml";
	const message = (stored: string, texts: string[], sourceFile: string | null = null) =>
		changedRulesMessage(stored, sha(texts.join("\n---\n")), texts, sourceFile);

	test("built-in rules edited, your own file not: your file is not blamed", () => {
		for (const reason of [message(withOwn, [edited, OWN]), message(sha(old), [edited])]) {
			expect(reason).toContain("The 8gent on this computer is not the one we released.");
			expect(reason).toContain("Your own rules have not changed.");
			expect(reason).toContain("install it again from 8gent.dev");
			expect(reason).toContain("Policy integrity check failed");
			// Deleting the record here would accept the edited built-in rules.
			expect(givenCommand(reason)).toBe("");
			expect(reason).not.toContain("policy-checksum");
		}
	});

	test("built-in rules edited, and your own file may be too: it says it cannot tell", () => {
		const reason = message(withOwn, [edited, `${OWN}# more\n`]);
		expect(reason).toContain("The 8gent on this computer is not the one we released.");
		expect(reason).toContain("cannot tell whether your own rules changed too");
		expect(givenCommand(reason)).toBe("");
	});

	test("built-in rules edited in the source code: names that file, sends nobody to install", () => {
		const reason = message(withOwn, [edited, OWN], FROM_SOURCE);
		expect(reason.split("\n")).toContain(FROM_SOURCE);
		expect(reason).toContain("If you did not change it, someone or something else may have.");
		expect(reason).toContain("Your own rules have not changed.");
		expect(reason).not.toContain("8gent.dev");
		expect(reason).not.toContain("policy-checksum");
		expect(givenCommand(reason)).toBe("");
		// These tests run from the source code, so the engine finds its own file by itself.
		const itself = changedRulesMessage(withOwn, sha(edited), [edited, OWN]);
		expect(itself.split("\n")).toContain(join(import.meta.dir, "default-policies.yaml"));
	});

	test("a record from an 8gent we do not know: your file is not said to be the cause", async () => {
		const { reason } = await ask(home(sha(`other rules\n---\n${OWN}`), OWN), "echo hello");
		expect(reason).toContain("another version of 8gent was used here before.");
	});

	test("in the usual folder the command is short enough for 40 columns", () => {
		const record = "/home/person/.8gent/policy-checksum";
		const short = "rm ~/.8gent/policy-checksum";
		expect(deleteRecordCommand(record, "/home/person", "/home/person")).toBe(short);
		// $HOME changed for 8gent only: ~ in the person's own terminal is another folder.
		expect(deleteRecordCommand(record, "/home/person", "/home/other")).toBe(`rm '${record}'`);
		expect(deleteRecordCommand("/data/policy-checksum", "/home/person", "/home/person")).toBe(
			"rm '/data/policy-checksum'",
		);
	});

	test("the model is told to pass it on, not to try another tool", () => {
		const dir = home("0".repeat(64));
		const gate = `const { ToolG8 } = await import(${JSON.stringify(join(import.meta.dir, "toolg8.ts"))});
			console.log(ToolG8.instance().gate("a", "run_command", { command: "ls" }).alternative);`;
		const env = { ...process.env, HOME: dir, EIGHT_DATA_DIR: dir };
		const out = execFileSync(process.execPath, ["-e", gate], { env, encoding: "utf-8" });
		expect(out).toContain("Tell the person this, word for word.");
		expect(out).not.toContain("read_file");
	});

	test("a folder name that is not plain: no command, the file is named instead", async () => {
		for (const name of ["it's $HOME `x`", "My Disk", "a\nb"]) {
			const dir = join(home("0".repeat(64)), name);
			mkdirSync(dir);
			const record = join(dir, "policy-checksum");
			writeFileSync(record, `${"0".repeat(64)}\n`);
			const { reason = "" } = await ask(dir, "echo hello");
			expect(givenCommand(reason)).toBe("");
			expect(reason).toContain(
				`\nThen close 8gent and delete 8gent's note of the old rules yourself:\n\n${record}\n\nDelete only that file.\n`,
			);
			expect(reason).toContain("do not delete 8gent's note.");
			expect(reason).not.toContain("command");
		}
	});

	test("Windows gets no command: a new line there ends it, and del would take a shorter path", () => {
		const home = "C:\\Users\\A Person";
		const record = `${home}\\.8gent\\policy-checksum`;
		expect(deleteRecordCommand(record, home, home, "win32")).toBeNull();
	});

	test("the command broken at any place, or copied in part, deletes no other file", () => {
		const root = home("0".repeat(64));
		const dir = join(root, "data-folder", "of_mine.d");
		mkdirSync(dir, { recursive: true });
		const record = join(dir, "policy-checksum");
		const command = deleteRecordCommand(record) ?? "";
		expect(command).toBe(`rm '${record}'`);
		// A file at every shorter path, where there is not a folder already.
		const baits: string[] = [];
		for (let end = root.length + 1; end < record.length; end++) {
			const bait = record.slice(0, end);
			if (existsSync(bait) || bait.endsWith("/")) continue;
			writeFileSync(bait, "keep");
			baits.push(bait);
		}
		expect(baits.length).toBeGreaterThan(20);
		writeFileSync(record, "keep");
		for (let at = 1; at < command.length; at++) {
			const [first, rest] = [command.slice(0, at), command.slice(at)];
			for (const pasted of [`${first}\n${rest}`, first]) {
				spawnSync("/bin/sh", ["-c", `${pasted}\n`], { cwd: dir, stdio: "ignore" });
			}
		}
		expect(baits.filter((bait) => !existsSync(bait))).toEqual([]);
		execSync(command, { stdio: "pipe" });
		expect(existsSync(record)).toBe(false);
	}, 30_000);
});

describe("the list of shipped rules files", () => {
	test("default-policies.yaml is the one this release names", () => {
		// Failing here? You changed the built-in rules. Copy the file as it was into
		// shipped-policies/, import it in policy-engine.ts, and set DEFAULT_POLICY_SHA256.
		expect(sha(CURRENT)).toBe(DEFAULT_POLICY_SHA256);
	});

	test("every shipped file is imported, unchanged, and named by its sha256", () => {
		const onDisk = readdirSync(OLD_DIR).sort();
		const named = onDisk.map((f) => sha(readFileSync(join(OLD_DIR, f), "utf-8")).slice(0, 12));
		expect(named.map((n) => `${n}.yaml`)).toEqual(onDisk);
		expect(SHIPPED_POLICY_TEXTS.map((t) => `${sha(t).slice(0, 12)}.yaml`).sort()).toEqual(onDisk);
	});

	test("every checksum a release wrote is covered", () => {
		const known = [...SHIPPED_POLICY_TEXTS.map(sha), DEFAULT_POLICY_SHA256];
		expect(Object.values(STORED).filter((s) => !known.includes(s))).toEqual([]);
		// This release's own checksum has its row too, so the next change of the rules cannot
		// drop the file it replaces without failing above.
		expect(Object.values(STORED)).toContain(DEFAULT_POLICY_SHA256);
	});
});
