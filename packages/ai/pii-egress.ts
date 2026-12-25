/**
 * 8gent AI - personal-data gate for the text-tool and AI-SDK paths (#67).
 *
 * The legacy paths (ProviderManager.chat, OpenRouterClient, DeepSeekClient)
 * already anonymize, verify and fail closed before a hosted send. The
 * text-tool POST (buildTextToolCall) and the AI-SDK model (createModel) did
 * not, so a hosted base URL received the user's raw text. This module wires
 * those two paths to the SAME gate: the anonymizer, verifyClean and the
 * stream de-anonymizer from packages/permissions/pii-anonymizer.ts, and the
 * same local-or-hosted test as the registry (isCloudProvider). It adds no
 * detector and changes no policy.
 *
 * Only a model that runs on this machine is left untouched: an address here is not enough,
 * because Ollama forwards a cloud tag from localhost to ollama.com (leavesMachine).
 */

import { contentModelId, newModelId } from "../core/model-id";
import {
	anonymizeMessages,
	createStreamDeanonymizer,
	deanonymize,
	verifyClean,
} from "../permissions/pii-anonymizer";
import { isCloudProvider } from "../providers";
import { modelOnDevice } from "../providers/local-providers";

/** True when a request to `url` leaves this machine. Same test the registry gate uses. */
export function isHostedUrl(url: string): boolean {
	return isCloudProvider({ baseUrl: url });
}

/**
 * True when a chat request can leave this machine: the address is hosted, or the model behind a
 * local address does not run here (modelOnDevice, the answer every privacy check uses).
 */
export function leavesMachine(provider: string, model: string, url: string): boolean {
	return isHostedUrl(url) || !modelOnDevice(provider, model, process.env, url);
}

function hostOf(url: string): string {
	try {
		return new URL(url).host || url;
	} catch {
		return "the hosted endpoint";
	}
}

/** The gate refused a hosted send. The message is meant for the user as is. */
export class PiiGateRefusal extends Error {
	constructor(url: string) {
		super(
			`Personal data could not be removed from this request, so nothing was sent to ${hostOf(url)}. ` +
				"Use a local model for it, or take the personal details out and try again.",
		);
		this.name = "PiiGateRefusal";
	}
}

type StringMap = (s: string) => string;

/** Apply `f` to every string and number leaf of a value (object keys kept). */
function mapLeaves(v: unknown, f: StringMap): unknown {
	if (typeof v === "string") return f(v);
	if (typeof v === "number") {
		const out = f(String(v));
		return out === String(v) ? v : out;
	}
	if (Array.isArray(v)) return v.map((x) => mapLeaves(x, f));
	if (v && typeof v === "object") {
		return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, mapLeaves(x, f)]));
	}
	return v;
}

/** Tool-call arguments: a JSON string (OpenAI wire) or an object. Leaves are mapped, JSON kept valid. */
function mapArguments(a: unknown, f: StringMap): unknown {
	if (typeof a !== "string") return mapLeaves(a, f);
	let parsed: unknown;
	try {
		parsed = JSON.parse(a);
	} catch {
		return f(a);
	}
	return JSON.stringify(mapLeaves(parsed, f));
}

/** An inline image: the only data: string sent without masking or verification (#96 F2). */
const IMAGE_DATA_RE = /^data:image\/(png|jpeg|gif|webp);base64,[A-Za-z0-9+/]*={0,2}$/;
const isImageData = (s: string) => IMAGE_DATA_RE.test(s);

/** A non-image data: string is text in disguise, so it is masked like text. */
const maskDataUrl = (s: unknown, f: StringMap) =>
	typeof s === "string" && s.startsWith("data:") && !isImageData(s) ? f(s) : s;

/**
 * A tool-call id as it may leave. The model host makes these, some as UUIDs, and about one UUID
 * in six has a phone number's shape, which verification refuses (#184). Such an id is replaced
 * by one of ours. The same id always gives the same one, so a call and its result still match,
 * and nothing is mapped back: the host only ever compares ids inside one request.
 */
const callId = (id: unknown): unknown =>
	typeof id === "string" && !verifyClean(id) ? contentModelId(ID_SALT + id, 16) : id;
/** Fresh per run, so an id that hides a real number cannot be looked up by its replacement. */
const ID_SALT = newModelId("", 32);

/**
 * Apply `f` to the maskable text of one chat message: string content, text
 * parts of array content, tool-call argument values, and data: strings that
 * are not image base64. Tool-call ids go through `callId`. Everything else
 * (role, names, images) is copied as is and checked by verification.
 */
