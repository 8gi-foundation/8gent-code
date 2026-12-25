/**
 * The one list of providers whose inference runs ON-BOX. packages/eight
 * (registry.ts LOCAL_PROVIDERS) and packages/providers (model-reroute.ts)
 * both read it, so "local" cannot mean two things. Its only import is
 * core/ollama-cloud.ts, which imports nothing, so neither side can form a
 * cycle through it.
 *
 * packages/permissions/command-policy.ts uses modelOnDevice directly.
 */
import { isOllamaCloudModel, ollamaCloudAllowed } from "../core/ollama-cloud";
import { resolveOllamaBaseUrl } from "../local-model-server/ollama-host";
import { isLoopbackUrl, resolveLlamaServerUrl } from "../local-model-server/select";

const trimmed = (v: string | undefined): string | undefined => v?.trim() || undefined;

export const LOCAL_PROVIDERS: ReadonlySet<string> = new Set([
	"8gent",
	"ollama",
	"lmstudio",
	"llama-server",
	"apfel",
	"apple-foundation",
]);

/** True when `name` is an on-box provider/runtime. */
export function isLocalProvider(name: string): boolean {
	return LOCAL_PROVIDERS.has(name);
}

/**
 * Is the model on this machine? The one answer every privacy check uses
 * (8gent-code#131). A process on this machine is not enough: the model has to
 * run here too. So these are never on the device:
 *   - host-cli-primary and host-cli-secondary, and any provider not in
 *     LOCAL_PROVIDERS: the binary or client is here, the model is the vendor's;
 *   - an Ollama or 8gent model whose tag ends `-cloud` or is `:cloud`: the
 *     local daemon forwards it to ollama.com (isOllamaCloudModel; Ollama's own
 *     rule is parseSourceSuffix in its internal/modelref/modelref.go);
 *   - the 8gent provider while its cloud opt-in is on (ollamaCloudAllowed,
 *     core/ollama-cloud.ts): 8gent runs on the local Ollama, and with the
 *     opt-in its model can be a cloud one.
 *   - a local provider whose resolved endpoint is not loopback: TRAINING_PROXY_URL /
 *     OLLAMA_BASE_URL / OLLAMA_HOST, LM_STUDIO_HOST / LMSTUDIO_BASE_URL,
 *     APFEL_BASE_URL, or LLAMA_SERVER_URL (when remote llama-server is allowed)
 *     can put inference on another host
 *     even with a plain local model tag; a resolved `endpoint` (config.baseUrl)
 *     wins over the environment.
 * Every other LOCAL_PROVIDERS entry answers true while its endpoint is loopback.
 */
export function modelOnDevice(
	provider: string,
	model?: string | null,
	env: Record<string, string | undefined> = process.env,
	endpoint?: string,
): boolean {
	if (!LOCAL_PROVIDERS.has(provider)) return false;
	if (provider === "ollama" || provider === "8gent") {
		if (isOllamaCloudModel(model)) return false;
		if (provider === "8gent" && ollamaCloudAllowed(env)) return false;
	}
	const resolved = endpoint?.trim() || localProviderEndpoint(provider, env);
	if (!resolved) return provider === "apple-foundation";
	return isLoopbackUrl(resolved);
}

/**
 * The endpoint a local provider actually calls for this environment: the same
 * resolvers the HTTP clients and provider registry use. Undefined for
 * apple-foundation (an on-device IPC bridge, not a URL).
 */
export function localProviderEndpoint(
	provider: string,
	env: Record<string, string | undefined> = process.env,
): string | undefined {
	switch (provider) {
		case "ollama":
		case "8gent":
			// The ollama client prefers TRAINING_PROXY_URL over OLLAMA_* (clients/ollama.ts).
			return trimmed(env.TRAINING_PROXY_URL) ?? resolveOllamaBaseUrl(env);
		case "llama-server":
			return resolveLlamaServerUrl(env, () => {});
		case "lmstudio": {
			// The client reads LM_STUDIO_HOST (clients/lmstudio.ts), the registry
			// LMSTUDIO_BASE_URL (providers/index.ts). Either one set off-box means
			// off-device, so the first non-loopback of the two wins.
			const named = [trimmed(env.LM_STUDIO_HOST), trimmed(env.LMSTUDIO_BASE_URL)].filter(
				(v): v is string => !!v,
			);
			return named.find((v) => !isLoopbackUrl(v)) ?? named[0] ?? "http://localhost:1234/v1";
		}
		case "apfel":
			return env.APFEL_BASE_URL?.trim() || "http://127.0.0.1:11435/v1";
		case "apple-foundation":
			return undefined;
		default:
			return undefined;
	}
}
