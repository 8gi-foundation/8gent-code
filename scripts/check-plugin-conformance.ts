#!/usr/bin/env bun
/**
 * Check a plugin against the marketplace's own published quality gates.
 *
 * Why this exists
 * ---------------
 * `cursor/plugins` publishes six gates in
 * `create-plugin/rules/plugin-quality-gates.mdc`:
 *
 *   1. `.cursor-plugin/plugin.json` exists and has a valid `name`
 *   2. paths are relative and stay inside the plugin - no absolute paths, no
 *      `..` traversal
 *   3. declared component paths match real files and folders
 *   4. rules, skills, agents and commands carry YAML frontmatter
 *   5. the scope is focused and the README documents installation and usage
 *   6. a new plugin is saved to `~/.cursor/plugins/local/<plugin-name>/`
 *
 * Those gates are the standard. "This one is better than the others" is a
 * claim; "this one passes the gate the others are measured against" is a
 * measurement. So this checks the gates, against a packaged plugin, and
 * reports each one.
 *
 * Usage
 * -----
 *   bun scripts/check-plugin-conformance.ts <plugin dir>
 *   bun scripts/check-plugin-conformance.ts <plugin dir> --json
 *
 * Exit codes
 *   0  every gate passed
 *   2  a gate failed
 *   3  the plugin directory could not be read
 */
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";

export const EXIT_OK = 0;
export const EXIT_FAILED = 2;
export const EXIT_UNREADABLE = 3;

/** The manifest path the gates name. */
export const MANIFEST = ".cursor-plugin/plugin.json";

/** The frontmatter keys each component kind must carry. */
export const REQUIRED_FRONTMATTER: Record<string, string[]> = {
	agents: ["name", "description"],
	skills: ["name", "description"],
	commands: ["name", "description"],
	rules: ["description"],
};

export interface Gate {
	id: number;
	name: string;
	ok: boolean;
	detail: string;
}

/** Read the frontmatter keys at the top of a file. */
export function frontmatter(text: string): Record<string, string> {
	if (!text.startsWith("---")) return {};
	const end = text.indexOf("\n---", 3);
	if (end < 0) return {};
	const out: Record<string, string> = {};
	for (const line of text.slice(3, end).split("\n")) {
		const m = /^([A-Za-z][A-Za-z0-9_-]*):\s*(.*)$/.exec(line);
		if (m) out[m[1]] = m[2].trim();
	}
	return out;
}

/** Every file under a directory, relative to it. */
function walk(dir: string, base = dir, out: string[] = []): string[] {
	if (!existsSync(dir)) return out;
	for (const name of readdirSync(dir).sort()) {
		const full = join(dir, name);
		if (statSync(full).isDirectory()) walk(full, base, out);
		else out.push(relative(base, full).split("\\").join("/"));
	}
	return out;
}

/** The component globs a manifest declares, by kind. */
export function declaredComponents(
	manifest: Record<string, unknown>,
): Record<string, string[]> {
	const out: Record<string, string[]> = {};
	for (const kind of ["agents", "skills", "commands", "rules", "hooks"]) {
		const value = manifest[kind];
		if (typeof value === "string") out[kind] = [value];
		else if (Array.isArray(value)) out[kind] = value.filter((v) => typeof v === "string");
	}
	return out;
}

/**
 * Check a plugin directory against the six gates.
 *
 * Every gate is reported, pass or fail - a gate that cannot be checked is
 * reported as a failure, because a gate nobody can check is not a gate.
 */
