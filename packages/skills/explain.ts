/**
 * Skill introspection (copied from prime-agent): every skill as active, or
 * skipped with its reason, from the data the manager already holds -
 * getUnavailable(), loadErrors() and the loaded set itself.
 *
 * The value is DX: a person whose skill did not load gets the reason, the way
 * `prime-agent skills` gives it, instead of a silent skip.
 */
import { getSkillManager } from "./index";

export async function explainSkills(): Promise<string> {
	const manager = getSkillManager();
	const lines: string[] = [];

	try {
		await manager.loadSkills();
	} catch {
		// the manager records its own load errors; explain them below
	}

	const loaded = manager.getAllSkills();
	for (const skill of loaded) {
		lines.push(`active: ${skill.name} (${skill.filePath ?? "built-in"})`);
	}

	for (const u of manager.getUnavailable()) {
		lines.push(`skipped: ${u.name} - ${u.reason}`);
	}

	for (const e of manager.getLoadErrors()) {
		lines.push(`skipped: (unparsed) ${e.filePath} - ${e.error}`);
	}

	if (loaded.length === 0 && manager.getUnavailable().length === 0 && manager.getLoadErrors().length === 0)
		lines.push("no skills found");

	return lines.join("\n") + "\n";
}
