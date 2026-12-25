#!/usr/bin/env bun
/**
 * Package 8GM as a meta-harness: one bundle that installs into any harness.
 *
 * Why a packager
 * --------------
 * The skills are the procedures and they are canonical - they live once, under
 * `packages/skills/<name>/SKILL.md`, and `render-commands.ts` writes them into
 * a harness's command form. But a harness is more than commands. A harness
 * that can spawn a sub-agent also needs the *agents*: the elephant and the
 * goldfish, each carrying the mandates that make it a goldfish. Written as
 * prose inside a command, those mandates are advice to the agent reading the
 * command. Written as an agent definition, they are the agent's constitution -
 * and they survive into every harness that can spawn one.
 *
 * So the bundle is three things:
 *
 *   plugin.json   the portable manifest (the agent-plugins.org schema)
 *   agents/       the roles: the elephant, and the goldfish
 *   skills/       the procedures, rendered into the harness's own form
 *
 * and the harness-specific distribution is the same three things in that
 * harness's layout.
 *
 * Usage
 * -----
 *   bun scripts/package-8gm.ts --out ~/.8gm                        portable bundle
 *   bun scripts/package-8gm.ts --out ~/.claude --harness claude   claude layout
 *   bun scripts/package-8gm.ts --out ~/.codex --harness prompt     plain prompts
 *   bun scripts/package-8gm.ts --out ~/.cursor/plugins/local/8gm --harness cursor
 *   bun scripts/package-8gm.ts --out ~/.8gm --check                compare, write nothing
 *
 * Exit codes
 *   0  packaged
 *   2  usage error
 *   3  a source file is missing or unreadable
 *   4  --check found a copy that does not match the source
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { parseSkill, renderClaudeCommand, renderPlainPrompt } from "../packages/skills/commands/render.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const BUNDLE = join(ROOT, "packages", "8gm");
const SKILLS_DIR = join(ROOT, "packages", "skills");

/** The harness forms this packager can write. */
export const HARNESSES = ["portable", "claude", "cursor", "prompt", "agents"] as const;
export type Harness = (typeof HARNESSES)[number];

export interface PackageResult {
	/** Files written, relative to the output directory. */
	written: string[];
	/** Files that do not match the source, in --check mode. */
	stale: string[];
}

/** The skills that belong to the family: the family itself, and its steps. */
export function familySkills(dir = SKILLS_DIR, family = "8gm"): string[] {
	if (!existsSync(dir)) return [];
	return readdirSync(dir)
		.filter((name) => name === family || name.startsWith(`${family}-`))
		.filter((name) => existsSync(join(dir, name, "SKILL.md")))
		.sort();
}

/**
 * Write a file, or in --check mode compare it with what is already there.
 *
 * Line endings are not content: a Windows checkout has CRLF and the packager
 * writes LF, so the comparison ignores them. The renderer's own check does the
 * same thing, and a drift check that cries wolf on line endings is a drift
 * check nobody runs.
 */
function emit(
	result: PackageResult,
	out: string,
	rel: string,
	content: string,
	check: boolean,
): void {
	const dest = join(out, rel);
	if (check) {
		if (!existsSync(dest)) {
			result.stale.push(`${rel} (missing)`);
			return;
		}
		const onDisk = readFileSync(dest, "utf8").replace(/\r\n/g, "\n");
		if (onDisk !== content.replace(/\r\n/g, "\n")) result.stale.push(rel);
		return;
	}
	mkdirSync(dirname(dest), { recursive: true });
	writeFileSync(dest, content);
	result.written.push(rel);
}

/**
 * Package the bundle.
 *
 * `harness` decides the layout:
 *   - `portable`: plugin.json, agents/, skills/ - the manifest at the root
 *   - `claude`:   .claude-plugin/plugin.json, .claude-plugin/agents/, commands/
 *   - `prompt`:   plugin.json, agents/, prompts/ - plain prompts for harnesses
 *                 that take a prompt rather than a command
 */
