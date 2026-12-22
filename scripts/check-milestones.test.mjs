/**
 * The record of the milestones must match the trackers.
 *
 * The record is `docs/milestones.md`, and it is a record of a reading - with
 * the date and the commands that produced it. A record that stops being true
 * is worse than no record, because it is read as current.
 *
 * Two things have already gone stale under it: Forgejo's milestone counters
 * do not move when an issue is closed, so quoting them made the record say
 * "4 open, 0 closed" for a milestone whose four issues were all closed; and
 * the eight milestones GitHub had on 1 October are gone.
 *
 * So the check reads the trackers and compares them with the record. These
 * tests cover the reading and the comparison - the parts that decide whether
 * a drift is seen at all.
 */
import { describe, expect, it } from "bun:test";

import { compareMilestones, parseRecord } from "./check-milestones.mjs";

const RECORD = `### #1 Moonshot: Eight System One

*state open* - created 2026-09-28, no due date. 1 issue, 1 open.

- **#14** (open) Moonshot PRD: Eight System One

### #2 Enforced execution boundaries

*state open* - created 2026-10-01, no due date. 4 issues, 0 open.

- **#11** (closed) the RSI loop
- **#12** (closed) the sandbox
- **#15** (closed) the host CLI
- **#16** (closed) the policy
`;

describe("the record's reading", () => {
	it("reads the milestones, their state and their issues", () => {
		const read = parseRecord(RECORD);
		expect(read).toHaveLength(2);
		expect(read[0].id).toBe(1);
		expect(read[0].title).toBe("Moonshot: Eight System One");
		expect(read[0].state).toBe("open");
		expect(read[0].issues).toEqual([{ number: 14, state: "open", title: "" }]);
		expect(read[1].issues.map((i) => i.state)).toEqual([
			"closed",
			"closed",
			"closed",
			"closed",
		]);
	});

	it("reads nothing from a document with no milestones", () => {
		expect(parseRecord("# A document\n\nNothing here.\n")).toEqual([]);
	});
});

describe("the comparison", () => {
	const recorded = parseRecord(RECORD);

	it("finds no difference when the record is current", () => {
		const measured = [
			{
				id: 1,
				title: "Moonshot: Eight System One",
				state: "open",
				issues: [{ number: 14, state: "open", title: "Moonshot PRD" }],
			},
			{
				id: 2,
				title: "Enforced execution boundaries",
				state: "open",
				issues: [
					{ number: 11, state: "closed", title: "a" },
					{ number: 12, state: "closed", title: "b" },
					{ number: 15, state: "closed", title: "c" },
					{ number: 16, state: "closed", title: "d" },
				],
			},
		];
		expect(compareMilestones(measured, recorded)).toEqual([]);
	});

	it("sees an issue that was closed after the record was written", () => {
		// The case that happened: all four issues closed, and the record still
		// said four open because Forgejo's counter had not moved.
		const measured = [
			{
				id: 1,
				title: "Moonshot: Eight System One",
				state: "open",
				issues: [{ number: 14, state: "open", title: "Moonshot PRD" }],
			},
			{
				id: 2,
				title: "Enforced execution boundaries",
				state: "open",
				issues: [
					{ number: 11, state: "open", title: "a" },
					{ number: 12, state: "closed", title: "b" },
					{ number: 15, state: "closed", title: "c" },
					{ number: 16, state: "closed", title: "d" },
				],
			},
		];
		const differences = compareMilestones(measured, recorded);
		expect(differences).toHaveLength(1);
		expect(differences[0]).toContain("#11");
		expect(differences[0]).toContain("open on the tracker and closed in the record");
	});

	it("sees a milestone that is not in the record", () => {
		const measured = [
			...recorded,
			{ id: 3, title: "A new milestone", state: "open", issues: [] },
		];
		const differences = compareMilestones(measured, recorded);
		expect(differences).toHaveLength(1);
		expect(differences[0]).toContain("not in the record");
	});

	it("sees a milestone in the record that the tracker has lost", () => {
		const differences = compareMilestones([], recorded);
		expect(differences).toHaveLength(2);
		expect(differences[0]).toContain("is in the record and is not on the tracker");
	});

	it("sees a milestone that changed its name", () => {
		const measured = [{ ...recorded[0], title: "Moonshot: Eight System Two" }, recorded[1]];
		const differences = compareMilestones(measured, recorded);
		expect(differences).toHaveLength(1);
		expect(differences[0]).toContain("Eight System Two");
	});

	it("sees an issue that is in the record and not on the tracker", () => {
		const measured = [
			{ ...recorded[0], issues: [] },
			recorded[1],
		];
		const differences = compareMilestones(measured, recorded);
		expect(differences).toHaveLength(1);
		expect(differences[0]).toContain("#14");
	});
});
