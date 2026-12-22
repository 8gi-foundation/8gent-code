/**
 * A voice reply that comes back empty draws the muted "No reply." chat already
 * uses for a reply-less turn (message-list.tsx), not an empty bubble and not a
 * stock word (#158).
 */

import { describe, expect, test } from "bun:test";
import { renderToString } from "ink";
import type { Message } from "../../app.js";
import { voiceReplyMessage, voiceReplyText } from "../../lib/voice-reply.js";
import { MessageList } from "../message-list.js";

const at = new Date("2026-12-22T10:00:00Z");
const heard: Message = { id: "u1", role: "user", content: "🎤 what's next", timestamp: at };

const draw = (messages: Message[], turnRunning: boolean) =>
	renderToString(
		<MessageList
			messages={messages}
			animateTyping={false}
			showAnimations={false}
			scrollEnabled={false}
			contentWidth={72}
			rowBudget={20}
			turnRunning={turnRunning}
		/>,
		{ columns: 80 },
	);

describe("an empty voice reply reads No reply. (#158)", () => {
	test("a reply of only markers becomes a noReply row, drawn as the muted No reply.", () => {
		const row = voiceReplyMessage(voiceReplyText("  [_EOT_] <|im_end|> "), "v1", at);
		expect(row.content).toBe("");
		expect(row.noReply).toBe(true);
		for (const turnRunning of [false, true]) {
			const out = draw([heard, row], turnRunning);
			expect(out).toContain("No reply.");
			expect(out).not.toContain("Done.");
		}
	});

	test("a real voice reply is drawn as itself, with no No reply.", () => {
		const row = voiceReplyMessage(voiceReplyText("Next is the deploy[_EOT_]"), "v2", at);
		expect(row.noReply).toBeUndefined();
		const out = draw([heard, row], false);
		expect(out).toContain("Next is the deploy");
		expect(out).not.toContain("No reply.");
	});

	test("an empty assistant row that is not marked stays as it was", () => {
		const plain: Message = { id: "a1", role: "assistant", content: "", timestamp: at };
		expect(draw([heard, plain], false)).not.toContain("No reply.");
	});
});
