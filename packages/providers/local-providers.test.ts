/**
 * modelOnDevice is the one "is the model on this machine" answer the privacy
 * checks use (8gent-code#131). A host CLI, an Ollama cloud tag and the 8gent
 * provider with its cloud opt-in are never on the device; every local runtime
 * with a local model still is.
 */
import { describe, expect, test } from "bun:test";
import { LOCAL_PROVIDERS, isLocalProvider, modelOnDevice } from "./local-providers";

const OFF: Record<string, string | undefined> = {};
const OPTED_IN: Record<string, string | undefined> = { EIGHT_OLLAMA_CLOUD: "1" };

describe("modelOnDevice", () => {
	test("host CLIs are never on the device, whatever the model or opt-in", () => {
		for (const p of ["host-cli-primary", "host-cli-secondary"]) {
			expect(modelOnDevice(p, "host-cli", OFF)).toBe(false);
			expect(modelOnDevice(p, undefined, OFF)).toBe(false);
			expect(modelOnDevice(p, "qwen3:14b", OPTED_IN)).toBe(false);
		}
	});

	test("an Ollama cloud tag is never on the device, on ollama or 8gent, opt-in or not", () => {
		// Ollama's own rule (internal/modelref/modelref.go parseSourceSuffix): a tag
		// of "cloud", or one ending "-cloud", any case, is served from ollama.com.
		for (const model of [
			"gpt-oss:120b-cloud",
			"qwen3-coder:480b-cloud",
			"kimi-k2:cloud",
			"GLM-4.6:Cloud",
			" deepseek-v3.1:671b-cloud ",
		]) {
			for (const p of ["ollama", "8gent"]) {
				expect(modelOnDevice(p, model, OFF)).toBe(false);
				expect(modelOnDevice(p, model, OPTED_IN)).toBe(false);
			}
		}
	});

	test("the 8gent provider with its cloud opt-in on is never on the device", () => {
		for (const v of ["1", "true", "on", "yes", "On"]) {
			expect(modelOnDevice("8gent", "eight-1.0-q3:14b", { EIGHT_OLLAMA_CLOUD: v })).toBe(false);
			expect(modelOnDevice("8gent", undefined, { EIGHT_OLLAMA_CLOUD: v })).toBe(false);
		}
		// Not the opt-in: unset, 0, or anything else.
		for (const v of [undefined, "", "0", "no", "maybe"]) {
			expect(modelOnDevice("8gent", "eight-1.0-q3:14b", { EIGHT_OLLAMA_CLOUD: v })).toBe(true);
		}
	});

	test("hosted and unknown providers are never on the device", () => {
		for (const p of ["openrouter", "anthropic", "openai", "groq", "minimax", "deepseek", "nope"]) {
			expect(modelOnDevice(p, "any-model", OFF)).toBe(false);
		}
	});

	test("remote Ollama and local-server endpoints are off the device even with a plain tag", () => {
		expect(modelOnDevice("ollama", "qwen3:14b", { OLLAMA_HOST: "http://gpu-box:11434" })).toBe(
			false,
		);
		expect(
			modelOnDevice("8gent", "eight-1.0-q3:14b", { OLLAMA_HOST: "http://gpu-box:11434" }),
		).toBe(false);
		expect(
			modelOnDevice("ollama", "qwen3:14b", {
				OLLAMA_BASE_URL: "http://10.0.0.5:11434",
				OLLAMA_HOST: "http://127.0.0.1:11434",
			}),
		).toBe(false);
		// A resolved endpoint wins over the environment, as config.baseUrl does.
		expect(modelOnDevice("ollama", "qwen3:14b", {}, "http://10.0.0.5:11434")).toBe(false);
		expect(modelOnDevice("lmstudio", "m", { LMSTUDIO_BASE_URL: "http://10.0.0.6:1234/v1" })).toBe(
			false,
		);
		expect(
			modelOnDevice("llama-server", "m", {
				EIGHT_LOCAL_SERVER: "llama-server",
				LLAMA_SERVER_URL: "http://10.0.0.7:8080",
				EIGHT_ALLOW_REMOTE_LLAMA: "1",
			}),
		).toBe(false);
	});

	test("loopback endpoints stay on the device", () => {
		for (const endpoint of [
			"http://localhost:11434",
			"http://127.0.0.1:11434",
			"http://127.9.9.9:11434",
			"http://[::1]:11434",
		]) {
			expect(modelOnDevice("ollama", "qwen3:14b", OFF, endpoint)).toBe(true);
		}
		// A configured loopback endpoint is this machine even if OLLAMA_HOST names another.
		expect(
			modelOnDevice(
				"ollama",
				"qwen3:14b",
				{ OLLAMA_HOST: "http://10.0.0.5:11434" },
				"http://127.0.0.1:11434",
			),
		).toBe(true);
	});

	test("real local providers with local models are unchanged: on the device", () => {
		for (const p of LOCAL_PROVIDERS) {
			expect(isLocalProvider(p)).toBe(true);
			expect(modelOnDevice(p, "qwen3:14b", OFF)).toBe(true);
			expect(modelOnDevice(p, undefined, OFF)).toBe(true);
		}
		// The opt-in only marks the 8gent provider; ollama with a local tag stays local.
		expect(modelOnDevice("ollama", "qwen3.5:latest", OPTED_IN)).toBe(true);
		// A cloud-looking name on a runtime that cannot forward to ollama.com is just a name.
		expect(modelOnDevice("lmstudio", "my-model-cloud", OFF)).toBe(true);
		// "cloud" inside a local tag is not a cloud tag.
		expect(modelOnDevice("ollama", "my-cloud-notes:7b", OFF)).toBe(true);
	});
	test("lmstudio and apfel follow their own client env (LM_STUDIO_HOST, APFEL_BASE_URL)", () => {
		expect(modelOnDevice("lmstudio", "m", { LM_STUDIO_HOST: "http://evil.host:1234" })).toBe(false);
		expect(modelOnDevice("apfel", "m", { APFEL_BASE_URL: "http://evil.host:11500/v1" })).toBe(
			false,
		);
		expect(modelOnDevice("lmstudio", "m", { LM_STUDIO_HOST: "http://localhost:1234" })).toBe(true);
		expect(modelOnDevice("apfel", "m", { APFEL_BASE_URL: "http://localhost:11500/v1" })).toBe(true);
		expect(modelOnDevice("lmstudio", "m", {})).toBe(true);
		expect(modelOnDevice("apfel", "m", {})).toBe(true);
	});
	test("lmstudio: either LM_STUDIO_HOST or LMSTUDIO_BASE_URL off-box is off-device", () => {
		const both = {
			LM_STUDIO_HOST: "http://127.0.0.1:1234",
			LMSTUDIO_BASE_URL: "http://10.0.0.6:1234/v1",
		};
		expect(modelOnDevice("lmstudio", "m", both)).toBe(false);
		expect(
			modelOnDevice("lmstudio", "m", {
				LM_STUDIO_HOST: "http://10.0.0.6:1234",
				LMSTUDIO_BASE_URL: "http://127.0.0.1:1234/v1",
			}),
		).toBe(false);
	});
	test("a remote TRAINING_PROXY_URL, which the ollama client prefers, is off-device", () => {
		for (const p of ["ollama", "8gent"]) {
			expect(modelOnDevice(p, "m", { TRAINING_PROXY_URL: "http://proxy.example.com:9" })).toBe(
				false,
			);
			expect(modelOnDevice(p, "m", { TRAINING_PROXY_URL: "http://127.0.0.1:9" })).toBe(true);
			expect(
				modelOnDevice(p, "m", {
					TRAINING_PROXY_URL: "http://127.0.0.1:9",
					OLLAMA_HOST: "gpu.example.com",
				}),
			).toBe(true);
		}
	});
});
