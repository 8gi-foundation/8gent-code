/**
 * The environment section's properties. Each check must be able to FAIL, or it proves
 * nothing - so every assertion here has a planted failure and a control.
 *
 * The fourth property is the one this estate kept getting wrong: a check that cannot say
 * "unknown" lies in the other direction. A missing optional tool is not a failure, and it
 * is not a pass either.
 */
import { describe, expect, test } from "bun:test";
import { environmentChecks, formatEnvironment, parseRemote } from "./doctor-environment";

const paint = { green: (s: string) => s, red: (s: string) => s, dim: (s: string) => s };

/** A run seam over a table: a command the table knows answers, anything else throws. */
function runFrom(table: Record<string, string>) {
	return (command: string): string => {
		const key = Object.keys(table).find((k) => command.includes(k));
		if (key === undefined) throw new Error(`not found: ${command}`);
		return table[key];
	};
}

const okFetch = (async () =>
	new Response("{}", { status: 200 })) as unknown as typeof fetch;
const deadFetch = (async () => {
	throw new Error("connect ECONNREFUSED 127.0.0.1:3000");
}) as unknown as typeof fetch;

const HAPPY = {
	"rev-parse --is-inside-work-tree": "true\n",
	"remote get-url origin": "http://localhost:3000/8gi-foundation/8gent-code.git\n",
	"which bun": "/root/.bun/bin/bun\n",
	"bun --version": "1.4.3\n",
	"which node": "/usr/bin/node\n",
	"node --version": "v22.23.5\n",
	"which git": "/usr/bin/git\n",
	"git --version": "git version 2.39.5\n",
	"which curl": "/usr/bin/curl\n",
	"curl --version": "curl 8.5.0\n",
};

