/**
 * 8gent Code - NemoClaw Privacy-Aware Model Router
 *
 * Detects when the agent touches sensitive files (secrets, keys, credentials)
 * and forces routing to a local model to prevent data leakage to cloud APIs.
 *
 * Part of the NemoClaw permission system - privacy is a first-class constraint.
 * "Local" means the model runs on this machine: modelOnDevice (#131).
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { resolveHome } from "../core/home";
import { redactUrl } from "../local-model-server/select";
import { modelOnDevice } from "../providers/local-providers";

// ============================================
// Sensitive file patterns
// ============================================

const SENSITIVE_PATTERNS: RegExp[] = [
	/\.env($|\.)/i, // .env, .env.local, .env.production
	/\.pem$/i, // TLS/SSH certificates
	/id_rsa/i, // SSH private keys
	/id_ed25519/i, // SSH ed25519 keys
	/id_ecdsa/i, // SSH ecdsa keys
	/credentials/i, // credentials.json, .credentials
	/\.secret/i, // .secret, secrets.yaml
	/secrets?\.(json|ya?ml|toml)/i, // secrets.json, secret.yaml
	/tokens?\.(json|ya?ml|txt)/i, // token.json, tokens.yaml
	/\.key$/i, // private.key, server.key
	/keyfile/i, // keyfile.json
	/service[_-]?account/i, // service_account.json (GCP)
	/\.pfx$/i, // PKCS#12 certificates
	/\.p12$/i, // PKCS#12 certificates
	/kubeconfig/i, // Kubernetes config with cluster creds
	/\.npmrc$/i, // npm auth tokens
	/\.pypirc$/i, // PyPI auth tokens
];

const DEFAULT_LOCAL_MODEL = "qwen3.5:latest";

// ============================================
// Public API
// ============================================

/**
 * Check if any file path in the set matches a sensitive pattern.
 * Used to detect when the agent is operating on secrets/keys/credentials.
 */
export function isSensitiveContext(filePaths: string[]): boolean {
	return filePaths.some((fp) => SENSITIVE_PATTERNS.some((pattern) => pattern.test(fp)));
}

/**
 * If the current model runs off this machine, return a local Ollama fallback.
 * Returns null when the model is already on this machine (modelOnDevice).
 */
export function forceLocalModel(
	currentProvider: string,
	currentModel?: string | null,
	endpoint?: string,
	env: Record<string, string | undefined> = process.env,
): { model: string; provider: string } | null {
	if (modelOnDevice(currentProvider, currentModel, env, endpoint)) return null;
	return { model: DEFAULT_LOCAL_MODEL, provider: "ollama" };
}

/** Record one secrets-gate refusal in the append-only audit log (no file contents). */
export function auditPrivacyRefusal(
	entry: { filePath: string; provider: string; model?: string | null; endpoint?: string },
	env: Record<string, string | undefined> = process.env,
): string | null {
	try {
		const base =
			env.EIGHT_DATA_DIR && path.isAbsolute(env.EIGHT_DATA_DIR)
				? env.EIGHT_DATA_DIR
				: path.join(resolveHome(env), ".8gent");
		const file = path.join(base, "audit.jsonl");
		fs.mkdirSync(base, { recursive: true });
		fs.appendFileSync(
			file,
			`${JSON.stringify({
				ts: new Date().toISOString(),
				op: "privacy_refusal",
				tool: "read_file",
				path: entry.filePath,
				provider: entry.provider,
				model: entry.model ?? null,
				endpoint: entry.endpoint ? redactUrl(entry.endpoint) : undefined,
			})}\n`,
			{ mode: 0o600 },
		);
		return file;
	} catch {
		return null;
	}
}

/**
 * Privacy gate - the single entry point for the agent loop.
 *
 * Given the file paths touched in recent tool calls and the current provider
 * and model, decides whether to force a local model switch to protect
 * sensitive data. A host CLI, an Ollama cloud tag and the 8gent provider with
 * its cloud opt-in on are not local (#131).
 */
export function privacyGate(
	filePaths: string[],
	currentProvider: string,
	currentModel?: string | null,
	endpoint?: string,
	env: Record<string, string | undefined> = process.env,
): { shouldForceLocal: boolean; reason?: string } {
	if (!isSensitiveContext(filePaths)) {
		return { shouldForceLocal: false };
	}

	if (modelOnDevice(currentProvider, currentModel, env, endpoint)) {
		return { shouldForceLocal: false };
	}

	const matched = filePaths.filter((fp) => SENSITIVE_PATTERNS.some((p) => p.test(fp)));

	return {
		shouldForceLocal: true,
		reason: `Sensitive files detected: ${matched.join(", ")} - forcing local model to prevent data leakage`,
	};
}
