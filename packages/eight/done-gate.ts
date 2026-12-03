/**
 * Done gate: a headless `8gent run` cannot report success while the project's own
 * build or test fails.
 *
 * SIGI baseline 2026-10 (Rust exercises, local 27B): the 8gent-code arm finished two
 * tasks with code that did not compile and still emitted `result/ok`. Nothing on the
 * `run --yes` path ran the project's build: the verify gate (#3550) is off by default
 * and counts a read_file as a check, and the commit gate (#3402) only fires on a
 * commit and only knows package.json test scripts, so a Cargo crate had no check at all.
 *
 * So the harness runs the project's check itself, through the agent's own gated
 * run_command, once before the agent starts (the baseline) and again after it answers
 * when the run changed files:
 *   - Cargo.toml: `cargo test` (compiles the crate and its tests, then runs them)
 *   - package.json test script: the commit gate's detected command
 *   - go.mod: `go test ./...`
 * Only a result worse than the baseline counts: green before and red now, or failures
 * the baseline did not have. That goes back to the model as a new message and the check
 * runs again, up to EIGHT_DONE_GATE_ATTEMPTS fix rounds (default 2); still worse ends the
 * run as a failure. Red before and no new failures is reported as pre-existing and the
 * run succeeds, so a docs edit in an already-red repo is not sent off to "fix" tests.
 * Pre-existing needs failures recognised on both sides (cargo, rustc, bun, go, tsc);
 * red to red on any other runner is reported as unverified, exit 0.
 * A check (before or after) that times out or cannot start makes the result unverified,
 * never green. Checks run with a scrubbed environment (no credential variables) and only
 * when the run has --yes, until run_command has an OS sandbox (#3612).
 * EIGHT_DONE_GATE=0 turns it off; EIGHT_DONE_GATE_TIMEOUT_SEC bounds each
 * check run (default and ceiling 300).
 */

import { createHash } from "node:crypto";
import { existsSync, lstatSync, readFileSync, readdirSync } from "node:fs";
import * as path from "node:path";
import { firstFailure } from "../orchestration/verify-scope";
import { detectTestCommand } from "./commit-gate";
import { scrub } from "./secret-scanner";

export const DONE_GATE_TAG = "[DONE GATE]";
const TAIL_CHARS = 4000;
const MAX_FILES = 20_000;
const SKIP_DIRS = new Set([".git", ".8gent", "node_modules", "target", "dist", "build", ".next"]);

type Env = Record<string, string | undefined>;

/** Runs one check command through the agent's gated run_command, with this environment. */
export type GateRun = (command: string, timeoutSec: number, env: Env) => Promise<string>;

// A name segment that marks a credential: OPENROUTER_API_KEY, GH_TOKEN, CLIENT_SECRET,
// DB_PASSWORD, AWS_ACCESS_KEY_ID, GOOGLE_APPLICATION_CREDENTIALS, ...
const SECRET_NAME =
	/(^|_)(KEY|KEYS|APIKEY|TOKEN|TOKENS|SECRET|SECRETS|PASSWORD|PASSWD|PASS|CREDENTIAL|CREDENTIALS|PAT|AUTH)(_|$)/i;

// npm's camelCase auth settings: npm_config__authToken, npm_config_//host/:_authToken.
const AUTH_NAME = /_auth/i;
// A URL carrying user:pass@ (proxy or database URLs). Dropping a proxy URL can stop a
// build that needs the network behind that proxy; a credential leak is the worse failure.
const URL_CREDENTIALS = /[a-z][a-z0-9+.-]*:\/\/[^\s/@:]+:[^\s/@]*@/i;

/**
 * The environment a gate check runs with: the parent's, minus every variable whose
 * name marks a credential (including npm's _auth settings), whose value holds a URL with
 * credentials, or whose value the secret scanner recognises as one. The
 * check runs repo code (build scripts, test scripts) the model never chose, so provider
 * keys and tokens must not reach it. PATH, HOME and the toolchain variables (CARGO_*,
 * RUSTUP_*, GO*, npm_config_*) stay.
 */
export function scrubbedEnv(env: Env): Env {
	const out: Env = {};
	for (const [k, v] of Object.entries(env)) {
		if (SECRET_NAME.test(k) || AUTH_NAME.test(k)) continue;
		if (v && (URL_CREDENTIALS.test(v) || scrub(v).scrubbed !== v)) continue;
		out[k] = v;
	}
	return out;
}

