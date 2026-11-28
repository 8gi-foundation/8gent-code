/**
 * Drop the reasoning parts from the assistant messages.
 *
 * The SDK rebuilds each step's messages as the run's input plus every response so far,
 * so the assistant's reasoning parts are sent back to the provider on the NEXT call.
 * An OpenAI-compatible provider that does not know the "reasoning_content" field
 * rejects the whole message - so the second call fails with an error about the first
 * assistant message. That is why a provider can answer one request and fail the next
 * (8gent-code#370): Groq answers "Reply with exactly: PONG" and then rejects the
 * replay of its own thinking.
 *
 * The reasoning is the model's private thinking. Dropping it costs the provider some
 * context and buys a second call.
 */

import type { ModelMessage } from "ai";

export function stripReasoningParts(messages: ModelMessage[]): ModelMessage[] {
	let changed = false;
	const out = messages.map((message) => {
		if (message.role !== "assistant" || !Array.isArray(message.content)) return message;
		const parts = message.content as Array<{ type?: string }>;
		const kept = parts.filter((part) => part?.type !== "reasoning");
		if (kept.length === parts.length) return message;
		changed = true;
		// An assistant message that was nothing but reasoning becomes empty text: an
		// empty content array is not a valid message.
		return { ...message, content: kept.length === 0 ? "" : kept } as ModelMessage;
	});
	return changed ? out : messages;
}
