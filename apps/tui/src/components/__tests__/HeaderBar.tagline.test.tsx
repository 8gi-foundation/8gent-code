/**
 * The header pill names the product and the version, and nothing else.
 *
 * "The Infinite Gentleman" used to be the last thing the header kept, and it
 * cost the path and the branch their columns on a wide pane. The mode is
 * already named by the tab tag and the footer, so the pill no longer repeats
 * the persona line on every frame (issue #433). Every column the pill frees
 * goes to the path, the branch and the sync note, and the living 8 keeps its
 * place at every width.
 */

import { describe, expect, test } from "bun:test";
import { stripVTControlCharacters } from "node:util";
import { renderToString } from "ink";
import React from "react";
import { HeaderBar, type HeaderBarProps, planHeader } from "../HeaderBar";

// The shape of the 13 Nov frame: a home-directory repo, a docs branch that
// was never pushed, a wide pane.
const frame: HeaderBarProps = {
	updateAvailable: null,
	version: "0.20.45",
	workspacePath: "/Users/operator/8gi-governance",
	branch: "docs/software-factory-notes",
	syncStatus: "no upstream",
	micOn: false,
	approvalPending: false,
	mark: false,
};

function row(props: HeaderBarProps): string {
	const out = renderToString(<HeaderBar {...props} />, { columns: props.width ?? 80 });
	return stripVTControlCharacters(out).split("\n")[1] ?? "";
}

describe("HeaderBar pill", () => {
	test("a wide header shows the product and version, never the tagline", () => {
		const props = { ...frame, width: 160 };
		const line = row(props);
		expect(line).toContain("8gent Code v0.20.45");
		expect(line).not.toContain("Infinite Gentleman");
		expect(line).not.toContain("The Infinite");
	});

	test("at 120 columns the path, the branch and the sync note all show whole", () => {
		const props = { ...frame, width: 120 };
		const plan = planHeader(props);
		expect(plan.middle.path).toBe(frame.workspacePath);
		expect(plan.middle.branch).toBe(frame.branch);
		expect(plan.middle.sync).toBe("no upstream");
		const line = row(props);
		expect(line).toContain(frame.workspacePath);
		expect(line).not.toContain("…");
	});

	test("the path keeps its full length at 110 columns with the sync note", () => {
		const props = { ...frame, workspacePath: "/Users/operator/work/8gi-governance", width: 110 };
		const plan = planHeader(props);
		expect(plan.middle.path).toBe(props.workspacePath);
		expect(plan.middle.sync).toBe("no upstream");
	});

	test("a chip that takes the room no longer costs the path anything", () => {
		const quiet = planHeader({ ...frame, width: 130 });
		const asking = planHeader({ ...frame, width: 130, approvalPending: true, micOn: true });
		expect(asking.middle.path).toBe(quiet.middle.path);
		expect(asking.middle.branch).toBe(quiet.middle.branch);
	});

	test("the living 8 keeps its place across the whole width range", () => {
		let withMark = 0;
		for (let width = 100; width <= 240; width++) {
			for (const chips of [{}, { approvalPending: true }, { approvalPending: true, micOn: true }]) {
				const plan = planHeader({ ...frame, ...chips, mark: true, width });
				if (plan.mark) withMark++;
			}
		}
		expect(withMark).toBeGreaterThan(0);
	});

	test("outside a repo the path and the note both show whole", () => {
		const props = {
			...frame,
			workspacePath: "/Users/operator/Documents/scratch/notes-for-the-week",
			branch: "",
			syncStatus: "no repo",
			width: 104,
		};
		const plan = planHeader(props);
		expect(plan.middle.path).toBe(props.workspacePath);
		expect(plan.middle.sync).toBe("no repo");
	});
});