function mapMessageText<T>(m: T, f: StringMap): T {
	if (!m || typeof m !== "object") return m;
	const src = m as Record<string, unknown>;
	const out: Record<string, unknown> = { ...src };
	if (typeof src.content === "string") out.content = f(src.content);
	else if (Array.isArray(src.content)) {
		out.content = src.content.map((p) => {
			const part = p as { type?: unknown; text?: unknown; image_url?: { url?: unknown } } | null;
			if (part && part.type === "text" && typeof part.text === "string") return { ...part, text: f(part.text) };
			if (part && part.type === "image_url" && part.image_url) {
				const url = maskDataUrl(part.image_url.url, f);
				return url === part.image_url.url ? p : { ...part, image_url: { ...part.image_url, url } };
			}
			return p;
		});
	}
	if (Array.isArray(src.images)) out.images = src.images.map((u) => maskDataUrl(u, f));
	if ("tool_call_id" in src) out.tool_call_id = callId(src.tool_call_id);
	if (Array.isArray(src.tool_calls)) {
		out.tool_calls = src.tool_calls.map((raw) => {
			const id = (raw as { id?: unknown } | null)?.id;
			const tc = id === undefined ? raw : { ...(raw as object), id: callId(id) };
			const fn = (tc as { function?: Record<string, unknown> } | null)?.function;
			if (!fn || fn.arguments == null) return tc;
			return { ...(tc as object), function: { ...fn, arguments: mapArguments(fn.arguments, f) } };
		});
	}
	return out as T;
}

/** Every string an outbound message would carry, keys included, images excluded. */
function outboundStrings(v: unknown, out: string[], key = ""): void {
	if (typeof v === "string") {
		if (isImageData(v)) return; // an image, not text
		if (key === "arguments") {
			try {
				outboundStrings(JSON.parse(v), out);
				return;
			} catch {
				// not JSON: checked as plain text below
			}
		}
		out.push(v);
	} else if (typeof v === "number") {
		out.push(String(v));
	} else if (Array.isArray(v)) {
		for (const x of v) outboundStrings(x, out, key);
	} else if (v && typeof v === "object") {
		for (const [k, x] of Object.entries(v)) {
			out.push(k);
			outboundStrings(x, out, k);
		}
	}
}

/**
 * Apply `f` to every string of a tool declaration (OpenAI `tools` entry or
 * legacy `functions` entry): descriptions, parameter descriptions, enum
 * values. `name` and `type` strings and the `required` list (parameter names)
 * stay as they are, so the model can still call the tool; object keys are
 * never touched.
 */
function mapToolText(v: unknown, f: StringMap, key = ""): unknown {
	if (typeof v === "string") return key === "name" || key === "type" ? v : f(v);
	if (key === "required" && Array.isArray(v) && v.every((x) => typeof x === "string")) return v;
	if (Array.isArray(v)) return v.map((x) => mapToolText(x, f));
	if (v && typeof v === "object") {
		return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, mapToolText(x, f, k)]));
	}
	return v;
}

/**
 * Top-level request fields that carry no free text: the model id, stream
 * switches and numeric or boolean sampling parameters. Every other top-level
 * field is masked (#96 item 7), so a vendor extension or a new text-bearing
 * field (stop, prediction, tool_choice, function_call, instructions, system,
 * prompt, response_format, ...) is covered without being listed.
 */
const SAFE_TOP_LEVEL = new Set([
	"model",
	"stream",
	"stream_options",
	"temperature",
	"top_p",
	"top_k",
	"n",
	"seed",
	"max_tokens",
	"max_completion_tokens",
	"frequency_penalty",
	"presence_penalty",
	"logprobs",
	"top_logprobs",
	"parallel_tool_calls",
	"store",
	"service_tier",
	"reasoning_effort",
]);

/**
 * The request fields other than messages and the tool arrays: `user` and
 * `metadata` have every string value masked (keys kept), any other field not
 * in SAFE_TOP_LEVEL gets the tool-declaration rule (every string masked except
 * `name`, `type` and a `required` list; object keys untouched). Masked, not
 * verified, like tool text.
 */
function mapRestText(rest: Record<string, unknown>, f: StringMap): Record<string, unknown> {
	const out: Record<string, unknown> = {};
	for (const [k, v] of Object.entries(rest)) {
		if (SAFE_TOP_LEVEL.has(k)) out[k] = v;
		else if (k === "metadata" || k === "user") out[k] = mapLeaves(v, f);
		else out[k] = mapToolText(v, f);
	}
	return out;
}

