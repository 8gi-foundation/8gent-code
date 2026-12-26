/**
 * #3214: no workflow expands a value that someone outside can write (a title, a body, a branch name,
 * an input) with `${{ }}` inside a `run:` script. The runner puts the value into the
 * script TEXT before bash parses it, so a crafted title or input would run as shell. Values reach a
 * script through `env:` and are read as quoted shell variables.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { parse } from "yaml";

/** What a pull request, an issue, a commit or a hand start can fill with any text. */
const CRAFTED =
	/\$\{\{[^}]*\b(github\.head_ref|inputs\.|github\.event\.(inputs|issue|comment|review|head_commit|commits)\b|github\.event\.pull_request\.(title|body|user|labels|head\.(ref|label)))/;
const WORKFLOWS = join(import.meta.dir, "..", "..", ".github", "workflows");

describe("#3214: no crafted text is expanded inside a run: script", () => {
	for (const file of readdirSync(WORKFLOWS).filter((f) => /\.ya?ml$/.test(f))) {
		test(`${file} expands no crafted text in a run: block`, () => {
			const wf = parse(readFileSync(join(WORKFLOWS, file), "utf-8")) as {
				jobs: Record<string, { steps?: { name?: string; run?: string }[] }>;
			};
			const offenders = Object.values(wf.jobs)
				.flatMap((j) => j.steps ?? [])
				.filter((s) => CRAFTED.test(s.run ?? ""))
				.map((s) => s.name);
			expect(offenders).toEqual([]);
		});
	}
});