export function package8gm(opts: {
	out: string;
	harness?: Harness;
	check?: boolean;
}): PackageResult {
	const harness = opts.harness ?? "portable";
	const result: PackageResult = { written: [], stale: [] };

	const manifestPath = join(BUNDLE, "plugin.json");
	if (!existsSync(manifestPath)) throw new Error(`no manifest at ${manifestPath}`);
	const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as Record<string, unknown>;

	const agentsDir = join(BUNDLE, "agents");
	if (!existsSync(agentsDir)) throw new Error(`no agents at ${agentsDir}`);
	const agents = readdirSync(agentsDir)
		.filter((name) => name.endsWith(".md"))
		.sort();

	const skills = familySkills();
	if (skills.length === 0) throw new Error(`no 8gm skills under ${SKILLS_DIR}`);

	if (harness === "claude") {
		// Claude's layout: the manifest names its agents, and the skills are
		// commands. The agents are the point - they carry the mandates.
		emit(
			result,
			opts.out,
			".claude-plugin/plugin.json",
			`${JSON.stringify(
				{
					...manifest,
					displayName: "8GM Infinity Goldfish Model",
					keywords: manifest.keywords ?? [],
					agents: agents.map((name) => `./.claude-plugin/agents/${name}`),
				},
				null,
				2,
			)}\n`,
			opts.check ?? false,
		);
		for (const name of agents) {
			emit(
				result,
				opts.out,
				`./.claude-plugin/agents/${name}`,
				readFileSync(join(agentsDir, name), "utf8"),
				opts.check ?? false,
			);
		}
		for (const name of skills) {
			const skill = parseSkill(readFileSync(join(SKILLS_DIR, name, "SKILL.md"), "utf8"));
			emit(result, opts.out, `commands/${name}.md`, renderClaudeCommand(skill), opts.check ?? false);
		}
		return result;
	}

	if (harness === "cursor") {
		// The marketplace's own shape: a manifest that names its components
		// with globs, the agents, the skills as directories, the rendered
		// commands, and the rules. The manifest's paths are relative and stay
		// inside the plugin - the marketplace's own quality gate says so, and
		// an absolute path here would be a path that names nothing on the
		// machine that installs it.
		emit(
			result,
			opts.out,
			".cursor-plugin/plugin.json",
			`${JSON.stringify(
				{
					...manifest,
					agents: "./agents/",
					skills: "./skills/",
					commands: "./commands/",
					rules: "./rules/",
				},
				null,
				2,
			)}\n`,
			opts.check ?? false,
		);
		for (const name of agents) {
			emit(
				result,
				opts.out,
				`agents/${name}`,
				readFileSync(join(agentsDir, name), "utf8"),
				opts.check ?? false,
			);
		}
		for (const name of skills) {
			const body = readFileSync(join(SKILLS_DIR, name, "SKILL.md"), "utf8");
			emit(result, opts.out, `skills/${name}/SKILL.md`, body, opts.check ?? false);
			const skill = parseSkill(body);
			// The marketplace's gate requires frontmatter with a `name` on every
			// command, and Claude's command form does not carry one - so the
			// cursor form is written here rather than reused.
			const front = [
				"---",
				`name: ${skill.name}`,
				`description: ${skill.description}`,
				...(skill.argumentHint ? [`argument-hint: ${skill.argumentHint}`] : []),
				"---",
				"",
			].join("\n");
			const rendered = renderClaudeCommand(skill);
			const bodyStart = rendered.indexOf("---", 4);
			const afterFront = bodyStart >= 0 ? rendered.slice(rendered.indexOf("\n", bodyStart) + 1) : rendered;
			emit(result, opts.out, `commands/${name}.md`, `${front}${afterFront.replace(/^\n+/, "")}`, opts.check ?? false);
		}
		const rulesDir = join(BUNDLE, "rules");
		if (existsSync(rulesDir)) {
			for (const name of readdirSync(rulesDir).filter((n) => n.endsWith(".mdc")).sort()) {
				emit(
					result,
					opts.out,
					`rules/${name}`,
					readFileSync(join(rulesDir, name), "utf8"),
					opts.check ?? false,
				);
			}
		}
		const readme = join(BUNDLE, "README.md");
		if (existsSync(readme)) {
			emit(result, opts.out, "README.md", readFileSync(readme, "utf8"), opts.check ?? false);
		}
		return result;
	}

	if (harness === "agents") {
		// A personal harness: its own agents directory, and the skills as
		// commands. No plugin manifest - the harness has no plugin concept.
		for (const name of agents) {
			emit(
				result,
				opts.out,
				`agents/${name}`,
				readFileSync(join(agentsDir, name), "utf8"),
				opts.check ?? false,
			);
		}
		for (const name of skills) {
			const skill = parseSkill(readFileSync(join(SKILLS_DIR, name, "SKILL.md"), "utf8"));
			emit(result, opts.out, `commands/${name}.md`, renderClaudeCommand(skill), opts.check ?? false);
		}
		return result;
	}

	emit(result, opts.out, "plugin.json", `${JSON.stringify(manifest, null, 2)}\n`, opts.check ?? false);
	for (const name of agents) {
		emit(
			result,
			opts.out,
			`agents/${name}`,
			readFileSync(join(agentsDir, name), "utf8"),
			opts.check ?? false,
		);
	}
	const prompt = harness === "prompt";
	for (const name of skills) {
		const skill = parseSkill(readFileSync(join(SKILLS_DIR, name, "SKILL.md"), "utf8"));
		const text = prompt ? renderPlainPrompt(skill) : readFileSync(join(SKILLS_DIR, name, "SKILL.md"), "utf8");
		emit(result, opts.out, `${prompt ? "prompts" : "skills"}/${name}.md`, text, opts.check ?? false);
	}
	return result;
}

function main(argv: string[]): number {
	const outIndex = argv.indexOf("--out");
	const harnessIndex = argv.indexOf("--harness");
	const out = outIndex >= 0 ? argv[outIndex + 1] : undefined;
	const harness = (harnessIndex >= 0 ? argv[harnessIndex + 1] : "portable") as Harness;
	const check = argv.includes("--check");
	if (!out || !HARNESSES.includes(harness)) {
		console.error("usage: package-8gm.ts --out <dir> [--harness portable|claude|cursor|prompt|agents] [--check]");
		return 2;
	}
	try {
		const result = package8gm({ out: resolve(out), harness, check });
		if (check) {
			if (result.stale.length > 0) {
				for (const stale of result.stale) console.error(`stale: ${stale}`);
				return 4;
			}
			console.log(`package-8gm: every file in ${out} matches the source`);
			return 0;
		}
		console.log(`package-8gm: ${result.written.length} written to ${out} (${harness})`);
		return 0;
	} catch (err) {
		console.error(`package-8gm: ${(err as Error).message}`);
		return 3;
	}
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
	process.exit(main(process.argv.slice(2)));
}