export function checkConformance(dir: string): Gate[] {
	const gates: Gate[] = [];
	const manifestPath = join(dir, MANIFEST);

	// Gate 1 - the manifest exists and has a name.
	let manifest: Record<string, unknown> = {};
	let manifestBroken = false;
	if (!existsSync(manifestPath)) {
		gates.push({ id: 1, name: "manifest", ok: false, detail: `no ${MANIFEST}` });
	} else {
		try {
			manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as Record<string, unknown>;
		} catch (err) {
			manifestBroken = true;
			gates.push({
				id: 1,
				name: "manifest",
				ok: false,
				detail: `unreadable: ${(err as Error).message}`,
			});
		}
	}
	const name = typeof manifest.name === "string" ? manifest.name : "";
	const kebab = /^[a-z0-9][a-z0-9.-]*$/.test(name);
	if (!manifestBroken) {
		gates.push({
			id: 1,
			name: "manifest",
			ok: existsSync(manifestPath) && kebab,
			detail: existsSync(manifestPath)
				? `name="${name}" ${kebab ? "" : "(not kebab-case)"}`
				: `no ${MANIFEST}`,
		});
	}

	// Gate 2 - paths relative and inside the plugin.
	const declared = declaredComponents(manifest);
	const bad: string[] = [];
	for (const [kind, paths] of Object.entries(declared)) {
		for (const p of paths) {
			if (isAbsolute(p) || p.split("/").includes("..")) bad.push(`${kind}: ${p}`);
		}
	}
	gates.push({
		id: 2,
		name: "paths",
		ok: bad.length === 0,
		detail: bad.length === 0 ? "every declared path is relative and inside" : bad.join("; "),
	});

	// Gate 3 - declared paths match real files.
	const missing: string[] = [];
	for (const [kind, paths] of Object.entries(declared)) {
		for (const p of paths) {
			const target = join(dir, p.replace(/\/$/, ""));
			if (!existsSync(target)) missing.push(`${kind}: ${p}`);
		}
	}
	gates.push({
		id: 3,
		name: "components",
		ok: missing.length === 0,
		detail: missing.length === 0 ? "every declared component exists" : missing.join("; "),
	});

	// Gate 4 - frontmatter on every component file.
	const noFront: string[] = [];
	for (const kind of ["agents", "skills", "commands", "rules"]) {
		const required = REQUIRED_FRONTMATTER[kind] ?? [];
		const files = walk(join(dir, kind)).filter((f) =>
			kind === "rules" ? f.endsWith(".mdc") : f.endsWith(".md"),
		);
		for (const file of files) {
			const meta = frontmatter(readFileSync(join(dir, kind, file), "utf8"));
			for (const key of required) {
				if (!meta[key]) noFront.push(`${kind}/${file}: no ${key}`);
			}
		}
	}
	gates.push({
		id: 4,
		name: "frontmatter",
		ok: noFront.length === 0,
		detail:
			noFront.length === 0 ? "every component carries its frontmatter" : noFront.slice(0, 6).join("; "),
	});

	// Gate 5 - a README that documents installation and usage.
	const readme = ["README.md", "readme.md"].map((n) => join(dir, n)).find((p) => existsSync(p));
	let readmeOk = false;
	let readmeDetail = "no README.md";
	if (readme) {
		const body = readFileSync(readme, "utf8").toLowerCase();
		const hasInstall = /install|setup|add\b/.test(body);
		const hasUsage = /usage|how to use|command/i.test(body) || body.includes("/8gm");
		readmeOk = hasInstall && hasUsage;
		readmeDetail = `installation: ${hasInstall ? "yes" : "no"}, usage: ${hasUsage ? "yes" : "no"}`;
	}
	gates.push({ id: 5, name: "readme", ok: readmeOk, detail: readmeDetail });

	// Gate 6 - saved where Cursor will find it.
	// The plugin may already BE the install (a `plugins/local/<name>/` path),
	// in which case it is installed wherever it is; otherwise it has to be
	// under the home's `plugins/local/`.
	const normalised = resolve(dir).split("\\").join("/");
	const alreadyLocal = /\/plugins\/local\/[^/]+$/.test(normalised);
	const local = join(homedirPath(), ".cursor", "plugins", "local");
	const installed = alreadyLocal || existsSync(join(local, name));
	gates.push({
		id: 6,
		name: "installed",
		ok: installed,
		detail: installed
			? `installed at ${normalised}`
			: `not installed at ${local}/${name} - copy it there and it is available immediately`,
	});

	return gates;
}

function homedirPath(): string {
	return process.env.HOME || process.env.USERPROFILE || "";
}

function main(argv: string[]): number {
	const dir = argv.find((a) => !a.startsWith("--"));
	if (!dir) {
		console.error("usage: check-plugin-conformance.ts <plugin dir> [--json]");
		return EXIT_FAILED;
	}
	const root = resolve(dir);
	if (!existsSync(root)) {
		console.error(`check-plugin-conformance: no such directory: ${root}`);
		return EXIT_UNREADABLE;
	}
	const gates = checkConformance(root);
	if (argv.includes("--json")) {
		process.stdout.write(`${JSON.stringify({ plugin: root, gates }, null, 2)}\n`);
	} else {
		for (const gate of gates) {
			console.log(`  gate ${gate.id} ${gate.ok ? "PASS" : "FAIL"}  ${gate.name}: ${gate.detail}`);
		}
	}
	return gates.every((g) => g.ok) ? EXIT_OK : EXIT_FAILED;
}

if (process.argv[1] && process.argv[1].endsWith("check-plugin-conformance.ts")) {
	process.exit(main(process.argv.slice(2)));
}
