/**
 * The environment checks: can this agent reach the things it must act on?
 *
 * Why this exists, in one sentence: every wrong "the gate is fixed" round in this
 * estate's history was a REACHABILITY failure, and none of them was visible in
 * `8gent doctor` - which asked whether a provider answered, and never asked whether there
 * was a workspace, a forge, or a tool on the path a run would use.
 *
 * Four questions, and each one carries the REASON:
 *
 *   workspace  is there a repository here, or is a run about to start in an empty tree?
 *   forge      does the remote this workspace publishes to actually answer?
 *   tools      are bun, node and git on the path a run will use?
 *   optional   curl and gh - a workflow that needs one and does not have it fails
 *              silently, which is how a comment step ran for weeks without posting
 *
 * Four rules this file follows, all learned the hard way:
 *   1. Reachability is MEASURED, not configured: the forge comes from the workspace's
 *      own remote, so the check asks about the thing a run would use.
 *   2. A check that cannot fail proves nothing - so each one has a falling branch - and a
 *      check that cannot say "unknown" lies in the other direction, so `pass: null` is a
 *      first-class answer.
 *   3. It starts nothing out of the folder it stands in: that folder may be a fresh clone
 *      nobody has read. No shell line, no program and no module from there.
 *   4. It never hangs. Every probe is bounded, because a doctor nobody waits for is a
 *      doctor nobody runs.
 */

import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, isAbsolute, join, resolve, sep } from "node:path";
import { bunFlagsFor, eightCliPath } from "../core/bun-flags";
import { GIT_READ_CONFIG, GIT_READ_ENV } from "../core/git-read";
import { emptyFolder, findOutside, outsideEnv } from "../core/outside-project";
import { classifyModules, declaredNative, dualRuntimeProbe, DUAL_RUNTIME, nativeCheck } from "./native-loadable";

import { hostPosture, postureCheck, type Posture } from "./host-posture";

/** A marker check that never throws: an unreadable path is simply not a marker. */
function safeExists(path: string): boolean {
	try {
		return existsSync(path);
	} catch {
		return false;
	}
}

export type EnvCheckName = "workspace" | "forge" | "tools" | "curl" | "gh" | "privilege" | "native";

export type EnvCheck = {
	name: EnvCheckName;
	/** true: reachable, false: definitively not, null: could not determine. */
	pass: boolean | null;
	detail: string;
};

export type EnvDeps = {
	/** The directory a run would start in. Defaults to the process's. */
	cwd?: string;
	/** Start a program with a list of arguments and return its stdout. Throws on a non-zero exit. */
	run?: Run;
	/** The absolute path of a program, or null. Defaults to findOutside. */
	find?: (tool: string) => string | null;
	/** 8gent's own folder, whose native modules are tried. null: one compiled file, no modules. */
	ownRoot?: string | null;
	/** Seam for tests. Defaults to the global fetch. */
	fetch?: (url: string, init?: RequestInit) => Promise<Response>;
	/** Per-probe bound, in milliseconds. Default 3000. */
	timeoutMs?: number;
	/** The host's privilege posture. Defaults to a real reading. Injected in tests, because
	 * a test cannot make itself root. */
	posture?: Posture;
};

const REQUIRED_TOOLS = ["bun", "node", "git"] as const;

type Run = (argv: readonly [string, ...string[]]) => string;

/**
 * No shell, and started in an empty folder: bun reads bunfig.toml and .env where it is
 * started, and a version manager's `node` reads which version to run there.
 */
function runnerFor(cwd: string): Run {
	return ([program, ...args]) => {
		const file = isAbsolute(program) ? program : findOutside(program, cwd);
		if (!file) throw new Error(`${program} not found`);
		// Bounded: a stale index lock, a network filesystem or a slow mount must not hold the
		// doctor open. The fetch checks are bounded; these are too.
		return execFileSync(file, args, {
			cwd: emptyFolder(),
			encoding: "utf-8",
			stdio: ["ignore", "pipe", "ignore"],
			timeout: 5000,
			windowsHide: true,
			env: { ...outsideEnv(cwd), ...GIT_READ_ENV },
		});
	};
}

/** 8gent's own folder: the checkout, or the installed package. */
function ownFolder(): string | null {
	const cli = eightCliPath();
	return cli ? dirname(dirname(cli)) : null;
}

function readJson(file: string): Record<string, unknown> {
	try {
		return JSON.parse(readFileSync(file, "utf-8")) as Record<string, unknown>;
	} catch {
		return {};
	}
}