export function doneGateEnabled(env: Env = process.env): boolean {
	return env.EIGHT_DONE_GATE?.trim() !== "0";
}

/** Fix rounds after the first red check. Default 2, 0 to 5. */
export function doneGateAttempts(env: Env = process.env): number {
	const n = Number(env.EIGHT_DONE_GATE_ATTEMPTS?.trim());
	return env.EIGHT_DONE_GATE_ATTEMPTS?.trim() && Number.isInteger(n) && n >= 0 ? Math.min(n, 5) : 2;
}

/** Bound on one check run, seconds. Default and ceiling 300, run_command's own cap. */
export function doneGateTimeoutSec(env: Env = process.env): number {
	const n = Number(env.EIGHT_DONE_GATE_TIMEOUT_SEC?.trim());
	return Number.isFinite(n) && n > 0 ? Math.min(n, 300) : 300;
}

/** The command that builds and tests this project, or null when none is known. */
export function detectProjectCheck(cwd: string): string | null {
	if (existsSync(path.join(cwd, "Cargo.toml"))) return "cargo test";
	const test = detectTestCommand(cwd);
	if (test) return test;
	if (existsSync(path.join(cwd, "go.mod"))) return "go test ./...";
	return null;
}

/**
 * Path, size and mtime of every file under cwd, hashed; build output and VCS dirs
 * skipped. Compared before and after a run to tell whether the run changed anything.
 * Past MAX_FILES it returns a unique value, so a huge tree always counts as changed.
 */
export function projectFingerprint(cwd: string): string {
	const h = createHash("sha256");
	let files = 0;
	const walk = (dir: string): boolean => {
		let names: string[];
		try {
			names = readdirSync(dir).sort();
		} catch {
			return true;
		}
		for (const name of names) {
			const abs = path.join(dir, name);
			let st: ReturnType<typeof lstatSync>;
			try {
				// lstat: a symlink is hashed as itself, never followed out of the project.
				st = lstatSync(abs);
			} catch {
				continue;
			}
			if (st.isDirectory()) {
				if (SKIP_DIRS.has(name)) continue;
				if (!walk(abs)) return false;
			} else {
				if (++files > MAX_FILES) return false;
				h.update(`${path.relative(cwd, abs)}\0${st.size}\0${st.mtimeMs}\0`);
			}
		}
		return true;
	};
	return walk(cwd) ? h.digest("hex") : `over-limit-${Date.now()}-${Math.random()}`;
}

export type CheckRead =
	| { kind: "pass" }
	| { kind: "fail"; firstFailure: string; tail: string }
	| { kind: "unverified"; reason: string };

export type Baseline = {
	command: string | null;
	/** Every check the baseline ran: the user gates first, then the autodetected one. */
	commands?: readonly string[];
	outcome?: CheckOutcome;
	skipped?: string;
};

/** Read run_command's output the way the commit gate does: only a clean exit is green. */
export function readCheck(output: string, timeoutSec: number): CheckRead {
	const text = output.trimStart();
	const exit = /^Exit code (-?\d+|null):\n?/.exec(text);
	if (exit) {
		const body = scrub(text.slice(exit[0].length)).scrubbed;
		const cannotStart = body
			.split("\n")
			.map((l) => l.trim())
			.find((l) => /not found|cannot execute/i.test(l));
		if ((exit[1] === "126" || exit[1] === "127") && cannotStart)
			return { kind: "unverified", reason: `could not run (${cannotStart.slice(0, 200)})` };
		const tail = body.length > TAIL_CHARS ? `...\n${body.slice(-TAIL_CHARS)}` : body;
		// rustc's own diagnostic ("error[E0308]: mismatched types") names the cause;
		// cargo's closing "error: could not compile" does not, so prefer it.
		const rustc = body
			.split("\n")
			.map((l) => l.trim())
			.find((l) => /^error\[E\d+\]:/.test(l));
		const first = rustc ? rustc.slice(0, 200) : firstFailure(body);
		return { kind: "fail", firstFailure: first, tail: tail.trimEnd() };
	}
	if (text.startsWith("TIMEOUT after"))
		return { kind: "unverified", reason: `did not finish in ${timeoutSec}s` };
	if (!text || text.startsWith("[") || text.startsWith("Error")) {
		const first = scrub(text.split("\n")[0] || "no output").scrubbed.slice(0, 200);
		return { kind: "unverified", reason: `could not run (${first})` };
	}
	return { kind: "pass" };
}

