/**
 * Auto Skill Creator — lets 8gent author its own SKILL.md files.
 *
 * Exposed to the agent as the `propose_skill_creation` tool. The agent has
 * "free will" to call it when it judges a recurring or reusable pattern is
 * worth capturing. Hard caps + name guards + audit log provide the safety rail.
 *
 * Skills are written to the person's own folder, `~/.8gent/skills/<name>.md`, after the person has
 * read the whole text and said yes: a later session reads it as its own instructions.
 *
 * Audit log at `~/.8gent/auto-created-skills.jsonl` — one line per creation
 * with timestamp, session id, file path, and an exact revert command.
 */

import * as fs from "node:fs";
import { homedir } from "node:os";
import * as path from "node:path";

// Hard cap so a runaway agent loop can't author 50 skills overnight.
export const MAX_AUTO_SKILLS_PER_SESSION = 3;

const BUNDLED_DIR = path.resolve(import.meta.dir, "..", "skills");
const ownDir = () => path.join(process.env.HOME || homedir(), ".8gent");

let createdThisSession = 0;

export interface SkillSpec {
	/** kebab-case skill folder name */
	name: string;
	/** one-line description used in skill index + agent recall */
	description: string;
	/** body of SKILL.md after the frontmatter (title + sections) */
	body: string;
	/** optional rationale recorded in the audit log */
	rationale?: string;
}

export interface SkillCreationResult {
	ok: boolean;
	reason: string;
	name?: string;
	path?: string;
	revert?: string;
	creationsRemaining?: number;
}

/**
 * Author a SKILL.md file. Returns ok=false with a reason if blocked.
 * The agent reads the reason to learn whether to try again with different inputs.
 */
export async function createAutoSkill(
	spec: SkillSpec,
	context: {
		sessionId: string;
		/** Shows the person the file and its whole text. The words of a no, or null for yes. */
		agree: (file: string, text: string) => Promise<string | null>;
	},
): Promise<SkillCreationResult> {
	if (createdThisSession >= MAX_AUTO_SKILLS_PER_SESSION) {
		return {
			ok: false,
			reason: `session-cap-reached (max ${MAX_AUTO_SKILLS_PER_SESSION})`,
		};
	}

	const safeName = sanitizeName(spec.name);
	if (!safeName) {
		return { ok: false, reason: "invalid-name" };
	}
	if (!spec.description || spec.description.trim().length < 10) {
		return { ok: false, reason: "description-too-short" };
	}
	if (!spec.body || spec.body.trim().length < 30) {
		return { ok: false, reason: "body-too-short" };
	}

	// sanitizeName leaves letters, digits and hyphens, so the name stays in the folder.
	const target = path.join(ownDir(), "skills", `${safeName}.md`);
	if (fs.existsSync(target) || fs.existsSync(path.join(BUNDLED_DIR, safeName))) {
		return { ok: false, reason: "name-collision" };
	}

	const frontmatter = [
		"---",
		`name: ${safeName}`,
		`description: ${escapeYamlScalar(spec.description.trim())}`,
		"source: auto-created",
		`created: ${new Date().toISOString()}`,
		"---",
		"",
	].join("\n");

	const content = `${frontmatter}${spec.body.trim()}\n`;

	const refusal = await context.agree(target, content);
	if (refusal) return { ok: false, reason: refusal };

	try {
		fs.mkdirSync(path.dirname(target), { recursive: true });
		// "wx": the file the person agreed to is a new one.
		fs.writeFileSync(target, content, { encoding: "utf-8", flag: "wx" });
	} catch (err) {
		return { ok: false, reason: `write-failed: ${(err as Error).message}` };
	}

	const revert = `rm "${target}"`;
	const logEntry = {
		timestamp: new Date().toISOString(),
		sessionId: context.sessionId,
		name: safeName,
		path: target,
		description: spec.description,
		rationale: spec.rationale ?? null,
		revert,
	};
	appendLog(logEntry);

	createdThisSession += 1;

	return {
		ok: true,
		reason: "created",
		name: safeName,
		path: logEntry.path,
		revert,
		creationsRemaining: MAX_AUTO_SKILLS_PER_SESSION - createdThisSession,
	};
}

export function getSessionCreationCount(): number {
	return createdThisSession;
}

/** Test-only: reset the in-memory session counter. */
export function _resetForTests(): void {
	createdThisSession = 0;
}

function sanitizeName(raw: string): string {
	const cleaned = (raw || "")
		.toLowerCase()
		.replace(/[^a-z0-9-]+/g, "-")
		.replace(/^-+|-+$/g, "")
		.replace(/-{2,}/g, "-")
		.slice(0, 60);
	if (cleaned.length < 3) return "";
	return cleaned;
}

function escapeYamlScalar(s: string): string {
	if (/[:\n#"']/.test(s)) {
		return JSON.stringify(s);
	}
	return s;
}

function appendLog(entry: object): void {
	try {
		fs.mkdirSync(ownDir(), { recursive: true });
		fs.appendFileSync(
			path.join(ownDir(), "auto-created-skills.jsonl"),
			`${JSON.stringify(entry)}\n`,
			"utf-8",
		);
	} catch {
		// Audit log is best-effort. Never block the creation on log failure.
	}
}