describe("the environment checks", () => {
	test("a workspace that is a repository passes; an empty directory fails - both directions", async () => {
		const good = await environmentChecks({
			cwd: "/w",
			run: runFrom(HAPPY),
			fetch: okFetch,
		});
		const workspace = good.checks.find((c) => c.name === "workspace");
		expect(workspace?.pass).toBe(true);
		expect(workspace?.detail).toContain("a git repository");

		// the planted failure: the same code, a directory that is not a repository
		const bad = await environmentChecks({
			cwd: "/empty",
			run: runFrom({}),
			fetch: okFetch,
		});
		const failedWorkspace = bad.checks.find((c) => c.name === "workspace");
		expect(failedWorkspace?.pass).toBe(false);
		expect(bad.issues).toBeGreaterThan(0);
	});

	test("an unreachable forge fails and NAMES the routing fact; a reachable one passes", async () => {
		const dead = await environmentChecks({ cwd: "/w", run: runFrom(HAPPY), fetch: deadFetch });
		const forge = dead.checks.find((c) => c.name === "forge");
		expect(forge?.pass).toBe(false);
		// the sentence that would have saved four rounds
		expect(forge?.detail).toContain("no route");
		expect(forge?.detail).toContain("localhost is the container");

		const alive = await environmentChecks({ cwd: "/w", run: runFrom(HAPPY), fetch: okFetch });
		expect(alive.checks.find((c) => c.name === "forge")?.pass).toBe(true);
	});

	test("no origin remote is UNKNOWN, not a failure - the honest middle", async () => {
		const table = { ...HAPPY } as Record<string, string>;
		delete table["remote get-url origin"];
		const r = await environmentChecks({ cwd: "/w", run: runFrom(table), fetch: okFetch , posture: { uid: 1000, root: false, machineSignals: [], claimSignals: [], throwaway: false } });
		const forge = r.checks.find((c) => c.name === "forge");
		expect(forge?.pass).toBe(null);
		expect(forge?.detail).toContain("no origin remote");
		// an unknown does not raise the count: it is not a failure
		expect(r.issues).toBe(0);
	});

	test("a missing required tool fails and names what is missing; present ones report versions", async () => {
		const table = { ...HAPPY } as Record<string, string>;
		delete table["which bun"];
		const noBun = await environmentChecks({ cwd: "/w", run: runFrom(table), fetch: okFetch , posture: { uid: 1000, root: false, machineSignals: [], claimSignals: [], throwaway: false } });
		const tools = noBun.checks.find((c) => c.name === "tools");
		expect(tools?.pass).toBe(false);
		expect(tools?.detail).toContain("bun not on PATH");

		const withBun = await environmentChecks({ cwd: "/w", run: runFrom(HAPPY), fetch: okFetch });
		const okTools = withBun.checks.find((c) => c.name === "tools");
		expect(okTools?.pass).toBe(true);
		expect(okTools?.detail).toContain("bun 1.4.3");
		expect(okTools?.detail).toContain("node 22.23.5");
		expect(okTools?.detail).toContain("git 2.39.5");
	});

	test("a missing OPTIONAL tool is reported and does not fail the doctor - but is never silent", async () => {
		const table = { ...HAPPY } as Record<string, string>;
		delete table["which gh"];
		const r = await environmentChecks({ cwd: "/w", run: runFrom(table), fetch: okFetch , posture: { uid: 1000, root: false, machineSignals: [], claimSignals: [], throwaway: false } });
		const gh = r.checks.find((c) => c.name === "gh");
		expect(gh?.pass).toBe(null);
		expect(gh?.detail).toContain("gh absent");
		expect(gh?.detail).toContain("|| true");
		expect(r.issues).toBe(0);
	});

	test("POSITIVE CONTROL: a broken check would fail these - the section is not vacuous", async () => {
		// if the forge check reported pass:true regardless of the fetch, the dead-fetch
		// assertion above would be the only thing standing between us and a lie. Prove the
		// two fetches really do produce different answers.
		const dead = await environmentChecks({ cwd: "/w", run: runFrom(HAPPY), fetch: deadFetch });
		const alive = await environmentChecks({ cwd: "/w", run: runFrom(HAPPY), fetch: okFetch });
		const d = dead.checks.find((c) => c.name === "forge")?.pass;
		const a = alive.checks.find((c) => c.name === "forge")?.pass;
		expect(d).not.toBe(a);
	});

	test("the section's lines carry the three marks and the name", async () => {
		const r = await environmentChecks({ cwd: "/w", run: runFrom(HAPPY), fetch: deadFetch });
		const lines = formatEnvironment(r.checks, paint);
		expect(lines[0]).toBe("\nEnvironment");
		expect(lines.join("\n")).toContain("forge");
		expect(lines.join("\n")).toContain("FAIL");
		expect(lines.join("\n")).toContain("pass");
	});
});

describe("parseRemote: the shapes a real workspace has", () => {
	test("https keeps the port and drops .git", () => {
		expect(parseRemote("http://localhost:3000/o/r.git")).toMatchObject({
			apiBase: "http://localhost:3000",
			repoPath: "o/r",
			webUrl: "http://localhost:3000/o/r",
		});
		expect(parseRemote("https://git.8gi.org/o/r.git")?.apiBase).toBe("https://git.8gi.org");
	});

	test("scp-style is probed over https on the same host", () => {
		expect(parseRemote("git@git.8gi.org:o/r.git")).toMatchObject({
			apiBase: "https://git.8gi.org",
			repoPath: "o/r",
			webUrl: "https://git.8gi.org/o/r",
		});
	});

	test("ssh:// is NOT parsed as scp - the review found this one", () => {
		const r = parseRemote("ssh://git@host:2222/o/r.git");
		expect(r).not.toBe(null);
		// the bug produced apiBase = "https://ssh"; the host is the host
		expect(r?.apiBase).toBe("https://host");
		expect(r?.repoPath).toBe("o/r");
	});

	test("a trailing slash, and the inputs that are not remotes", () => {
		expect(parseRemote("http://h/o/r/")?.repoPath).toBe("o/r");
		expect(parseRemote("")).toBe(null);
		expect(parseRemote("nonsense")).toBe(null);
	});
});

