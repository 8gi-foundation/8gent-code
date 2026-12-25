/**
 * The secrets rule (privacy-router) decides "local" with modelOnDevice
 * (8gent-code#131): a host CLI, an Ollama cloud tag and the 8gent provider with
 * its cloud opt-in are not local, so a secrets file in context forces a real
 * local model. Real local providers are not moved.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { modelOnDevice } from "../providers/local-providers";
import { forceLocalModel, privacyGate } from "./privacy-router";

const savedEnv: Record<string, string | undefined> = {};
for (const key of ["EIGHT_OLLAMA_CLOUD", "OLLAMA_HOST", "OLLAMA_BASE_URL", "LMSTUDIO_BASE_URL"]) {
	savedEnv[key] = process.env[key];
}
afterEach(() => {
	for (const [key, value] of Object.entries(savedEnv)) {
		if (value === undefined) Reflect.deleteProperty(process.env, key);
		else process.env[key] = value;
	}
});

const SECRETS = ["/repo/.env"];

describe("privacyGate and forceLocalModel (#131)", () => {
	const offDevice: Array<[string, string, string | undefined]> = [
		["host-cli-primary", "host-cli", undefined],
		["host-cli-secondary", "host-cli", undefined],
		["ollama", "gpt-oss:120b-cloud", "1"],
		["ollama", "kimi-k2:cloud", undefined],
		["8gent", "eight-1.0-q3:14b", "1"],
	];
	for (const [provider, model, optIn] of offDevice) {
		test(`${provider} ${model}${optIn ? " (EIGHT_OLLAMA_CLOUD=1)" : ""}: secrets force a real local model`, () => {
			if (optIn) process.env.EIGHT_OLLAMA_CLOUD = optIn;
			else Reflect.deleteProperty(process.env, "EIGHT_OLLAMA_CLOUD");
			const gate = privacyGate(SECRETS, provider, model);
			expect(gate.shouldForceLocal).toBe(true);
			expect(gate.reason).toContain(".env");
			const to = forceLocalModel(provider, model);
			expect(to).not.toBeNull();
			// The reroute target is itself on this machine, whatever the opt-in.
			expect(modelOnDevice(to?.provider ?? "", to?.model)).toBe(true);
		});
	}

	test("real local providers with local models stay put", () => {
		Reflect.deleteProperty(process.env, "EIGHT_OLLAMA_CLOUD");
		for (const [p, m] of [
			["8gent", "eight-1.0-q3:14b"],
			["ollama", "qwen3:14b"],
			["lmstudio", "google/gemma-4-26b-a4b"],
			["apfel", "apple-foundationmodel"],
			["apple-foundation", "default"],
			["llama-server", "local"],
		] as const) {
			expect(privacyGate(SECRETS, p, m).shouldForceLocal).toBe(false);
			expect(forceLocalModel(p, m)).toBeNull();
		}
	});

	test("a remote OLLAMA_HOST with a plain local tag is off the device: secrets forced", () => {
		process.env.OLLAMA_HOST = "http://gpu-box:11434";
		Reflect.deleteProperty(process.env, "EIGHT_OLLAMA_CLOUD");
		expect(privacyGate(SECRETS, "ollama", "qwen3:14b").shouldForceLocal).toBe(true);
		expect(forceLocalModel("ollama", "qwen3:14b")).toEqual({
			model: "qwen3.5:latest",
			provider: "ollama",
		});
	});

	test("a loopback OLLAMA_HOST with a plain local tag is on the device: secrets stay", () => {
		process.env.OLLAMA_HOST = "http://127.0.0.1:11434";
		Reflect.deleteProperty(process.env, "EIGHT_OLLAMA_CLOUD");
		expect(privacyGate(SECRETS, "ollama", "qwen3:14b").shouldForceLocal).toBe(false);
		expect(forceLocalModel("ollama", "qwen3:14b")).toBeNull();
	});

	test("an explicit endpoint is judged, not only the environment", () => {
		Reflect.deleteProperty(process.env, "OLLAMA_HOST");
		Reflect.deleteProperty(process.env, "EIGHT_OLLAMA_CLOUD");
		expect(
			privacyGate(SECRETS, "ollama", "qwen3:14b", "http://10.0.0.5:11434").shouldForceLocal,
		).toBe(true);
		expect(
			privacyGate(SECRETS, "ollama", "qwen3:14b", "http://127.0.0.1:11434").shouldForceLocal,
		).toBe(false);
	});

	test("no secrets in context: nothing is forced, even off the device", () => {
		expect(
			privacyGate(["/repo/src/index.ts"], "host-cli-primary", "host-cli").shouldForceLocal,
		).toBe(false);
	});

	test("hosted providers are still forced local, as before", () => {
		expect(privacyGate(SECRETS, "openrouter", "x").shouldForceLocal).toBe(true);
		expect(forceLocalModel("openrouter", "x")).toEqual({
			model: "qwen3.5:latest",
			provider: "ollama",
		});
	});
});
