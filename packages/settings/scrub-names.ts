/**
 * Startup scrub: a saved agent name that looks like a key is replaced with the
 * role default (the same fallback resolveRoleName uses). Says "reset" when
 * something was, so the caller shows SECRET_NAME_RESET_NOTICE once, and
 * "not-saved" when such a name is still in the file.
 * Never throws, never returns or logs the value.
 */
import { DEFAULT_SETTINGS } from "./defaults.js";
import { looksLikeSecret } from "./secret-guard.js";
import { loadGlobalSettings, saveSettings } from "./store.js";

const ROLES = ["orchestrator", "engineer", "qa"] as const;

export function scrubSecretAgentNames(): "reset" | "not-saved" | null {
	try {
		const current = loadGlobalSettings();
		const names = { ...current.agents.names };
		let hit = false;
		for (const role of ROLES) {
			if (looksLikeSecret(names[role])) {
				names[role] = DEFAULT_SETTINGS.agents.names[role];
				hit = true;
			}
		}
		if (!hit) return null;
		const saved = saveSettings({ ...current, agents: { ...current.agents, names } });
		return saved ? "reset" : "not-saved";
	} catch {
		return null;
	}
}