/**
 * Anonymize a chat message list bound for `url`, and the tool declarations
 * sent with it, in one pass so they share one pseudonym map. Every outbound
 * message string is verified clean; tool strings are masked, not verified
 * (FULLNAME_RE would refuse Title Case tool text, #96 F1). `rest` carries the
 * other request fields (see mapRestText), masked in the same pass.
 * Throws
 * PiiGateRefusal (nothing may be sent) when the anonymizer fails or personal
 * data survives anywhere in the messages.
 */
export function gateOutboundRequest<T, U>(
	messages: T[],
	tools: U[],
	url: string,
	rest: Record<string, unknown> = {},
): { messages: T[]; tools: U[]; rest: Record<string, unknown>; map: Map<string, string> } {
	try {
		const leaves: { role: string; content: string }[] = [];
		const collect = (s: string) => {
			leaves.push({ role: "leaf", content: s });
			return s;
		};
		for (const m of messages) mapMessageText(m, collect);
		for (const t of tools) mapToolText(t, collect);
		mapRestText(rest, collect);
		const gated = anonymizeMessages(leaves);
		let next = 0;
		const take = () => gated.messages[next++].content;
		const clean = messages.map((m) => mapMessageText(m, take));
		const cleanTools = tools.map((t) => mapToolText(t, take) as U);
		const cleanRest = mapRestText(rest, take);
		const strings: string[] = [];
		outboundStrings(clean, strings);
		if (next !== leaves.length || !verifyClean(strings.join("\n"))) throw new Error("not clean");
		return { messages: clean, tools: cleanTools, rest: cleanRest, map: gated.map };
	} catch {
		throw new PiiGateRefusal(url);
	}
}

/**
 * What a chat client may send to `model` at `url`. A model on this machine gets everything as it
 * is, with an empty map; any other gets pseudonyms. The reply goes through deanonymizeDeep with
 * the map. Throws PiiGateRefusal, before anything is sent, when personal data cannot be taken out.
 */
export function outboundFor<T, U = object>(
	provider: string,
	model: string,
	url: string,
	messages: T[],
	tools: U[] = [],
): { messages: T[]; tools: U[]; map: Map<string, string> } {
	return leavesMachine(provider, model, url)
		? gateOutboundRequest(messages, tools, url)
		: { messages, tools, map: new Map() };
}

/** gateOutboundRequest for a request that declares no tools. */
export function gateOutboundMessages<T>(
	messages: T[],
	url: string,
): { messages: T[]; map: Map<string, string> } {
	const { messages: clean, map } = gateOutboundRequest(messages, [], url);
	return { messages: clean, map };
}

/** Restore real values in every string leaf (content and tool-call arguments alike). */
export function deanonymizeDeep<T>(v: T, map: Map<string, string>): T {
	if (map.size === 0) return v;
	return mapLeaves(v, (s) => deanonymize(s, map)) as T;
}

/**
 * Restore an OpenAI-compatible SSE stream. Content and tool-call argument
 * deltas each get their own stream de-anonymizer, so a pseudonym split across
 * frames is still restored; whatever is held back is released on the frame
 * that carries finish_reason.
 */
