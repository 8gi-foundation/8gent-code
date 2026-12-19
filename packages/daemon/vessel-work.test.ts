import { afterEach, beforeEach, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { TurnResult } from "./capped-turn";
import {
	type ForgeIssue,
	type VesselWorkConfig,
	type WorkDeps,
	forbiddenPath,
	listLabelledIssues,
	pickIssue,
	readVesselWorkConfig,
	readWorkState,
	vesselWorkTick,
	workIssue,
} from "./vessel-work";

const TOKEN = "forge-token-abcdef123456";
const cfg: VesselWorkConfig = {
	code: "8to",
	forgeUrl: "https://git.example.test",
	owner: "8gi-foundation",
	token: TOKEN,
	intervalMs: 1_800_000,
	maxTurns: 5,
	gitName: "vessel 8to",
	gitEmail: "8to@vessels.8gi.org",
};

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

test("config: off by default, and on only with a code and a token", () => {
	expect(readVesselWorkConfig({})).toBeNull();
	expect(readVesselWorkConfig({ EIGHT_VESSEL_WORK: "1", VESSEL_FORGE_TOKEN: "t" })).toHaveProperty(
		"error",
	);
	expect(
		readVesselWorkConfig({ EIGHT_VESSEL_WORK: "1", VESSEL_CODE: "main", VESSEL_FORGE_TOKEN: "t" }),
	).toHaveProperty("error");
	expect(readVesselWorkConfig({ EIGHT_VESSEL_WORK: "1", VESSEL_CODE: "8TO" })).toHaveProperty(
		"error",
	);
	const ok = readVesselWorkConfig({
		EIGHT_VESSEL_WORK: "1",
		VESSEL_CODE: "8TO",
		VESSEL_FORGE_TOKEN: "t",
	});
	expect(ok).toMatchObject({
		code: "8to",
		forgeUrl: "https://git.8gi.org",
		owner: "8gi-foundation",
	});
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
			const said = agent(dir);
			return {
				status: "ran",
				reply: typeof said === "string" ? said : "Changed README.md and read it back.",
				tokens: 10,
			};
		},
	};
}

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

test("a hook in the git dir never runs during the push", async () => {
	const marker = path.join(root, "hook-ran");
	const d = deps((dir) => {
		// Plant a hook where git would look by default; core.hooksPath=/dev/null ignores it.
		const gitDir = path.join(path.dirname(dir), "git");
		fs.writeFileSync(path.join(gitDir, "hooks", "pre-push"), `#!/bin/sh\ntouch ${marker}\n`, {
			mode: 0o755,
		});
		fs.appendFileSync(path.join(dir, "README.md"), "x\n");
	});
	expect((await workIssue(issue(4), d)).kind).toBe("pr");
	expect(fs.existsSync(marker)).toBe(false);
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
	expect(calls).toEqual([]);
});

test("a failed turn posts nothing and is tried again", async () => {
	const d = deps(() => {});
	d.runTurn = async () => ({ status: "error", reason: "no model call was recorded" });
	expect((await workIssue(issue(4), d)).kind).toBe("error");
	expect(readWorkState(path.join(root, "data"))).toEqual({});
	expect(calls).toEqual([]);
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
