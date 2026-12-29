/**
 * Reading the factory: what did CI do, and why did it fail?
 *
 * The product could tail its own local logs and could not ask its forge what happened. That
 * gap cost four wrong "the gate is fixed" rounds in one night; the reader that ended them
 * was a script outside the tool. This is that reader inside it.
 *
 * Three rules, each from a mistake already made:
 *
 *  1. NEVER GUESS WHICH JOB. A picker that fell back to `jobs[0]` reported the semgrep log
 *     as the review's. A job is named only when the forge named it.
 *  2. DISTINCT FACTS, DISTINCT SENTENCES. No route, not authorised, no such repo, no runs:
 *     four different states, four different sentences, each naming the URL.
 *  3. BOUNDED. Five seconds a request, 200 KB of log. A reader that hangs is a reader
 *     nobody runs, and one that floods a terminal is worse than none.
 *
 * The seams are `fetch` and `readToken`, so every branch is testable without a forge.
 */

export type Run = {
	id: number;
	status: string;
	workflow: string;
	title: string;
	event: string;
	commit: string;
};

export type Job = {
	id: number;
	name: string;
	status: string;
	conclusion: string | null;
};

export type FatalLine = { job: string; line: string; kind: "fatal" | "last" | "none" };

export type RunsReport = {
	url: string;
	runs: Run[];
	failing: { run: Run; jobs: Job[]; fatals: FatalLine[] } | null;
	/** A single sentence for a state that is not "here are the runs". */
	note: string | null;
};

export type RunsDeps = {
	/** The repository's web URL, e.g. http://localhost:3000/o/r. From parseRemote. */
	repoUrl: string;
	/** `owner/name`, derived from the same URL by the caller. */
	repoPath: string;
	/** The API base, e.g. http://localhost:3000. */
	apiBase: string;
	fetch?: (url: string, init?: RequestInit) => Promise<Response>;
	readToken?: () => string;
	timeoutMs?: number;
	limit?: number;
	/** Bytes of a job log to read. 200 KB by default. */
	logBytes?: number;
};

const LOG_CAP = 200_000;

function pickRun(raw: Record<string, unknown>): Run {
	return {
		id: Number(raw.id ?? 0),
		status: String(raw.status ?? "unknown"),
		workflow: String(raw.workflow_id ?? raw.name ?? ""),
		title: String(raw.title ?? ""),
		event: String(raw.event ?? raw.trigger_event ?? ""),
		commit: String(raw.commit_sha ?? "").slice(0, 12),
	};
}

function pickJob(raw: Record<string, unknown>): Job {
	return {
		id: Number(raw.id ?? 0),
		name: String(raw.name ?? ""),
		status: String(raw.status ?? "unknown"),
		conclusion: raw.conclusion === undefined ? null : String(raw.conclusion),
	};
}

/**
 * The line that explains a failure. A `fatal:` or an error marker if there is one, the last
 * non-empty line if there is not - and the caller is told which of the two it got, because a
 * last line presented as a cause is a lie.
 */