function sseRestorer(map: Map<string, string>): TransformStream<Uint8Array, Uint8Array> {
	const decoder = new TextDecoder();
	const encoder = new TextEncoder();
	const restorers = new Map<string, ReturnType<typeof createStreamDeanonymizer>>();
	const restorer = (key: string) => {
		let r = restorers.get(key);
		if (!r) {
			r = createStreamDeanonymizer(map);
			restorers.set(key, r);
		}
		return r;
	};
	type Delta = {
		content?: unknown;
		tool_calls?: Array<{ index?: unknown; function?: { arguments?: unknown } }>;
	};
	const restoreFrame = (payload: string): string => {
		let frame: { choices?: Array<{ index?: unknown; delta?: Delta; finish_reason?: unknown }> };
		try {
			frame = JSON.parse(payload);
		} catch {
			return payload;
		}
		for (const choice of frame.choices ?? []) {
			const c = String(choice.index ?? 0);
			const delta = (choice.delta ??= {});
			if (typeof delta.content === "string") delta.content = restorer(`${c}:content`).push(delta.content);
			for (const [n, tc] of (delta.tool_calls ?? []).entries()) {
				const args = tc.function?.arguments;
				if (typeof args === "string" && tc.function) {
					tc.function.arguments = restorer(`${c}:tool:${String(tc.index ?? n)}`).push(args);
				}
			}
			if (choice.finish_reason == null) continue;
			for (const [key, r] of restorers) {
				if (!key.startsWith(`${c}:`)) continue;
				const held = r.flush();
				if (!held) continue;
				if (key.endsWith(":content")) {
					delta.content = `${typeof delta.content === "string" ? delta.content : ""}${held}`;
				} else {
					const index = Number(key.slice(key.lastIndexOf(":") + 1));
					(delta.tool_calls ??= []).push({ index, function: { arguments: held } });
				}
			}
		}
		return JSON.stringify(frame);
	};
	let buf = "";
	const restoreLine = (line: string): string => {
		const m = /^data:\s?(.*)$/.exec(line);
		if (!m || m[1].trim() === "[DONE]") return line;
		return `data: ${restoreFrame(m[1])}`;
	};
	return new TransformStream({
		transform(chunk, controller) {
			buf += decoder.decode(chunk, { stream: true });
			const lines = buf.split("\n");
			buf = lines.pop() ?? "";
			if (lines.length) controller.enqueue(encoder.encode(`${lines.map(restoreLine).join("\n")}\n`));
		},
		flush(controller) {
			const rest = buf + decoder.decode();
			if (rest) controller.enqueue(encoder.encode(restoreLine(rest)));
		},
	});
}

/** A hosted reply with every pseudonym restored (JSON body, or SSE stream). */
async function restoreResponse(res: Response, map: Map<string, string>): Promise<Response> {
	if (map.size === 0) return res;
	const headers = new Headers(res.headers);
	headers.delete("content-length");
	const init = { status: res.status, statusText: res.statusText, headers };
	if ((headers.get("content-type") ?? "").includes("text/event-stream") && res.body) {
		return new Response(res.body.pipeThrough(sseRestorer(map)), init);
	}
	const text = await res.text();
	let restored: string;
	try {
		restored = JSON.stringify(deanonymizeDeep(JSON.parse(text), map));
	} catch {
		restored = deanonymize(text, map);
	}
	return new Response(restored, init);
}

/**
 * Wrap a fetch so a hosted chat request carries pseudonyms only, and its reply
 * comes back with real values. A local URL goes straight to `base`, unless
 * `offDevice` says the model behind it runs elsewhere. A hosted request whose
 * body cannot be read or proven clean is refused before `base` is called.
 */
export function piiGatedFetch(base: typeof fetch, offDevice = false): typeof fetch {
	return (async (input: string | URL | Request, init?: RequestInit) => {
		const url = input instanceof Request ? input.url : String(input);
		if (!offDevice && !isHostedUrl(url)) return base(input, init);
		const body = init?.body;
		if (body == null) {
			if (input instanceof Request && input.body) throw new PiiGateRefusal(url);
			return base(input, init); // no payload, nothing to gate
		}
		if (typeof body !== "string") throw new PiiGateRefusal(url);
		let parsed: Record<string, unknown>;
		try {
			parsed = JSON.parse(body);
		} catch {
			throw new PiiGateRefusal(url);
		}
		if (!Array.isArray(parsed?.messages)) {
			if (!verifyClean(body)) throw new PiiGateRefusal(url);
			return base(input, init);
		}
		// Tool declarations (OpenAI `tools`, legacy `functions`) are masked with the messages (#96 F1).
		const tools = Array.isArray(parsed.tools) ? parsed.tools : [];
		const functions = Array.isArray(parsed.functions) ? parsed.functions : [];
		// Every other top-level field is masked too unless it is a known-safe scalar (#96 item 7).
		const rest: Record<string, unknown> = {};
		for (const [k, v] of Object.entries(parsed)) {
			if (k === "messages" || ((k === "tools" || k === "functions") && Array.isArray(v))) continue;
			rest[k] = v;
		}
		const gated = gateOutboundRequest(parsed.messages, [...tools, ...functions], url, rest);
		const next: Record<string, unknown> = { ...parsed, messages: gated.messages, ...gated.rest };
		if (Array.isArray(parsed.tools)) next.tools = gated.tools.slice(0, tools.length);
		if (Array.isArray(parsed.functions)) next.functions = gated.tools.slice(tools.length);
		const res = await base(input, { ...init, body: JSON.stringify(next) });
		return restoreResponse(res, gated.map);
	}) as typeof fetch;
}
