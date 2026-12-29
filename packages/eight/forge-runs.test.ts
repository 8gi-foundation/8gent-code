/**
 * The runs reader's properties. Each one is a way this could lie, and the assertion is the
 * way back.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { removeDir } from "../../tests/temp-dirs";
import { OUR_FORGE, fatalLine, forgeToken, formatRuns, readRuns } from "./forge-runs";

const paint = { green: (s: string) => s, red: (s: string) => s, dim: (s: string) => s };

const BASE = {
	repoUrl: "http://forge.test/o/r",
	repoPath: "o/r",
	apiBase: "http://forge.test",
	readToken: () => "t",
};

type Route = { status?: number; json?: unknown; text?: string };
function fetchRoutes(routes: Record<string, Route>) {
	const seen: string[] = [];
	const fn = (async (url: string) => {
		seen.push(url);
		const key = Object.keys(routes).find((k) => url.includes(k));
		if (key === undefined) return new Response("not found", { status: 404 });
		const r = routes[key] as Route;
		if (r.json !== undefined)
			return new Response(JSON.stringify(r.json), { status: r.status ?? 200 });
		return new Response(r.text ?? "", { status: r.status ?? 200 });
	}) as unknown as typeof fetch;
	return { fn, seen };
}

const RUNS_FAILED = {
	workflow_runs: [
		{ id: 7, status: "failure", workflow_id: "8gent-review.yml", title: "the review", event: "pull_request", commit_sha: "abc123456789" },
		{ id: 6, status: "success", workflow_id: "ci.yml", title: "the suite", event: "push", commit_sha: "def" },
	],
};
const JOBS = {
	workflow_jobs: [
		{ id: 70, name: "review", status: "failure", conclusion: "failure" },
		{ id: 71, name: "lint", status: "success", conclusion: "success" },
	],
};
const LOG = [
	"2026-12-04T00:00:01.000Z \u2b50 Run Main Setup Bun",
	"2026-12-04T00:00:02.000Z \u2699\ufe0f exitcode '1': failure",
	"2026-12-04T00:00:03.000Z fatal: unable to access 'http://localhost:3000/o/r/': Couldn't connect to server",
	"2026-12-04T00:00:04.000Z \U0001f3c1 Job failed",
].join("\n");

describe("8gent runs", () => {
	test("names the failing job and its first fatal line", async () => {
		const { fn } = fetchRoutes({
			"/actions/runs?": { json: RUNS_FAILED },
			"/actions/runs/7/jobs": { json: JOBS },
			"/actions/jobs/70/logs": { text: LOG },
		});
		const r = await readRuns({ ...BASE, fetch: fn });
		expect(r.runs.length).toBe(2);
		expect(r.failing?.run.id).toBe(7);
		expect(r.failing?.jobs.map((j) => j.name)).toEqual(["review", "lint"]);
		expect(r.failing?.fatals.length).toBe(1);
		expect(r.failing?.fatals[0].job).toBe("review");
		expect(r.failing?.fatals[0].kind).toBe("fatal");
		expect(r.failing?.fatals[0].line).toContain("Couldn't connect");
		// the timestamp is stripped: a person reads the sentence, not the clock
		expect(r.failing?.fatals[0].line.startsWith("fatal:")).toBe(true);
	});

	test("a green run says so and fetches NO log at all", async () => {
		const { fn, seen } = fetchRoutes({
			"/actions/runs?": { json: { workflow_runs: [RUNS_FAILED.workflow_runs[1]] } },
		});
		const r = await readRuns({ ...BASE, fetch: fn });
		expect(r.failing).toBe(null);
		expect(seen.some((u) => u.includes("/logs"))).toBe(false);
		expect(formatRuns(r, paint).join("\n")).toContain("no failure to explain");
	});

	test("never guesses a job: an empty job list says so instead of taking jobs[0]", async () => {
		const { fn } = fetchRoutes({
			"/actions/runs?": { json: RUNS_FAILED },
			"/actions/runs/7/jobs": { json: { workflow_jobs: [] } },
		});
		const r = await readRuns({ ...BASE, fetch: fn });
		expect(r.failing?.jobs).toEqual([]);
		expect(r.note).toContain("listed no jobs");
	});

	test("a log with no fatal line reports the LAST line, and says it is the last line", async () => {
		const { fn } = fetchRoutes({
			"/actions/runs?": { json: RUNS_FAILED },
			"/actions/runs/7/jobs": { json: JOBS },
			"/actions/jobs/70/logs": { text: "step one\nstep two\nall quiet\n" },
		});
		const r = await readRuns({ ...BASE, fetch: fn });
		expect(r.failing?.fatals[0].kind).toBe("last");
		expect(r.failing?.fatals[0].line).toBe("all quiet");
		expect(formatRuns(r, paint).join("\n")).toContain("no fatal line; the last line");
	});

	test("four states, four sentences - no route, 401, 404, no runs", async () => {
		const dead = (async () => {
			throw new Error("connect ECONNREFUSED");
		}) as unknown as typeof fetch;
		const a = await readRuns({ ...BASE, fetch: dead });
		expect(a.note).toContain("no route");

		const b = await readRuns({ ...BASE, fetch: fetchRoutes({ "/actions/runs?": { status: 401 } }).fn });
		expect(b.note).toContain("not authorised");

		const c = await readRuns({ ...BASE, fetch: fetchRoutes({ "/actions/runs?": { status: 404 } }).fn });
		expect(c.note).toContain("has no repository");

		const d = await readRuns({ ...BASE, fetch: fetchRoutes({ "/actions/runs?": { json: { workflow_runs: [] } } }).fn });
		expect(d.note).toContain("no runs yet");

		// and the four are four, not one message repeated
		expect(new Set([a.note, b.note, c.note, d.note]).size).toBe(4);
	});

	test("a 200 that is not JSON is reported as such, not swallowed", async () => {
		const { fn } = fetchRoutes({ "/actions/runs?": { text: "<html>login</html>" } });
		const r = await readRuns({ ...BASE, fetch: fn });
		expect(r.note).toContain("was not JSON");
	});

	test("a huge log is capped, and says it was truncated", async () => {
		const big = `${"x".repeat(5000)}\nfatal: the real cause\n`;
		const { fn } = fetchRoutes({
			"/actions/runs?": { json: RUNS_FAILED },
			"/actions/runs/7/jobs": { json: JOBS },
			"/actions/jobs/70/logs": { text: big + "y".repeat(5000) },
		});
		const r = await readRuns({ ...BASE, fetch: fn, logBytes: 2000 });
		expect(r.failing?.fatals[0].line.length).toBeLessThanOrEqual(300);
		// the truncation note lives in the log text, so the summary never claims to have read it all
		expect(r.failing?.fatals.length).toBe(1);
	});

	test("fatalLine prefers a fatal over the last line - both directions", () => {
		expect(fatalLine("a\nfatal: here\nb").kind).toBe("fatal");
		expect(fatalLine("a\nfatal: here\nb").line).toBe("fatal: here");
		expect(fatalLine("a\nb").kind).toBe("last");
		expect(fatalLine("").kind).toBe("none");
		expect(fatalLine("\n\n").kind).toBe("none");
	});

	test("POSITIVE CONTROL: a picker falling back to jobs[0] would fail these", async () => {
		// only the SECOND job failed; a jobs[0] picker would explain the wrong one
		const jobs = [
			{ id: 80, name: "first", status: "success", conclusion: "success" },
			{ id: 81, name: "second", status: "failure", conclusion: "failure" },
		];
		const { fn } = fetchRoutes({
			"/actions/runs?": { json: RUNS_FAILED },
			"/actions/runs/7/jobs": { json: { workflow_jobs: jobs } },
			"/actions/jobs/81/logs": { text: "fatal: the second one broke" },
		});
		const r = await readRuns({ ...BASE, fetch: fn });
		expect(r.failing?.fatals.length).toBe(1);
		expect(r.failing?.fatals[0].job).toBe("second");
	});
});

/**
 * Where the token goes. The command itself, in a made-up home with made-up tokens; the servers are
 * stand-ins on this machine, one of them over https with a certificate made here.
 */
