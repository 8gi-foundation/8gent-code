/**
 * Host posture: Huntley's rule as a check that can fail, and can say "not applicable".
 *
 * The distinction under test is EVIDENCE vs CLAIMS, forced by an independent review: a marker
 * file or a container is a property of the machine; CI=true and EIGHT_THROWAWAY=1 are the
 * environment's opinion of itself. Only evidence exempts root, and a claim alone is an
 * unknown - which is escalated, never green.
 */
import { describe, expect, test } from "bun:test";
import { environmentChecks } from "./doctor-environment";
import { hostPosture, postureCheck } from "./host-posture";

const env = (o: Record<string, string> = {}) => o;
const posture = (uid: number | null, o: Record<string, string> = {}, machine: { marker?: boolean; dockerEnv?: boolean } = {}) =>
	hostPosture({ uid, env: env(o), marker: machine.marker, dockerEnv: machine.dockerEnv });

describe("host posture", () => {
	test("an ordinary user passes, and the detail is the uid", () => {
		const check = postureCheck(posture(1000));
		expect(check.pass).toBe(true);
		expect(check.detail).toBe("uid 1000");
	});

	test("root with no evidence FAILS, and names the workspace at risk", () => {
		const check = postureCheck(posture(0), "/srv/app");
		expect(check.pass).toBe(false);
		expect(check.detail).toContain("uid 0");
		expect(check.detail).toContain("/srv/app");
		expect(check.detail).toContain("dubious ownership");
	});

	// The rule that matters, and the reason CI containers must not trip it: CI runs as root
	// by design, and a check that fails there is a check the first person disables.
	test("root inside a container PASSES - the container is machine evidence", () => {
		const check = postureCheck(posture(0, {}, { dockerEnv: true }));
		expect(check.pass).toBe(true);
		expect(check.detail).toContain("throwaway");
		expect(check.detail).toContain("container");
	});

	test("root with a marker file PASSES - provisioned, so it is evidence", () => {
		const check = postureCheck(posture(0, {}, { marker: true }));
		expect(check.pass).toBe(true);
		expect(check.detail).toContain("/.8gent-throwaway");
	});

	// THE REVIEW'S FINDING: CI alone is an assertion, not a property. A self-hosted runner on
	// a production box sets CI, so this must be unknown - not green.
	test("root with only CI set is UNKNOWN, never a pass", () => {
		const check = postureCheck(posture(0, { CI: "true" }));
		expect(check.pass).toBe(null);
		expect(check.detail).toContain("only an assertion");
		expect(check.detail).toContain("not exempt");
	});

	test("root with only EIGHT_THROWAWAY=1 is UNKNOWN - a variable cannot be its own permission", () => {
		const check = postureCheck(posture(0, { EIGHT_THROWAWAY: "1" }));
		expect(check.pass).toBe(null);
		expect(check.detail).toContain("EIGHT_THROWAWAY=1");
	});

	test("claims do not stack into evidence: CI + EIGHT_THROWAWAY is still unknown", () => {
		expect(postureCheck(posture(0, { CI: "1", EIGHT_THROWAWAY: "true" })).pass).toBe(null);
	});

	test("evidence + claim passes, and the evidence is what is named", () => {
		const check = postureCheck(posture(0, { CI: "1" }, { dockerEnv: true }));
		expect(check.pass).toBe(true);
		expect(check.detail).toContain("container");
		expect(check.detail).not.toContain("CI");
	});

	test("a falsy claim is not a claim: EIGHT_THROWAWAY=0 does not even make it unknown", () => {
		const check = postureCheck(posture(0, { EIGHT_THROWAWAY: "0", CI: "false" }));
		expect(check.pass).toBe(false);
		expect(posture(0, { EIGHT_THROWAWAY: "0" }).claimSignals).toEqual([]);
	});

	test("no uid (Windows) is not applicable, and it says so", () => {
		const check = postureCheck(posture(null));
		expect(check.pass).toBe(true);
		expect(check.detail).toContain("Windows");
		expect(check.detail).toContain("not the question");
	});

	test("the signals are separated: evidence and claims never share a list", () => {
		const p = posture(0, { CI: "1", EIGHT_THROWAWAY: "yes" }, { marker: true, dockerEnv: true });
		expect(p.machineSignals.length).toBe(2);
		expect(p.claimSignals.length).toBe(2);
		expect(p.throwaway).toBe(true);
		for (const s of p.machineSignals) expect(s).not.toContain("CI");
	});

	// The wiring the review said was untested: the check reaches environmentChecks, is
	// injected through the seam, and counts toward `issues` when it fails.
	test("the doctor's environmentChecks carries the check, and counts it when it fails", async () => {
		const root = await environmentChecks({
			cwd: "/srv/app",
			run: (argv: readonly string[]) => (argv.includes("--version") ? "1.0" : "ok"),
			posture: { uid: 0, root: true, machineSignals: [], claimSignals: [], throwaway: false },
		});
		const check = root.checks.find((c) => c.name === "privilege");
		expect(check?.pass).toBe(false);
		expect(root.issues).toBeGreaterThanOrEqual(1);

		const user = await environmentChecks({
			cwd: "/srv/app",
			run: (argv: readonly string[]) => (argv.includes("--version") ? "1.0" : "ok"),
			posture: { uid: 1000, root: false, machineSignals: [], claimSignals: [], throwaway: false },
		});
		expect(user.checks.find((c) => c.name === "privilege")?.pass).toBe(true);
	});

	test("the injected postures differ in `issues` by exactly one", async () => {
		const run = (argv: readonly string[]) => (argv.includes("--version") ? "1.0" : "ok");
		const asRoot = await environmentChecks({
			cwd: "/srv/app",
			run,
			posture: { uid: 0, root: true, machineSignals: [], claimSignals: [], throwaway: false },
		});
		const asUser = await environmentChecks({
			cwd: "/srv/app",
			run,
			posture: { uid: 1000, root: false, machineSignals: [], claimSignals: [], throwaway: false },
		});
		expect(asRoot.issues - asUser.issues).toBe(1);
	});
});
