/**
 * The reasoning strip decides whether a provider survives its second call, so the
 * behaviour is pinned here.
 */

import { describe, expect, test } from "bun:test";
import { stripReasoningParts } from "./strip-reasoning";

describe("stripReasoningParts", () => {
	test("drops the reasoning parts from an assistant message", () => {
		const messages = [
			{ role: "user", content: "hi" },
			{
				role: "assistant",
				content: [
					{ type: "reasoning", text: "thinking" },
					{ type: "text", text: "hello" },
				],
			},
		] as never;
		const out = stripReasoningParts(messages);
		expect((out[1].content as Array<{ type: string }>).map((p) => p.type)).toEqual(["text"]);
		expect((out[1].content as Array<{ text: string }>)[0].text).toBe("hello");
	});

	test("leaves a user message alone", () => {
		const messages = [{ role: "user", content: "hi" }] as never;
		expect(stripReasoningParts(messages)).toBe(messages);
	});

	test("returns the same array when there is nothing to strip", () => {
		const messages = [{ role: "assistant", content: "just text" }] as never;
		expect(stripReasoningParts(messages)).toBe(messages);
	});

	test("an assistant message that was only reasoning becomes empty text", () => {
		const messages = [
			{ role: "assistant", content: [{ type: "reasoning", text: "thinking" }] },
		] as never;
		const out = stripReasoningParts(messages);
		expect(out[0].content).toBe("");
	});

	test("the message count and order do not change", () => {
		const messages = [
			{ role: "user", content: "one" },
			{
				role: "assistant",
				content: [
					{ type: "reasoning", text: "t" },
					{ type: "text", text: "two" },
				],
			},
			{ role: "user", content: "three" },
		] as never;
		const out = stripReasoningParts(messages);
		expect(out).toHaveLength(3);
		expect(out[0].content as string).toBe("one");
		expect(out[2].content as string).toBe("three");
	});
});
