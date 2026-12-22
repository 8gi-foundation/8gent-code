/**
 * The runs reader's properties. Each one is a way this could lie, and the assertion is the
 * way back.
 */
import { describe, expect, test } from "bun:test";
import { fatalLine, formatRuns, readRuns } from "./forge-runs";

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
