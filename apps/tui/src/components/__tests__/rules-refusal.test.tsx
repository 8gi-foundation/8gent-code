/**
 * What a person reads when the rules changed and every tool is off, as the terminal app
 * draws it: relayed in a reply, and opened under the stopped call.
 */

import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { renderToString } from "ink";
import {
	changedRulesMessage,
	deleteRecordCommand,
} from "../../../../../packages/permissions/policy-engine.js";
import { outputBody, viewOutput } from "../../lib/tool-output.js";
import { MessageList } from "../message-list.js";

const PERMISSIONS = join(import.meta.dir, "../../../../../packages/permissions");
const BUILT_IN = readFileSync(join(PERMISSIONS, "default-policies.yaml"), "utf-8");
const HOME = "/Users/a-person-with-a-long-name";
const USUAL = deleteRecordCommand(`${HOME}/.8gent/policy-checksum`, HOME, HOME) ?? "";
const MOVED = deleteRecordCommand("/Volumes/Work/8gent-data/policy-checksum", HOME, HOME) ?? "";

/** The real text, with the file and the command of the person above in place of this machine's. */
const refusal = (command: string) =>
	changedRulesMessage("0".repeat(64), "1".repeat(64), [BUILT_IN, "own rules"])
		.replace(/^.*policies\.yaml$/m, `${HOME}/.8gent/policies.yaml`)
		.replace(/^(?:rm|del) .*$/m, () => command);

function reply(content: string, width: number): string[] {
	const messages = [{ id: "a1", role: "assistant" as const, content, timestamp: new Date(0) }];
	return renderToString(
		<MessageList
			messages={messages}
			contentWidth={width}
			animateTyping={false}
			showAnimations={false}
			turnRunning={false}
			rowBudget={200}
		/>,
		{ columns: width },
	)
		.split("\n")
		.map((line) => line.replace(/^\s*│?\s*/, "").trimEnd());
}

const opened = (content: string, width: number) =>
	viewOutput(outputBody(content, "blocked"), { status: "blocked", expanded: true, width, seq: 1 })
		.lines;

describe("the refusal when the rules changed", () => {
	for (const [width, command] of [
		[40, USUAL],
		[100, USUAL],
		[100, MOVED],
	] as const) {
		test(`${width} columns: ${command} is one row, with nothing else on it`, () => {
			for (const lines of [reply(refusal(command), width), opened(refusal(command), width)]) {
				expect(lines).toContain(command);
				expect(lines[lines.indexOf(command) - 1]).toBe("");
				expect(lines[lines.indexOf(command) + 1]).toBe("");
			}
		});
	}

	test("40 columns: the opened call cuts no sentence", () => {
		expect(opened(refusal(USUAL), 40).filter((line) => line.includes("…"))).toEqual([]);
	});
});
