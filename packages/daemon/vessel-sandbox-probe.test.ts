import { afterEach, expect, test } from "bun:test";
import { refreshSecurityEnvForTests } from "../permissions/run-command-sandbox";
import { runCommandSandboxProbe } from "./vessel-work";

const saved = process.env.EIGHT_SEATBELT;
afterEach(() => {
	if (saved === undefined) delete process.env.EIGHT_SEATBELT;
	else process.env.EIGHT_SEATBELT = saved;
	refreshSecurityEnvForTests();
});

// The vessel's one sandbox read (8SO, PR 70 follow-up): required AND applied. A host
// that could apply the sandbox but was never told to require it is still a no.
test("the probe refuses unless EIGHT_SEATBELT=require reached run_command", async () => {
	for (const value of [undefined, "", "1", "0"]) {
		if (value === undefined) delete process.env.EIGHT_SEATBELT;
		else process.env.EIGHT_SEATBELT = value;
		refreshSecurityEnvForTests();
		expect(await runCommandSandboxProbe()).toEqual({
			applied: false,
			reason: "EIGHT_SEATBELT=require is not set for this daemon",
		});
	}
});

test("with require set, the answer is the sandbox's own: applied, or its real reason", async () => {
	process.env.EIGHT_SEATBELT = "require";
	refreshSecurityEnvForTests();
	const r = await runCommandSandboxProbe();
	if (r.applied) expect(["seatbelt", "bwrap"]).toContain(r.mechanism);
	else expect(r.reason).not.toContain("EIGHT_SEATBELT=require is not set");
});