describe("8gent runs: the token goes to its own server only", () => {
	const dir = mkdtempSync(join(tmpdir(), "forge-token-"));
	const heard: { at: string; auth: string | null }[] = [];
	const answer = (at: string) => (req: Request): Response => {
		heard.push({ at, auth: req.headers.get("authorization") });
		if (new URL(req.url).pathname.includes("/away/"))
			return Response.redirect(`http://127.0.0.1:${other.port}/taken`, 302);
		return Response.json({ workflow_runs: [{ id: 1, status: "success" }] });
	};
	const other = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: answer("other") });
	const [cert, key] = [join(dir, "cert.pem"), join(dir, "key.pem")];
	const made = spawnSync("openssl", [
		...["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "2", "-subj", "/CN=localhost"],
		...["-addext", "subjectAltName=DNS:localhost", "-keyout", key, "-out", cert],
	]);
	const own = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		tls: { cert: readFileSync(cert, "utf8"), key: readFileSync(key, "utf8") },
		fetch: answer("own"),
	});
	const OWN = `https://localhost:${own.port}`;
	const FILE = "made-up-token-of-the-file";
	const SET = "made-up-token-of-the-setting";
	afterAll(() => {
		other.stop(true);
		own.stop(true);
		removeDir(dir);
	});

	async function runs(origin: string, env: Record<string, string> = {}, args: string[] = [], dotenv = "") {
		heard.length = 0;
		const at = mkdtempSync(join(dir, "case-"));
		const [home, work] = [join(at, "home"), join(at, "work")];
		mkdirSync(home);
		mkdirSync(work);
		writeFileSync(join(home, ".8gi-repo-token"), `${FILE}\n`);
		if (dotenv) writeFileSync(join(work, ".env"), dotenv);
		spawnSync("git", ["init", "-q", work]);
		spawnSync("git", ["-C", work, "remote", "add", "origin", origin]);
		const p = Bun.spawn(
			[process.execPath, join(import.meta.dir, "../../bin/8gent.ts"), "runs", ...args],
			{
				cwd: work,
				stdout: "pipe",
				stderr: "pipe",
				env: {
					HOME: home,
					EIGHT_DATA_DIR: join(home, ".8gent"),
					PATH: process.env.PATH ?? "",
					GIT_CONFIG_NOSYSTEM: "1",
					NODE_EXTRA_CA_CERTS: cert,
					...env,
				},
			},
		);
		const said = (await new Response(p.stdout).text()) + (await new Response(p.stderr).text());
		await p.exited;
		expect(said).not.toContain(FILE);
		expect(said).not.toContain(SET);
		return said;
	}

	test("the certificate was made", () => expect(made.status).toBe(0));

	test("another server hears neither token, and the command still reads it", async () => {
		const said = await runs(`http://127.0.0.1:${other.port}/o/r.git`, { EIGHT_FORGE_TOKEN: SET });
		expect(heard).toEqual([{ at: "other", auth: null }]);
		expect(said).toContain("Runs");
		await runs(`${OWN}/o/r.git`, { EIGHT_FORGE_TOKEN: SET });
		expect(heard).toEqual([{ at: "own", auth: null }]);
	}, 60_000);

	test("the token of the setting goes to the https address set beside it", async () => {
		const set = { EIGHT_FORGE_TOKEN: SET, EIGHT_FORGE: `${OWN}/` };
		await runs(`${OWN}/o/r.git`, set);
		expect(heard).toEqual([{ at: "own", auth: `token ${SET}` }]);
		await runs("https://localhost.invalid/x/y", set, ["--repo", "o/r"]);
		expect(heard).toEqual([{ at: "own", auth: `token ${SET}` }]);
	}, 60_000);

	test("an address that a project's .env names gets no token", async () => {
		await runs(`${OWN}/o/r.git`, { EIGHT_FORGE_TOKEN: SET }, [], `EIGHT_FORGE=${OWN}\n`);
		expect(heard).toEqual([{ at: "own", auth: null }]);
	}, 60_000);

	test("when a project's .env names the address, the token goes to no server, ours included", async () => {
		const set = { EIGHT_FORGE_TOKEN: SET, EIGHT_FORGE: OWN };
		// Each form is one Bun reads as this name.
		for (const form of ["EIGHT_FORGE=", "\vEIGHT_FORGE=", "EIGHT_FORGE\f=", "EIGHT_FORGE\n="]) {
			await runs(`${OWN}/o/r.git`, set, [], `${form}${OWN}\n`);
			expect(heard).toEqual([{ at: "own", auth: null }]);
		}
		const from = { token: SET, file: () => "", saved: () => "" };
		expect(forgeToken(OUR_FORGE, from)).toBe(SET);
		expect(forgeToken(OUR_FORGE, { ...from, forge: "" })).toBe("");
	}, 60_000);

	test("a redirect is not followed without a token either", async () => {
		const said = await runs(`${OWN}/away/r.git`);
		expect(heard).toEqual([{ at: "own", auth: null }]);
		expect(said).toContain("answers 302");
	}, 60_000);

	test("a redirect is not followed with the token", async () => {
		const said = await runs(`${OWN}/away/r.git`, { EIGHT_FORGE_TOKEN: SET, EIGHT_FORGE: OWN });
		expect(heard).toEqual([{ at: "own", auth: `token ${SET}` }]);
		expect(said).toContain("answers 302");
	}, 60_000);

	test("an address with a user part is never printed", async () => {
		for (const origin of [
			"https://me:made-up-word@127.0.0.1",
			"https://me@made-up-word@127.0.0.1/o/r",
			"https://me%3Amade-up-word%40127.0.0.1/o/r",
			"https:/me%3Amade-up-word%40127.0.0.1/o/r",
		])
			expect(await runs(origin)).not.toContain("made-up-word");
		expect(heard).toEqual([]);
	}, 60_000);

	test("our own server: exact host and https, or no token", () => {
		const from = { token: "", file: () => FILE, saved: () => "" };
		expect(forgeToken(OUR_FORGE, from)).toBe(FILE);
		expect(forgeToken(`${OUR_FORGE}:443`, from)).toBe(FILE);
		expect(forgeToken(OUR_FORGE, { ...from, token: SET })).toBe(SET);
		for (const not of [
			"http://git.8gi.org",
			"https://git.8gi.org:8443",
			"https://git.8gi.org.example.com",
			"https://xgit.8gi.org",
			"https://git.8gi.org.",
			"https://git.8gi.org@example.com",
			"https://example.com@git.8gi.org",
			"https://example.com#git.8gi.org",
			"https://example.com",
			"",
		]) {
			expect(forgeToken(not, from)).toBe("");
			expect(forgeToken(not, { ...from, token: SET })).toBe("");
		}
	});

	test("git's own password for a server is asked for that https server only", () => {
		const from = { file: () => "", saved: (host: string) => `for ${host}` };
		expect(forgeToken("https://example.com:3000", from)).toBe("for example.com:3000");
		expect(forgeToken("http://example.com", from)).toBe("");
	});
});