/** A version string for a tool, or null when the tool is not on the path. */
function toolVersion(
	tool: string,
	run: Run,
	find: (tool: string) => string | null,
): { present: boolean; version: string } {
	// A missing binary and a broken binary are different facts, and the doctor should not
	// call both "missing".
	if (!find(tool)) return { present: false, version: "" };
	try {
		const out = run([tool, "--version"]).trim();
		// bun prints "1.4.3", node prints "v22.23.5", git prints "git version 2.39.5"
		const line = out.split("\n")[0] ?? "";
		const m = /(\d+\.\d+(?:\.\d+)?)/.exec(line);
		return { present: true, version: m ? m[1] : line.slice(0, 24) };
	} catch {
		// On the path and it does not run: a wrong architecture, a broken interpreter, a
		// noexec mount. A binary that cannot execute is broken, not "present" - calling it
		// present was the review's second real finding.
		return { present: false, version: "on the path but does not run" };
	}
}

/** In an address, a sign that it may hold a password: a user part, a query, or one written as %40. */
export const MAY_HOLD_A_PASSWORD = /[@?#%]/;

/**
 * A git remote, split into what a probe needs. Both shapes a workspace actually has:
 * https://host/owner/repo(.git) and git@host:owner/repo(.git).
 */
export function parseRemote(
	remote: string,
): { apiBase: string; repoPath: string; webUrl: string; schemeHint?: string } | null {
	const trimmed = remote.trim().replace(/\.git$/, "").replace(/\/+$/, "");
	if (!trimmed) return null;
	// scheme, optional user, host, optional port, path. The port is CAPTURED: for http(s) it
	// is the port the probe needs, and dropping it silently probed :80 instead of :3000.
	const url = /^(https?|ssh|git):\/\/(?:[^@/]+@)?([^/:]+)(?::(\d+))?\/(.+)$/.exec(trimmed);
	if (url) {
		const [, scheme, host, port, path] = url;
		// An ssh or git remote tells us nothing about http, so it is probed over https on the
		// same host and the ssh port is dropped.
		const http = scheme === "http" ? "http" : "https";
		const keepPort = scheme === "http" || scheme === "https";
		const apiBase = keepPort && port ? `${http}://${host}:${port}` : `${http}://${host}`;
		return { apiBase, repoPath: path, webUrl: `${apiBase}/${path}`, schemeHint: http };
	}
	// `scheme://...` that did not parse above is not host:path, and may hold a password.
	const scp = /^(?:[\w.-]+@)?([\w.-]+):(?!\/\/)(.+)$/.exec(trimmed);
	if (scp) {
		const apiBase = `https://${scp[1]}`;
		return { apiBase, repoPath: scp[2], webUrl: `${apiBase}/${scp[2]}` };
	}
	return null;
}

/**
 * The four answers. Pure over its seams: no global state, no writes, no retries.
 *
 * `issues` counts only the checks that are definitely false. `null` - "could not
 * determine" - is reported and does NOT raise the count, because an unknown is not a
 * failure, it is an unknown; the caller prints it and a human decides.
 */
export async function environmentChecks(
	deps: EnvDeps = {},
): Promise<{ checks: EnvCheck[]; issues: number }> {
	const doFetch = deps.fetch ?? globalThis.fetch;
	const timeoutMs = deps.timeoutMs ?? 3000;
	const cwd = resolve(deps.cwd ?? process.cwd());
	const run = deps.run ?? runnerFor(cwd);
	const find = deps.find ?? ((tool: string) => findOutside(tool, cwd));
	const git = (...args: string[]) => run(["git", ...GIT_READ_CONFIG, "-C", cwd, ...args]).trim();
	const checks: EnvCheck[] = [];

	// 1. Is there a repository here?
	let workspacePass: boolean | null = false;
	let workspaceDetail = cwd;
	try {
		const inside = git("rev-parse", "--is-inside-work-tree");
		if (inside === "true") {
			workspacePass = true;
			workspaceDetail = `${cwd} (a git repository)`;
		} else {
			// A BARE repository answers false here and is still a workspace - the review's
			// third real finding. Say which kind it is rather than calling it "not a repository".
			const bare = git("rev-parse", "--is-bare-repository");
			workspacePass = bare === "true";
			workspaceDetail = workspacePass
				? `${cwd} (a bare git repository)`
				: `${cwd} is not a repository`;
		}
	} catch {
		workspacePass = false;
		workspaceDetail = `${cwd} is not a repository (git rev-parse refused)`;
	}
	checks.push({ name: "workspace", pass: workspacePass, detail: workspaceDetail });

	// 2. Does the forge this workspace publishes to answer?
	let forgeUrl = "";
	// origin first, then the first other remote: a fork usually names its upstream, and
	// reporting "no origin remote" while a forge IS configured skips the check silently.
	for (const remote of ["origin", "upstream"]) {
		try {
			forgeUrl = git("remote", "get-url", remote);
		} catch {
			forgeUrl = "";
		}
		if (forgeUrl) break;
	}
	if (!forgeUrl) {
		checks.push({
			name: "forge",
			pass: null,
			detail: "no origin remote, so there is no forge to reach",
		});
	} else {
		// Parse the remote into an API base and a repository path. Appending an API path to
		// the REPOSITORY url gives a 404, which a reachable forge then reports as a
		// failure - the review of this change caught exactly that.
		const parsed = parseRemote(forgeUrl);
		// The address itself is not repeated: it can hold a password.
		if (!parsed || MAY_HOLD_A_PASSWORD.test(parsed.webUrl)) {
			checks.push({
				name: "forge",
				pass: null,
				detail: "the remote is not a plain http(s) or scp-style address, so it cannot be probed",
			});
		} else {
			const { apiBase, webUrl, schemeHint } = parsed;
			// A forge serves on https, and a self-hosted one may serve plain http on a port an
			// ssh-style remote cannot tell us about. Try the parsed base, then the other scheme.
			const bases = schemeHint === "http" ? [apiBase] : [apiBase, apiBase.replace(/^https:/, "http:")];
			let lastStatus = 0;
			let answered = false;
			let version = "";
			for (const base of bases) {
				try {
					const res = await doFetch(`${base}/`, {
						// The project names this address. Where it points on to is not asked.
						redirect: "manual",
						signal: AbortSignal.timeout(timeoutMs),
					});
					answered = true;
					lastStatus = res.status;
					if (res.status < 400) {
						try {
							const probe = await doFetch(`${base}/api/v1/version`, {
								redirect: "manual",
								signal: AbortSignal.timeout(timeoutMs),
							});
							if (probe.ok) {
								const body = (await probe.json()) as { version?: string };
								if (body.version) version = ` (${body.version})`;
							}
						} catch {
							version = "";
						}
						break;
					}
				} catch {
					// no answer on this scheme: try the next one
				}
			}
			if (!answered) {
				// No response on any scheme: a ROUTING fact, and the detail says so - that
				// sentence is what this estate needed for four rounds and never had.
				checks.push({
					name: "forge",
					pass: false,
					detail: `${webUrl} - no route on https or http. In a CI job, localhost is the container.`,
				});
			} else if (lastStatus >= 200 && lastStatus < 400) {
				checks.push({
					name: "forge",
					pass: true,
					detail: `${webUrl} answers ${lastStatus}${version}`,
				});
			} else if (lastStatus === 401 || lastStatus === 403) {
				// Reachable, and this agent may not use it. NOT a pass: the estate's own failure
				// mode is exactly "the forge answers and refuses", and green here would be the
				// false-green this section was written to remove. Not a failure either: an
				// authorisation answer is a decision for a human.
				checks.push({
					name: "forge",
					pass: null,
					detail: `${webUrl} answers ${lastStatus} - reachable, not authorised. A token is a human decision.`,
				});
			} else {
				checks.push({
					name: "forge",
					pass: false,
					detail: `${webUrl} answers ${lastStatus} - reachable but not serving`,
				});
			}
		}
	}

	// 3. Are the required tools on the path a run would use?
	const found: string[] = [];
	const missing: string[] = [];
	for (const tool of REQUIRED_TOOLS) {
		const { present, version } = toolVersion(tool, run, find);
		if (present) found.push(`${tool} ${version}`.trim());
		else missing.push(tool);
	}
	checks.push({
		name: "tools",
		pass: missing.length === 0,
		detail:
			missing.length === 0
				? found.join(", ")
				: `${missing.join(", ")} not on PATH${found.length ? ` (have: ${found.join(", ")})` : ""}`,
	});

	// 4. The two a workflow needs and a run does not. Reported, and they do not fail the
	// doctor when absent - but they are never silent, because silence is what made a
	// comment step look healthy for weeks.
	for (const tool of ["curl", "gh"] as const) {
		const { present, version } = toolVersion(tool, run, find);
		checks.push({
			name: tool,
			pass: present ? true : null,
			detail: present
				? `${tool} ${version}`.trim()
				: `${tool} absent${tool === "gh" ? " - a workflow that calls it will fail, and may hide it behind '|| true'" : ""}`,
		});
	}

	// 5. Privilege: the one posture question an agent must answer about itself. A root-owned
	// working tree breaks the next person's git - 115 of this estate's parity failures were
	// that single fact wearing two costumes (80 + 35 'dubious ownership' refusals).
	// The dependency graph promises native modules the runtime may not be able to load. `bun install`
	// tolerates a failed optional build (exit 0) and the failure lands at the first require, often in a
	// package with no manifest of its own. The doctor states it instead.
	{
		// Only 8gent's own modules, never those of the folder doctor stands in: trying a module
		// runs it.
		const own = deps.ownRoot === undefined ? ownFolder() : deps.ownRoot;
		const root = own ? readJson(join(own, "package.json")) : {};
		const optional = (root.optionalDependencies as Record<string, string> | undefined) ?? {};
		const workspaceDeps: Record<string, string>[] = [];
		try {
			const dirs = own ? readdirSync(join(own, "packages")) : [];
			for (const p of dirs.slice(0, 200)) {
				const d = readJson(join(own as string, "packages", p, "package.json")) as {
					dependencies?: Record<string, string>;
					optionalDependencies?: Record<string, string>;
				};
				if (d.dependencies) workspaceDeps.push(d.dependencies);
				if (d.optionalDependencies) workspaceDeps.push(d.optionalDependencies);
			}
		} catch {
			/* no packages/ directory: the root manifest is all there is */
		}

		const declared = declaredNative(optional, workspaceDeps);
		/** In 8gent's own node_modules, or beside 8gent in the one it was installed into. */
		const moduleDir = (name: string): string | null => {
			if (!own) return null;
			const places = [join(own, "node_modules", name)];
			const at = own.lastIndexOf(`${sep}node_modules${sep}`);
			if (at !== -1) places.push(join(own.slice(0, at), "node_modules", name));
			return places.find((d) => existsSync(d)) ?? null;
		};
		const load = (dir: string) => ["-e", `require(${JSON.stringify(dir)})`];
		const ownRuntime = process.versions.bun ? "bun" : "node";
		const bunProbe = (name: string) => {
			const dir = moduleDir(name);
			if (!dir) return { present: false };
			try {
				const pkg = readJson(join(dir, "package.json")) as { version?: string };
				// Probe with the runtime this process is running in. Using a different one makes the doctor
				// and the tests disagree about the same module - which they did: bun 1.4.3 loads these and
				// node 24.21.0 does not, because they were built against an older ABI.
				run([process.execPath, ...bunFlagsFor(process.execPath), ...load(dir)]);
				return { present: true, version: pkg.version };
			} catch (err) {
				return { present: true, error: (err as Error)?.message ?? String(err) };
			}
		};

		const reports = classifyModules(declared, bunProbe);

		// node-pty's consumer is not bun: packages/terminal-tab/pty-bridge.cjs loads it under whichever Node
		// find-node.ts picks. Probe that runtime too and let the stricter verdict win, so the doctor cannot say
		// green about a module the terminal cannot load.
		const nodeOnPath = find("node");
		const merged = reports.map((r) => {
			if (!DUAL_RUNTIME.has(r.name)) return r;
			if (!nodeOnPath) {
				// "could not ask" must never read as "fine"
				return {
					...r,
					detail: `${r.detail} (node not on PATH, so the runtime the terminal uses was not checked)`,
				};
			}
			const { report, caveat } = dualRuntimeProbe(r, {
				runtime: `node (${nodeOnPath})`,
				probe: (name: string) => {
					const dir = moduleDir(name);
					if (!dir) return { present: false };
					try {
						run([nodeOnPath, ...load(dir)]);
						return { present: true };
					} catch (err) {
						return { present: true, error: (err as Error)?.message ?? String(err) };
					}
				},
			});
			// say which answer came from which runtime: a pass that does not show what was asked is a claim
			return caveat ? { ...report, detail: report.detail + ", " + caveat } : report;
		});
		const verdict = nativeCheck(merged);
		// name the runtime: "unloadable" without one is ambiguous between bun and node
		checks.push({ name: "native", pass: verdict.pass, detail: `${verdict.detail} [8gent's own, probed under ${ownRuntime}]` });
	}

	checks.push(
		postureCheck(
			deps.posture ??
				hostPosture({
					dockerEnv: safeExists("/.dockerenv"),
					marker: safeExists("/.8gent-throwaway"),
				}),
			cwd,
		),
	);

	const issues = checks.filter((c) => c.pass === false).length;
	return { checks, issues };
}

/** The section, as lines the doctor prints. Kept here so the shape is testable too. */
export function formatEnvironment(
	checks: EnvCheck[],
	paint: { green: (s: string) => string; red: (s: string) => string; dim: (s: string) => string },
): string[] {
	const out = ["\nEnvironment"];
	for (const c of checks) {
		const mark = c.pass === true ? paint.green("pass") : c.pass === false ? paint.red("FAIL") : paint.dim("?");
		out.push(`  ${mark}  ${c.name.padEnd(10)} ${c.detail}`);
	}
	return out;
}
