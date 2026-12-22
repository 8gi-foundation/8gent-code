/**
 * The one resolver: what wire shape does this provider speak, and what is its endpoint?
 *
 * Five separate places decided the request shape and none of them read the field that records it,
 * which is how a correct key, a correct model and a correct endpoint produced a 404 for hours
 * (MINIMAX-404.md). The rule this module exists to enforce:
 *
 *   A PROVIDER'S SHAPE IS ONE FACT, DECIDED ONCE, AND EVERY CALLER ASKS.
 *
 * The fact comes from `compat` when declared, and from the base URL otherwise - because an endpoint
 * ending in /anthropic serves the Messages API and nothing else there, and MINIMAX_BASE_URL may point
 * at either of MiniMax's two endpoints.
 *
 * Deliberately pure and dependency-free: it is the thing other modules import, so a cycle here would
 * be a cycle everywhere.
 */

export type WireShape = "openai" | "anthropic" | "ollama";

export type ShapeInput = {
	/** The provider's name. Used only where the URL cannot say. */
	name: string;
	/** The resolved base URL, if any. The strongest evidence of the shape. */
	baseUrl?: string;
	/** The declared compat, when the provider carries one. Beats the name, loses to nothing. */
	compat?: string;
};

/**
 * Which shape a provider speaks.
 *
 * Order of authority, and each step exists because of a real mismatch:
 *   1. an explicit `compat` - someone wrote it down;
 *   2. an `/anthropic` path segment - the endpoint cannot serve anything else there;
 *   3. the two providers that have native branches by name (ollama), and `anthropic` by name;
 *   4. otherwise OpenAI-compatible, which is the interoperable default.
 */
export function wireShapeFor(input: ShapeInput): WireShape {
	if (input.compat === "anthropic" || input.compat === "ollama" || input.compat === "openai") {
		return input.compat;
	}
	if (/\/anthropic(\/|$)/.test(input.baseUrl ?? "")) return "anthropic";
	if (input.name === "ollama") return "ollama";
	if (input.name === "anthropic") return "anthropic";
	return "openai";
}

/** The URL a request should be sent to, given the shape. Strips any shape we are not using. */
export function endpointFor(shape: WireShape, baseUrl: string): string {
	const trimmed = baseUrl.trim().replace(/\/+$/, "");
	if (shape === "ollama") {
		return /\/api\/chat$/.test(trimmed) ? trimmed : `${trimmed.replace(/\/v1$/, "")}/api/chat`;
	}
	if (shape === "anthropic") {
		if (/\/messages$/.test(trimmed)) return trimmed;
		// A base that is NOT on an /anthropic path cannot serve the Messages API, and inventing
		// "/anthropic" would be guessing at a provider's routing. Return what was given so the
		// failure names the real endpoint instead of a fabricated one.
		return `${trimmed}/messages`;
	}
	if (/\/chat\/completions$/.test(trimmed)) return trimmed;
	if (/\/v1$/.test(trimmed)) return `${trimmed}/chat/completions`;
	return `${trimmed}/v1/chat/completions`;
}

/** True when the base URL and the shape agree, so a mismatch can be named before a request is made. */
export function shapeMatchesUrl(shape: WireShape, baseUrl: string): boolean {
	if (!baseUrl) return true;
	const anthropicUrl = /\/anthropic(\/|$)/.test(baseUrl);
	if (shape === "anthropic") return anthropicUrl || !/\/v1$/.test(baseUrl.replace(/\/+$/, ""));
	return !anthropicUrl;
}

/** The sentence a mismatch deserves: which two facts disagree, and both of them. */
export function mismatchMessage(input: ShapeInput, shape: WireShape): string | null {
	if (shapeMatchesUrl(shape, input.baseUrl ?? "")) return null;
	return (
		`provider "${input.name}": base URL ${input.baseUrl} and shape "${shape}" disagree - ` +
		`an /anthropic endpoint serves /messages, and an OpenAI endpoint serves /chat/completions. ` +
		`Set "compat" or change the base URL; sending this pairing returns 404.`
	);
}
