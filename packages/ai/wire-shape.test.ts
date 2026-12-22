/**
 * The resolver's properties. Every one is a pairing that produced a 404 in production.
 *
 * This is the module that replaces five scattered decisions, so the tests are the five cases plus
 * the boundary where a URL cannot say what shape it is.
 */
import { describe, expect, test } from "bun:test";
import { endpointFor, mismatchMessage, shapeMatchesUrl, wireShapeFor } from "./wire-shape";

describe("which shape a provider speaks", () => {
	test("an explicit compat wins over everything", () => {
		expect(wireShapeFor({ name: "anything", baseUrl: "https://x/v1", compat: "anthropic" })).toBe("anthropic");
		expect(wireShapeFor({ name: "anthropic", baseUrl: "https://x/anthropic/v1", compat: "openai" })).toBe("openai");
	});

	test("an unknown compat value is ignored rather than trusted", () => {
		expect(wireShapeFor({ name: "x", baseUrl: "https://x/v1", compat: "bogus" })).toBe("openai");
	});

	// The case that broke: minimax's /anthropic base with no compat.
	test("an /anthropic base URL says anthropic even with no compat and a non-anthropic name", () => {
		expect(wireShapeFor({ name: "minimax", baseUrl: "https://api.minimax.io/anthropic/v1" })).toBe("anthropic");
	});

	test("the same provider at its OpenAI endpoint says openai", () => {
		expect(wireShapeFor({ name: "minimax", baseUrl: "https://api.minimax.io/v1" })).toBe("openai");
	});

	test("the name decides only when the URL cannot", () => {
		expect(wireShapeFor({ name: "ollama" })).toBe("ollama");
		expect(wireShapeFor({ name: "anthropic" })).toBe("anthropic");
		expect(wireShapeFor({ name: "minimax" })).toBe("openai");
	});
});

describe("the endpoint", () => {
	test("anthropic appends /messages to an /anthropic base", () => {
		expect(endpointFor("anthropic", "https://api.minimax.io/anthropic/v1")).toBe(
			"https://api.minimax.io/anthropic/v1/messages",
		);
	});

	test("an already-complete endpoint is not appended twice", () => {
		expect(endpointFor("anthropic", "https://x/anthropic/v1/messages")).toBe("https://x/anthropic/v1/messages");
		expect(endpointFor("openai", "https://x/v1/chat/completions")).toBe("https://x/v1/chat/completions");
	});

	test("openai appends /chat/completions to a /v1 base, and v1 to a bare host", () => {
		expect(endpointFor("openai", "https://api.minimax.io/v1")).toBe("https://api.minimax.io/v1/chat/completions");
		expect(endpointFor("openai", "http://host:1234")).toBe("http://host:1234/v1/chat/completions");
	});

	// An /anthropic base must never receive an OpenAI path - that is the 404 this fixes.
	test("THE 404: an /anthropic base never gets /chat/completions appended", () => {
		const url = endpointFor("anthropic", "https://api.minimax.io/anthropic/v1");
		expect(url).not.toContain("chat/completions");
		expect(url.endsWith("/messages")).toBe(true);
	});

	test("ollama uses its own path and drops a /v1 suffix", () => {
		expect(endpointFor("ollama", "http://localhost:11434/v1")).toBe("http://localhost:11434/api/chat");
		expect(endpointFor("ollama", "http://localhost:11434")).toBe("http://localhost:11434/api/chat");
	});

	test("a mismatched pairing produces a URL for the shape asked, not a silent guess at the host", () => {
		// Asking for anthropic at an OpenAI base gives .../messages, which 404s with the REAL url in
		// the error - better than fabricating /anthropic into someone's endpoint.
		expect(endpointFor("anthropic", "https://api.example.com/v1")).toBe("https://api.example.com/v1/messages");
	});
});

describe("naming a mismatch before a request is made", () => {
	test("an /anthropic URL with the openai shape is a mismatch, and the message names both", () => {
		const input = { name: "mm", baseUrl: "https://api.minimax.io/anthropic/v1" };
		const msg = mismatchMessage(input, "openai");
		expect(msg).toContain("https://api.minimax.io/anthropic/v1");
		expect(msg).toContain('"openai"');
		expect(msg).toContain("404");
	});

	test("agreeing pairs produce no message", () => {
		expect(mismatchMessage({ name: "a", baseUrl: "https://x/anthropic/v1" }, "anthropic")).toBeNull();
		expect(mismatchMessage({ name: "b", baseUrl: "https://x/v1" }, "openai")).toBeNull();
	});

	test("no base URL at all cannot mismatch", () => {
		expect(shapeMatchesUrl("openai", "")).toBe(true);
		expect(mismatchMessage({ name: "x" }, "anthropic")).toBeNull();
	});
});