describe("the forge check: reachable means a RESPONSE, not a particular answer", () => {
	const table: Record<string, string> = {
		"rev-parse --is-inside-work-tree": "true\n",
		"remote get-url origin": "https://example.invalid/o/r.git",
		"command -v bun": "/b",
		"bun --version": "1.4.3",
		"command -v node": "/n",
		"node --version": "v22",
		"command -v git": "/g",
		"git --version": "git version 2.39.5",
	};
	const run = (command: string): string => {
		const k = Object.keys(table).find((x) => command.includes(x));
		if (k === undefined) throw new Error(`not found: ${command}`);
		return table[k] as string;
	};
	const answering = (code: number, body = "{}") =>
		(async () => new Response(body, { status: code })) as unknown as typeof fetch;

	test("2xx is a pass; 404 and 5xx are NOT serving; 401 and 403 are NOT a pass either", async () => {
		// serving
		for (const code of [200, 204, 302]) {
			const r = await environmentChecks({ cwd: "/w", run, fetch: answering(code) });
			expect(r.checks.find((c) => c.name === "forge")?.pass).toBe(true);
		}
		// reachable but not serving: a broken proxy, a 5xx, a wrong host
		for (const code of [404, 500, 502]) {
			const r = await environmentChecks({ cwd: "/w", run, fetch: answering(code) });
			const forge = r.checks.find((c) => c.name === "forge");
			expect(forge?.pass).toBe(false);
			expect(forge?.detail).toContain("not serving");
		}
		// THE CASE THE REVIEW ASKED FOR: an authorisation answer must never print green
		for (const code of [401, 403]) {
			const r = await environmentChecks({ cwd: "/w", run, fetch: answering(code) });
			const forge = r.checks.find((c) => c.name === "forge");
			expect(forge?.pass).not.toBe(true);
			expect(forge?.pass).toBe(null);
			expect(forge?.detail).toContain("not authorised");
		}
	});

	test("a forge on plain http, reached by an ssh-style remote, is found on the second scheme", async () => {
		const table: Record<string, string> = {
			"rev-parse --is-inside-work-tree": "true\n",
			"remote get-url origin": "git@host:o/r.git",
			"command -v bun": "/b",
			"bun --version": "1.4.3",
			"command -v node": "/n",
			"node --version": "v22",
			"command -v git": "/g",
			"git --version": "git version 2.39.5",
		};
		const run = (command: string): string => {
			const k = Object.keys(table).find((x) => command.includes(x));
			if (k === undefined) throw new Error(`not found: ${command}`);
			return table[k] as string;
		};
		const byScheme = (async (url: string) => {
			if (String(url).startsWith("https:")) throw new Error("ECONNREFUSED");
			return new Response("ok", { status: 200 });
		}) as unknown as typeof fetch;
		const r = await environmentChecks({ cwd: "/w", run, fetch: byScheme });
		const forge = r.checks.find((c) => c.name === "forge");
		expect(forge?.pass).toBe(true);
	});

	test("a 200 whose body is not a version is reachable, and claims no version", async () => {
		const r = await environmentChecks({
			cwd: "/w",
			run,
			fetch: (async () => new Response("<html>login</html>", { status: 200 })) as unknown as typeof fetch,
		});
		const forge = r.checks.find((c) => c.name === "forge");
		expect(forge?.pass).toBe(true);
		expect(forge?.detail).not.toContain("Forgejo");
	});

	test("no response at all is UNREACHABLE, and says why", async () => {
		const dead = (async () => {
			throw new Error("connect ECONNREFUSED");
		}) as unknown as typeof fetch;
		const r = await environmentChecks({ cwd: "/w", run, fetch: dead });
		const forge = r.checks.find((c) => c.name === "forge");
		expect(forge?.pass).toBe(false);
		expect(forge?.detail).toContain("no route");
	});
});