/**
 * What identifies each failure in a check's output, as a count per signature. Line
 * numbers are dropped (they move with every edit); the file is kept when the next
 * line names it. Compared baseline vs after to tell "got worse" from "was already red".
 */
export function failureSignatures(output: string): Map<string, number> {
	const lines = output.split("\n").map((l) => l.trim());
	const sigs = new Map<string, number>();
	const add = (k: string) => sigs.set(k, (sigs.get(k) ?? 0) + 1);
	for (let i = 0; i < lines.length; i++) {
		const l = lines[i];
		const rustc = /^error(\[E\d+\]: .*)$/.exec(l);
		const cargoTest = /^test (\S+) \.\.\. FAILED$/.exec(l);
		const bun = /^\(fail\) (.+?)(?: \[[\d.]+m?s\])?$/.exec(l);
		const go = /^--- FAIL: (\S+)/.exec(l);
		const tsc = /^(.+?)\(\d+,\d+\): error (TS\d+): (.*)$/.exec(l);
		if (rustc) {
			const at = /^--> (.+?):\d+/.exec(lines[i + 1] ?? "");
			add(`rustc ${rustc[1]}${at ? ` @ ${at[1]}` : ""}`);
		} else if (cargoTest) add(`cargo test ${cargoTest[1]}`);
		else if (bun) add(`bun ${bun[1]}`);
		else if (go) add(`go ${go[1]}`);
		else if (tsc) add(`tsc ${tsc[1]} ${tsc[2]}: ${tsc[3]}`);
	}
	return sigs;
}

/** Signatures whose count went up from `before` to `after`. */
export function newFailures(before: Map<string, number>, after: Map<string, number>): string[] {
	return [...after].filter(([k, n]) => n > (before.get(k) ?? 0)).map(([k]) => k);
}

export function fixMessage(
	command: string,
	red: { firstFailure: string; tail: string },
	introduced: readonly string[] = [],
): string {
	return [
		`${DONE_GATE_TAG} You are not done: \`${command}\` fails in this project.`,
		...(introduced.length
			? [
					`It was already failing before you started, but these failures are new: ${introduced.slice(0, 10).join("; ")}`,
				]
			: []),
		"Fix the code so it builds and the tests pass, run the command yourself to confirm,",
		'then reply with your final summary starting with "DONE:".',
		`First failure: ${red.firstFailure}`,
		"",
		red.tail,
	].join("\n");
}

export type CheckOutcome = { read: CheckRead; signatures: Map<string, number> };

/** The project check before the agent runs: what "not worse" is measured against. */
export type Baseline =
	| { command: string; outcome: CheckOutcome }
	| { command: string; skipped: string }
	| { command: null };

async function runCheck(
	run: GateRun,
	command: string,
	timeoutSec: number,
	env: Env,
): Promise<CheckOutcome> {
	const output = await run(command, timeoutSec, scrubbedEnv(env));
	const read = readCheck(output, timeoutSec);
	// Signatures reach the model (fixMessage), so they come from scrubbed output.
	const signatures = read.kind === "fail" ? failureSignatures(scrub(output).scrubbed) : new Map();
	return { read, signatures };
}

	/**
	 * User-supplied completion gates (copied from prime's --autonomous-gate): every
	 * command must exit clean for the run to be done. Runs each and merges the
	 * outcomes: fail if ANY fails (the first failure names its gate), unverified
	 * propagates, pass only when ALL pass. One GateRun per command, so each gate
	 * gets the full timeout and the scrubbed environment.
	 */
	export async function runAllChecks(
		run: GateRun,
		commands: readonly string[],
		timeoutSec: number,
		env: Env,
	): Promise<CheckOutcome> {
		let firstFailure: string | null = null;
		const signatures = new Map<string, number>();
		for (const command of commands) {
			const outcome = await runCheck(run, command, timeoutSec, env);
			if (outcome.read.kind === "fail") {
				if (firstFailure === null)
					firstFailure = `${command}: ${outcome.read.firstFailure}`;
				for (const [sig, n] of outcome.signatures)
					signatures.set(sig, (signatures.get(sig) ?? 0) + n);
			} else if (outcome.read.kind === "unverified" && firstFailure === null) {
				return { read: outcome.read, signatures: outcome.signatures };
			}
		}
		if (firstFailure !== null)
			return {
				read: { kind: "fail", firstFailure, tail: "one or more gates failed" },
				signatures,
			};
		return { read: { kind: "pass" }, signatures: new Map() };
	}