export function fatalLine(log: string): { line: string; kind: "fatal" | "last" | "none" } {
	const lines = log
		.split("\n")
		.map((l) => l.replace(/^\d{4}-\d\d-\d\dT[\d:.]+Z\s*/, "").trim())
		.filter((l) => l.length > 0 && !l.startsWith("##[group]"));
	if (lines.length === 0) return { line: "", kind: "none" };
	const fatal = lines.find((l) => /\bfatal:|##\[error\]|^error:|not found in \$PATH|Couldn't connect/i.test(l));
	if (fatal) return { line: fatal.slice(0, 300), kind: "fatal" };
	return { line: (lines[lines.length - 1] ?? "").slice(0, 300), kind: "last" };
}

/** Our own git server. Fixed here, never read from a project. */
export const OUR_FORGE = "https://git.8gi.org";

/** The https origin an address names; nothing for another scheme or an address with a user part. */
function httpsOrigin(address = ""): string | undefined {
	try {
		const u = new URL(address);
		const plain = !(u.username || u.password || u.search || u.hash);
		return u.protocol === "https:" && plain ? u.origin : undefined;
	} catch {
		return undefined;
	}
}

/**
 * The token for the server a workspace names, or "". The project chooses that name, so each token
 * goes only to the server it was set for: EIGHT_FORGE_TOKEN to the address in EIGHT_FORGE, or to
 * our own server when none is set; the one in ~/.8gi-repo-token to our own server; git's own
 * password to the host git keeps it for.
 */
export function forgeToken(
	apiBase: string,
	from: {
		token?: string;
		/** EIGHT_FORGE. "" when it is set and a project's .env names it: then `token` goes nowhere. */
		forge?: string;
		file: () => string;
		saved: (host: string) => string;
	},
): string {
	const to = httpsOrigin(apiBase);
	if (!to) return "";
	const token = from.token?.trim();
	if (token && to === (from.forge === undefined ? OUR_FORGE : httpsOrigin(from.forge))) return token;
	return (to === OUR_FORGE && from.file().trim()) || from.saved(new URL(to).host);
}

export async function readRuns(deps: RunsDeps): Promise<RunsReport> {
	const doFetch = deps.fetch ?? globalThis.fetch;
	const token = (deps.readToken ?? (() => ""))();
	const timeoutMs = deps.timeoutMs ?? 5000;
	const limit = deps.limit ?? 10;
	const headers: Record<string, string> = { Accept: "application/json" };
	if (token) headers.Authorization = `token ${token}`;
	// The project names this server. Where it points on to is not followed: that may be a server on
	// this computer, and no token goes to a second address.
	const redirect = "manual" as const;

	const base = `${deps.apiBase}/api/v1/repos/${deps.repoPath}`;
	const report: RunsReport = { url: deps.repoUrl, runs: [], failing: null, note: null };

	let res: Response;
	try {
		res = await doFetch(`${base}/actions/runs?limit=${limit}`, {
			headers,
			redirect,
			signal: AbortSignal.timeout(timeoutMs),
		});
	} catch (err) {
		const why = err instanceof Error ? err.message : String(err);
		report.note = `${deps.repoUrl} - no route (${why.slice(0, 60)}). In a CI job, localhost is the container.`;
		return report;
	}
	if (res.status === 401 || res.status === 403) {
		report.note = `${deps.repoUrl} answers ${res.status} - not authorised. EIGHT_FORGE_TOKEN goes only to the https address in EIGHT_FORGE, or to git.8gi.org when that is not set. Or let git's credential store hold one for this host.`;
		return report;
	}
	if (res.status === 404) {
		report.note = `${deps.repoUrl} is reachable but has no repository ${deps.repoPath} (404)`;
		return report;
	}
	if (!res.ok) {
		report.note = `${deps.repoUrl} answers ${res.status}, not 200`;
		return report;
	}

	let body: { workflow_runs?: Record<string, unknown>[] } | null = null;
	try {
		body = (await res.json()) as { workflow_runs?: Record<string, unknown>[] };
	} catch {
		report.note = `${deps.repoUrl} answered 200 with something that was not JSON`;
		return report;
	}
	report.runs = (body?.workflow_runs ?? []).map(pickRun);
	if (report.runs.length === 0) {
		report.note = `${deps.repoUrl} has no runs yet`;
		return report;
	}

	// The newest run that definitely failed. Not "the first run": a waiting or skipped run
	// explains nothing, and picking one would be the jobs[0] mistake in another costume.
	const failed = report.runs.find((r) => r.status === "failure");
	if (!failed) return report;

	const jobsRes = await doFetch(`${base}/actions/runs/${failed.id}/jobs`, {
		headers,
		redirect,
		signal: AbortSignal.timeout(timeoutMs),
	}).catch(() => null);
	if (!jobsRes || !jobsRes.ok) {
		report.failing = { run: failed, jobs: [], fatals: [] };
		return report;
	}
	let jobsBody: unknown;
	try {
		jobsBody = await jobsRes.json();
	} catch {
		report.failing = { run: failed, jobs: [], fatals: [] };
		return report;
	}
	const rawJobs = Array.isArray(jobsBody)
		? jobsBody
		: ((jobsBody as { workflow_jobs?: unknown[] }).workflow_jobs ?? []);
	const jobs = (rawJobs as Record<string, unknown>[]).map(pickJob);
	if (jobs.length === 0) {
		report.failing = { run: failed, jobs: [], fatals: [] };
		report.note = `run ${failed.id} failed and the forge listed no jobs for it`;
		return report;
	}

	const fatals: FatalLine[] = [];
	for (const job of jobs) {
		if (job.status !== "failure" && job.conclusion !== "failure") continue;
		const logRes = await doFetch(`${base}/actions/jobs/${job.id}/logs`, {
			headers: { Authorization: headers.Authorization ?? "" },
			redirect,
			signal: AbortSignal.timeout(timeoutMs),
		}).catch(() => null);
		if (!logRes || !logRes.ok) {
			fatals.push({ job: job.name, line: `the log could not be read (${logRes?.status ?? "no answer"})`, kind: "none" });
			continue;
		}
		// Raw text, not JSON. Reading it as JSON is what made "the runner keeps no logs"
		// believable for a whole evening.
		let text = await logRes.text().catch(() => "");
		if (text.length > (deps.logBytes ?? LOG_CAP)) {
			text = `${text.slice(0, deps.logBytes ?? LOG_CAP)}\n(log truncated at ${deps.logBytes ?? LOG_CAP} bytes)`;
		}
		const f = fatalLine(text);
		fatals.push({ job: job.name, line: f.line, kind: f.kind });
	}
	report.failing = { run: failed, jobs, fatals };
	return report;
}

/** The report as lines a person reads. Kept here so the shape is testable. */
export function formatRuns(
	report: RunsReport,
	paint: { green: (s: string) => string; red: (s: string) => string; dim: (s: string) => string },
): string[] {
	const out: string[] = [];
	if (report.note) {
		out.push(`  ${paint.red(report.note)}`);
		return out;
	}
	out.push("", "Runs");
	for (const r of report.runs) {
		const mark = r.status === "success" ? paint.green("pass") : r.status === "failure" ? paint.red("FAIL") : paint.dim(r.status);
		out.push(`  ${mark.padEnd(12)} ${String(r.id).padEnd(6)} ${r.workflow.slice(0, 22).padEnd(24)} ${r.title.slice(0, 40)}`);
	}
	if (!report.failing) {
		out.push("", `  ${paint.green("the newest runs have no failure to explain")}`);
		return out;
	}
	const { run, jobs, fatals } = report.failing;
	out.push("", `Failing run ${run.id} (${run.workflow}) - ${jobs.length} job(s)`);
	for (const j of jobs) {
		const isFail = j.status === "failure" || j.conclusion === "failure";
		out.push(`  ${isFail ? paint.red("FAIL") : paint.dim(j.status)}  ${j.name}`);
	}
	if (fatals.length === 0 && jobs.length > 0) {
		out.push("", `  ${paint.dim("no job reported a failure, though the run did")}`);
	}
	for (const f of fatals) {
		const head = f.kind === "fatal" ? "the first fatal line" : f.kind === "last" ? "no fatal line; the last line" : "no log";
		out.push("", `  ${f.job}: ${head}`, `    ${f.line}`);
	}
	return out;
}
