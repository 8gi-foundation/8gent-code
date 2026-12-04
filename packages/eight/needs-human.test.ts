/**
 * The escalation properties. The rules are the design, so the tests are the rules.
 *
 * Two of these are falsified controls for defects an independent review found:
 *  - the all-clear must be DERIVED from the checks, not asserted in a sentence;
 *  - a 401 must get credential options, not "make it reachable" (which cannot work).
 */
import { describe, expect, test } from "bun:test";
import type { EnvCheck } from "./doctor-environment";
import { formatNeeds, needsHuman } from "./needs-human";

const paint = { green: (s: string) => s, dim: (s: string) => s };
const render = (checks: EnvCheck[]): string => formatNeeds(needsHuman(checks), paint).join("\n");

const pass = (name: EnvCheck["name"], detail = "fine"): EnvCheck => ({ name, pass: true, detail });
const fail = (name: EnvCheck["name"], detail: string): EnvCheck => ({ name, pass: false, detail });
const unknown = (name: EnvCheck["name"], detail: string): EnvCheck => ({ name, pass: null, detail });

describe("what needs a human", () => {
	test("an unreachable forge is a TOPOLOGY decision, with reachability options", () => {
		const { needs } = needsHuman([
			pass("workspace"),
			fail("forge", "http://localhost:3000/o/r - no route (ECONNREFUSED). In a CI job, localhost is the container."),
		]);
		expect(needs.length).toBe(1);
		expect(needs[0].why).toBe("topology");
		expect(needs[0].evidence).toContain("no route");
		expect(needs[0].options.join(" ")).toContain("reachable");
	});

	// BLOCKING FINDING 2: the probe reports 401/403 as an indeterminate check, so the
	// "not authorised" test must come before the unknown branch. Otherwise the person is told
	// to fix a route that already works.
	test("a 401 is ACCESS and gets credential options, not reachability advice", () => {
		const { needs } = needsHuman([unknown("forge", "http://f/o/r answers 401 - reachable, not authorised.")]);
		expect(needs.length).toBe(1);
		expect(needs[0].why).toBe("access");
		expect(needs[0].what).not.toContain("could not be determined");
		expect(needs[0].options.join(" ")).toContain("EIGHT_FORGE_TOKEN");
		expect(needs[0].options.join(" ")).not.toContain("make the forge reachable");
	});

	test("an indeterminate forge with NO auth signal escalates as topology", () => {
		const { needs } = needsHuman([unknown("forge", "http://f/o/r - could not determine (timeout 3000ms)")]);
		expect(needs.length).toBe(1);
		expect(needs[0].why).toBe("topology");
		expect(needs[0].what).toContain("could not be determined");
		expect(needs[0].evidence).toContain("timeout");
	});

	test("an absent optional tool escalates; a present one does not", () => {
		expect(needsHuman([unknown("gh", "gh absent - a workflow that calls it will fail")]).needs.length).toBe(1);
		expect(needsHuman([unknown("gh", "gh absent")]).needs[0].why).toBe("authority");
		expect(needsHuman([pass("gh", "gh 2.40")]).needs.length).toBe(0);
	});

	test("EVIDENCE, NOT A WORRY: a check that passed produces nothing", () => {
		const { needs, mine } = needsHuman([
			pass("workspace"),
			pass("forge", "http://f/o/r answers 200"),
			pass("tools", "bun 1.4.3, node v22.23.5, git 2.39.5"),
			{ name: "curl", pass: true, detail: "curl 8.5.0" },
		]);
		expect(needs).toEqual([]);
		expect(mine).toBe(0);
	});

	test("a failure the agent can fix is counted, not escalated", () => {
		const { needs, mine } = needsHuman([fail("tools", "bun not on PATH")]);
		expect(needs.length).toBe(0);
		expect(mine).toBe(1);
	});

	test("AN EMPTY LIST IS A CLAIM - and it is only printed when true", () => {
		const text = render([pass("workspace"), pass("forge", "200")]);
		expect(text).toContain("Yours");
		expect(text).toContain("nothing needs you");
		expect(text).toContain("a claim");
	});

	// BLOCKING FINDING 1: doctor can fail a check this module does not escalate (a missing
	// workspace, say). Printing "no check failed" was a false all-clear, and it contradicted
	// the "1 issue(s) found" line printed above it.
	test("the control: a non-escalated failure must NOT produce 'no check failed'", () => {
		const text = render([fail("workspace", "/nowhere (not a repository)"), pass("forge", "200")]);
		expect(text).not.toContain("no check failed");
		expect(text).toContain("mine to fix");
	});

	test("the other control: with nothing failing at all, the all-clear IS printed", () => {
		expect(render([pass("workspace"), pass("forge", "200")])).toContain("no check failed");
	});

	test("no option silences a check - removing the evidence is not offered as a fix", () => {
		const text = needsHuman([
			fail("forge", "x - no route"),
			unknown("forge", "y answers 401 - reachable, not authorised."),
			unknown("forge", "z - could not determine"),
			unknown("gh", "gh absent"),
		])
			.needs.flatMap((n) => n.options)
			.join(" | ")
			.toLowerCase();
		expect(text).not.toContain("drop the check");
		expect(text).not.toContain("silence");
	});

	test("every need satisfies all three rules - the invariant, over every branch", () => {
		const fixtures: EnvCheck[][] = [
			[fail("forge", "x - no route")],
			[unknown("forge", "y answers 403 - not authorised.")],
			[unknown("gh", "gh absent")],
			[fail("forge", "z"), pass("forge", "200")],
		];
		for (const f of fixtures) {
			for (const n of needsHuman(f).needs) {
				expect(n.evidence.trim().length).toBeGreaterThan(0);
				expect(["topology", "access", "authority", "spend"]).toContain(n.why);
				expect(n.reason.trim().length).toBeGreaterThan(0);
				expect(n.options.length).toBeGreaterThanOrEqual(2);
			}
		}
	});

	// Privilege: three states, three behaviours. The unknown case is the one the review added,
	// and it had no test until a falsified control (reverting it to `pass !== false`) passed
	// silently - which is exactly what a gap in the tests looks like from the outside.
	test("a privilege FAIL escalates as authority, with the uid reason", () => {
		const { needs } = needsHuman([
			{ name: "privilege", pass: false, detail: "uid 0 in a workspace that is not a throwaway at /srv/app" },
		]);
		expect(needs.length).toBe(1);
		expect(needs[0].why).toBe("authority");
		expect(needs[0].what).toContain("running as root");
		expect(needs[0].options.join(" ")).toContain(".8gent-throwaway");
	});

	test("a privilege UNKNOWN escalates too - a claim about throwaway is not a pass", () => {
		const { needs } = needsHuman([
			{
				name: "privilege",
				pass: null,
				detail: "uid 0, and only an assertion says this host is throwaway (CI) - nothing about the machine confirms it. Treat as unattended, not exempt",
			},
		]);
		expect(needs.length).toBe(1);
		expect(needs[0].what).toContain("only an environment variable");
		expect(needs[0].options.join(" ")).toContain("a marker, not a variable");
	});

	test("a privilege PASS escalates nothing, and does not disturb the all-clear", () => {
		const r = render([pass("workspace"), { name: "privilege", pass: true, detail: "uid 1000" }]);
		expect(r).toContain("nothing needs you");
		expect(r).toContain("no check failed");
	});

	test("the rendered section names the evidence, the why, and the options", () => {
		const text = render([unknown("gh", "gh absent - a workflow that calls it will fail")]);
		expect(text).toContain("evidence:");
		expect(text).toContain("why not me:");
		expect(text).toContain("options:");
	});
});
