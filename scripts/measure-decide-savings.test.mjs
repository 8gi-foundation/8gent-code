/**
 * The measurement rig must say what it measured, and must not report a
 * saving of zero when it measured nothing.
 *
 * M2's done-when is a number, and a number that means "there was no model"
 * is worse than no number.
 */
import { describe, expect, it } from "bun:test";

import { measureSession, measureDecideSavings, syntheticSession } from "./measure-decide-savings.mjs";

describe("the measurement rig", () => {
	it("builds a session worth compressing", () => {
		const session = syntheticSession();
		expect(session.length).toBeGreaterThan(10);
		expect(session[0].role).toBe("user");
	});

	it("counts a session's tokens", () => {
		const session = measureSession(syntheticSession(10));
		expect(session.turns).toBe(10);
		expect(session.tokens).toBeGreaterThan(0);
	});

	it("counts the same session the same way twice", () => {
		const a = measureSession(syntheticSession(8));
		const b = measureSession(syntheticSession(8));
		expect(a.tokens).toBe(b.tokens);
	});

	it("reports what it measured and which backend answered", async () => {
		const result = await measureDecideSavings();
		expect(typeof result.backend).toBe("string");
		expect(result.backend.length).toBeGreaterThan(0);
		expect(result.session.tokens).toBeGreaterThan(0);
		expect(typeof result.tokensAvoided).toBe("number");
		expect(result.measured).toBe(result.backend !== "none");
	});

	it("does not report a saving of zero as a measurement", async () => {
		// With no backend the rig says it could not measure. The rig must not
		// claim a zero that means "no model".
		const result = await measureDecideSavings();
		if (!result.measured) {
			expect(result.backend).toBe("none");
			expect(result.note.length).toBeGreaterThan(0);
		}
	});
});