/** One shell command cut into the simple commands it runs: `cd x && bun test 2>&1 | tail` -> ["cd x", "bun test"]. */
function simpleCommands(command: string): string[] {
	const out: string[] = [];
	for (const seg of command.split(/&&|\|\||;|\n/)) {
		const tokens: string[] = [];
		const words = (seg.split("|")[0] ?? "").trim().split(/\s+/).filter(Boolean);
		for (let i = 0; i < words.length; i++) {
			const w = words[i];
			if (/^\d*>>?&\d+$/.test(w) || /^\d*>>?\S+$/.test(w)) continue; // 2>&1, >out
			if (/^\d*>>?$/.test(w)) {
				i++; // `2> file`: drop the target too
				continue;
			}
			if (tokens.length === 0 && /^[A-Za-z_][A-Za-z0-9_]*=/.test(w)) continue; // FOO=1 bun test
			tokens.push(w);
		}
		if (tokens.length) out.push(tokens.join(" "));
	}
	return out;
}

export const MAX_RAN_COMMANDS = 200;
export const MAX_RAN_COMMAND_CHARS = 2000;

/** Remember a command the model ran: newest 200 kept, each cut to 2000 characters. */
export function recordRanCommand(list: string[], command: string): void {
	list.push(command.slice(0, MAX_RAN_COMMAND_CHARS));
	if (list.length > MAX_RAN_COMMANDS) list.shift();
}

const PM_TEST = /^(bun run|npm|npm run|pnpm|pnpm run|yarn|yarn run) test$|^npm t$/;

/**
 * True when `ran` (commands the model ran itself this run) includes this project's check
 * under another spelling. `bun test`, `bun run test`, `npm test`, `pnpm test`, `yarn test`
 * all run the package's test script, so they are the same check as each other; a bare
 * runner (`bun test`, `pytest`, `cargo test`, `go test ./...`) is the same check when the
 * script resolves to it (or, for cargo and go, when it is the check itself).
 */
export function ranEquivalentCheck(
	ran: readonly string[],
	checkCommand: string,
	cwd: string,
): boolean {
	let script = "";
	try {
		const s = JSON.parse(readFileSync(path.join(cwd, "package.json"), "utf-8"))?.scripts?.test;
		if (typeof s === "string") script = s.trim().replace(/\s+/g, " ");
	} catch {
		/* no package.json: only the literal forms below can match */
	}
	const wanted = new Set<string>([checkCommand.trim()]);
	if (PM_TEST.test(checkCommand.trim())) {
		if (script) wanted.add(script);
	}
	for (const cmd of ran) {
		for (const seg of simpleCommands(cmd)) {
			if (wanted.has(seg)) return true;
			if (PM_TEST.test(seg) && PM_TEST.test(checkCommand.trim())) return true;
		}
	}
	return false;
}

export const NEEDS_YES = "done gate skipped (needs --yes)";

/**
 * Run the project check once before the agent starts. Costs one check run, bounded by
 * the same EIGHT_DONE_GATE_TIMEOUT_SEC cap. No check when the gate is off or no command
 * is known. Without consent (the run had no --yes) nothing runs: the check executes repo
 * code, so until run_command has an OS sandbox it needs the same consent as an
 * autonomous shell.
 */
export async function baselineCheck(opts: {
	cwd: string;
	run: GateRun;
	consent: boolean;
	env?: Env;
	/** User-supplied completion gates (copied from prime's --autonomous-gate). */
	gateCommands?: readonly string[];
}): Promise<Baseline> {
	const env = opts.env ?? process.env;
	if (!doneGateEnabled(env)) return { command: null };
	const detected = detectProjectCheck(opts.cwd);
	const commands = [...(opts.gateCommands ?? []), ...(detected ? [detected] : [])];
	if (commands.length === 0) return { command: null };
	// The display names every check the verdict ran, joined the way a shell would.
	const command = commands.join(" && ");
	if (!opts.consent) return { command, skipped: NEEDS_YES };
	const outcome = await runAllChecks(opts.run, commands, doneGateTimeoutSec(env), env);
	return { command, commands, outcome };
}

