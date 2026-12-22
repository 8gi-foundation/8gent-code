import { describe, expect, it } from "bun:test";
import { whyOf } from "./cron";

describe("the reason a job failed", () => {
	it("takes the first line of the error output", () => {
		expect(whyOf("[milestones] milestone #2 is closed on the tracker and open in the record")).toBe(
			": [milestones] milestone #2 is closed on the tracker and open in the record",
		);
	});

	it("skips the blank lines before it", () => {
		expect(whyOf("\n\n  [milestones] a difference  \nmore output\n")).toBe(
			": [milestones] a difference",
		);
	});

	it("says nothing when there was no error output", () => {
		expect(whyOf("")).toBe("");
		expect(whyOf("   \n  \n")).toBe("");
	});

	it("keeps the job file readable: one line, and bounded", () => {
		const long = "x".repeat(400);
		const why = whyOf(long);
		expect(why.length).toBeLessThanOrEqual(165);
		expect(why.endsWith("...")).toBe(true);
	});
});
