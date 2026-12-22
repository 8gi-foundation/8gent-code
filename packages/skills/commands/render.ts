/**
 * Render a canonical command skill into a harness's own command form.
 *
 * The command families live once, as skills, in the shared cross-tool shape:
 * `packages/skills/<name>/SKILL.md`. That is what 8gent reads natively, and
 * what every other harness can read, because the frontmatter keys are the
 * common ones - `name`, `description`, `trigger`, `tools`.
 *
 * A harness that wants its own shape gets it from here rather than from a
 * hand-maintained copy, so the two cannot drift. Claude Code's command form is
 * the one that needs it most: it wants `allowed-tools` with its own tool names
 * and it wants `$1` / `$ARGUMENTS` substituted into the body.
 *
 * The body is harness-neutral and says `ARGUMENT 1` and `ARGUMENTS`; the
 * renderer is the only place that knows what a particular harness calls those.
 * That direction matters: a canonical file that carried `$1` would be
 * Claude-shaped, and every other harness would have to un-shape it.
 */

/** 8gent registry tool name -> the name Claude Code uses for it. */
export const CLAUDE_TOOLS: Readonly<Record<string, string>> = {
	read_file: "Read",
	write_file: "Write",
	edit_file: "Edit",
	list_files: "Glob",
	search_symbols: "Grep",
	run_command: "Bash",
	spawn_agent: "Task",
};

/** The neutral tokens the canonical body uses, and what Claude Code calls them. */
const CLAUDE_ARGUMENTS: ReadonlyArray<readonly [string, string]> = [
	["ARGUMENT 10", "$10"],
	["ARGUMENT 9", "$9"],
	["ARGUMENT 8", "$8"],
	["ARGUMENT 7", "$7"],
	["ARGUMENT 6", "$6"],
	["ARGUMENT 5", "$5"],
	["ARGUMENT 4", "$4"],
	["ARGUMENT 3", "$3"],
	["ARGUMENT 2", "$2"],
	["ARGUMENT 1", "$1"],
	["ARGUMENTS", "$ARGUMENTS"],
];

export interface CommandSkill {
	name: string;
	description: string;
	tools: string[];
	argumentHint?: string;
	body: string;
}

/** Parse a canonical skill file. Throws rather than guessing at a broken file. */
export function parseSkill(text: string): CommandSkill {
	const lines = text.split("\n");
	if (lines[0]?.trim() !== "---") throw new Error("not a skill: no frontmatter");
	const end = lines.findIndex((l, i) => i > 0 && l.trim() === "---");
	if (end < 0) throw new Error("not a skill: frontmatter never closes");
	const meta: Record<string, string> = {};
	let key: string | undefined;
	for (const line of lines.slice(1, end)) {
		const m = /^([a-z-]+):\s*(.*)$/.exec(line);
		if (m) {
			key = m[1];
			meta[key] = m[2].trim();
		} else if (key) {
			meta[key] = `${meta[key]} ${line.trim()}`;
		}
	}
	if (!meta.name) throw new Error("not a skill: no name");
	const tools = (meta.tools ?? "")
		.replace(/^\[|\]$/g, "")
		.split(",")
		.map((t) => t.trim())
		.filter(Boolean);
	return {
		name: meta.name,
		description: meta.description ?? "",
		tools,
		argumentHint: meta["argument-hint"] || undefined,
		body: lines.slice(end + 1).join("\n"),
	};
}

/** Put the harness's own argument syntax back into a neutral body. */
export function renderArguments(
	body: string,
	map: ReadonlyArray<readonly [string, string]>,
): string {
	let out = body;
	for (const [neutral, native] of map) out = out.split(neutral).join(native);
	return out;
}

/**
 * Claude Code's command form.
 *
 * The tool list goes back to Claude's names, and the body gets `$1` and
 * `$ARGUMENTS` again. A tool with no Claude equivalent is left out rather than
 * guessed at - Claude's command frontmatter only understands its own names.
 */
export function renderClaudeCommand(skill: CommandSkill): string {
	const allowed = skill.tools.map((t) => CLAUDE_TOOLS[t]).filter(Boolean);
	const fm = ["---", `description: ${skill.description}`, `allowed-tools: ${allowed.join(", ")}`];
	if (skill.argumentHint) fm.push(`argument-hint: ${skill.argumentHint}`);
	fm.push("---");
	return `${fm.join("\n")}\n${renderArguments(skill.body, CLAUDE_ARGUMENTS)}`;
}

/**
 * A plain prompt, for a harness that has no command frontmatter of its own.
 *
 * Codex-style prompts are just the instructions; the frontmatter is dropped and
 * the body keeps its neutral argument tokens, because there is nothing to
 * substitute into.
 */
export function renderPlainPrompt(skill: CommandSkill): string {
	return `# /${skill.name}\n\n${skill.body.replace(/^---[\s\S]*?---\n/, "")}`;
}