export type DoneVerdict = {
	/**
	 * pass: green after the run. fail: worse than before and not fixed in budget.
	 * pre-existing: red, but no failure the baseline did not already have.
	 * unverified: a check (baseline or after) timed out or could not run.
	 * skipped: gate off, no known check, or the run changed nothing.
	 */
	status: "pass" | "fail" | "pre-existing" | "unverified" | "skipped";
	command?: string;
	/** Fix rounds sent to the model. */
	fixRounds: number;
	detail?: string;
	finalText: string;
};

/**
 * Run the project's check after the agent answered and compare with the baseline. Only a
 * result worse than the baseline (green before and red now, or new failures) goes back
 * to the model through `chat`, within the attempt budget.
 */
export async function finishWithProjectCheck(opts: {
	baseline: Baseline;
	changed: boolean;
	finalText: string;
	run: GateRun;
	chat: (message: string) => Promise<string>;
	env?: Env;
	/** The same user gates the baseline ran - the after-check must match it. */
	gateCommands?: readonly string[];
}): Promise<DoneVerdict> {
	const env = opts.env ?? process.env;
	let finalText = opts.finalText;
	const { baseline } = opts;
	if (baseline.command === null || !opts.changed)
		return { status: "skipped", fixRounds: 0, finalText };
	if ("skipped" in baseline)
		return {
			status: "skipped",
			command: baseline.command,
			fixRounds: 0,
			detail: baseline.skipped,
			finalText,
		};
	const { command } = baseline;
	const before = baseline.outcome.read;
	if (before.kind === "unverified")
		return {
			status: "unverified",
			command,
			fixRounds: 0,
			detail: `\`${command}\` ${before.reason} before the run, so the result cannot be compared`,
			finalText,
		};
	const attempts = doneGateAttempts(env);
	const timeoutSec = doneGateTimeoutSec(env);
	const commands = [...(baseline.commands ?? [command]), ...(opts.gateCommands ?? [])];
	for (let round = 0; ; round++) {
		const { read, signatures } = await runAllChecks(opts.run, commands, timeoutSec, env);
		if (read.kind === "pass") return { status: "pass", command, fixRounds: round, finalText };
		if (read.kind === "unverified")
			return {
				status: "unverified",
				command,
				fixRounds: round,
				detail: `\`${command}\` ${read.reason}`,
				finalText,
			};
		let added: string[] = [];
		if (before.kind === "fail") {
			// Comparing needs failures recognised on both sides. Output from a runner the
			// gate cannot parse (jest, vitest, mocha, free text) proves nothing either way.
			if (baseline.outcome.signatures.size === 0 || signatures.size === 0)
				return {
					status: "unverified",
					command,
					fixRounds: round,
					detail: `\`${command}\` was already failing before this run; could not tell whether this run added failures`,
					finalText,
				};
			added = newFailures(baseline.outcome.signatures, signatures);
			// Both sides parsed and every failure now was there before: not this run's doing.
			if (added.length === 0)
				return {
					status: "pre-existing",
					command,
					fixRounds: round,
					detail: `\`${command}\` was already failing before this run (${before.firstFailure}); pre-existing failures, not caused by this run`,
					finalText,
				};
		}
		if (round >= attempts)
			return {
				status: "fail",
				command,
				fixRounds: round,
				detail: `\`${command}\` still fails: ${read.firstFailure}`,
				finalText,
			};
		finalText = await opts.chat(fixMessage(command, read, added));
	}
}

/**
 * The line a reader sees under the final answer, or null when there is nothing to say.
 * `ran` is what the model ran itself: a skipped gate stays silent when the model already
 * ran the project's check under another spelling (#4712).
 */
export function verdictNotice(
	v: DoneVerdict,
	ran: readonly string[] = [],
	cwd = process.cwd(),
): string | null {
	if (v.status === "skipped" && v.command && ranEquivalentCheck(ran, v.command, cwd)) return null;
	switch (v.status) {
		case "fail":
			return `${DONE_GATE_TAG} FAILED: ${v.detail}. This run did not leave the project building and passing.`;
		case "unverified":
			return `${DONE_GATE_TAG} NOT VERIFIED: ${v.detail}. The project's build and tests were not confirmed.`;
		case "pre-existing":
			return `${DONE_GATE_TAG} ${v.detail}.`;
		case "skipped":
			return v.detail ? `${DONE_GATE_TAG} ${v.detail}: \`${v.command}\` was not run.` : null;
		default:
			return null;
	}
}
