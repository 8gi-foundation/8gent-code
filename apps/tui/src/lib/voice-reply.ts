import type { Message } from "../app.js";

/**
 * What voice mode shows and speaks for a model reply (#154).
 *
 * Marker tokens are stripped. A reply with nothing left stays empty: the voice
 * loop speaks nothing for an empty reply (silence is the default), and no
 * stock completion word is supplied in its place.
 */
export function voiceReplyText(response: string | null | undefined): string {
	return (response || "")
		.replace(/\[_EOT_\]/g, "")
		.replace(/<\|.*?\|>/g, "")
		.trim();
}

/**
 * The chat row for a voice reply. An empty reply still gets its row, marked
 * `noReply`, so the chat draws the muted "No reply." it uses for a reply-less
 * turn instead of nothing at all.
 */
export function voiceReplyMessage(text: string, id: string, timestamp: Date): Message {
	return text
		? { id, role: "assistant", content: text, timestamp }
		: { id, role: "assistant", content: "", timestamp, noReply: true };
}
