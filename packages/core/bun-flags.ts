/**
 * Flags for every Bun process 8gent starts (#4013, 8SO).
 *
 * Bun reads $cwd/bunfig.toml (whose `preload` runs code before 8gent's own)
 * and $cwd/.env files at start. A child started in a workspace, or a daemon
 * started in $HOME, must not: a shell command could have written either file,
 * and they would run, or set EIGHT_* keys, before the security env snapshot.
 *
 *   --no-env-file           no .env autoload
 *   --config=<empty file>   no $cwd/bunfig.toml
 *   --tsconfig-override=<empty file>
 *                           no tsconfig.json or jsconfig.json from $cwd or above it: their
 *                           `paths` decide which file an import of ours loads
 *
 * The empty file is /dev/null on POSIX, and on Windows one the package ships in
 * bin/ (or a fresh temp file). Bun 1.4.2 prints one line to stderr for the third flag
 * when it ends ("Internal error: directory mismatch"); the exit code stays as it is.
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

export const SHIPPED_EMPTY_BUNFIG = "bunfig.empty.toml";
export const SHIPPED_EMPTY_TSCONFIG = "tsconfig.empty.json";

/** An empty bunfig path that a workspace cannot have written. */
export function emptyBunfig(platform: NodeJS.Platform = process.platform): string {
	return emptyFile(SHIPPED_EMPTY_BUNFIG, "", platform);
}

function emptyFile(name: string, content: string, platform: NodeJS.Platform): string {
	if (platform !== "win32") return "/dev/null";
	// Source: packages/core -> ../../bin. Bundled dist/cli.js -> ../bin.
	for (const candidate of [
		path.resolve(import.meta.dirname, "..", "..", "bin", name),
		path.resolve(import.meta.dirname, "..", "bin", name),
	]) {
		if (fs.existsSync(candidate)) return candidate;
	}
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "8gent-empty-"));
	const file = path.join(dir, name);
	fs.writeFileSync(file, content, { flag: "wx" });
	return file;
}

/** Put these before the script path: `bun ...safeBunFlags() run <script>` or `bun ...safeBunFlags() <script>`. */
export function safeBunFlags(platform: NodeJS.Platform = process.platform): string[] {
	return [
		"--no-env-file",
		`--config=${emptyBunfig(platform)}`,
		`--tsconfig-override=${emptyFile(SHIPPED_EMPTY_TSCONFIG, "{}\n", platform)}`,
	];
}

/** safeBunFlags() when `execPath` is the Bun runtime; [] for a compiled 8gent binary (built with autoload off). */
export function bunFlagsFor(execPath: string, platform: NodeJS.Platform = process.platform): string[] {
	const base = execPath.split(/[\\/]/).pop() ?? "";
	return /^bun(\.exe)?$/i.test(base) ? safeBunFlags(platform) : [];
}

/**
 * Absolute path of this install's own 8gent CLI entry: bin/8gent.ts in a
 * checkout, dist/cli.js in an npm install. Never resolved against a cwd, so a
 * routine or job running in some workspace cannot be pointed at that
 * workspace's bin/8gent.ts.
 */
export function eightCliPath(): string | undefined {
	for (const candidate of [
		path.resolve(import.meta.dirname, "..", "..", "bin", "8gent.ts"),
		path.resolve(import.meta.dirname, "..", "bin", "8gent.ts"),
		path.resolve(import.meta.dirname, "cli.js"),
	]) {
		if (fs.existsSync(candidate)) return candidate;
	}
	return undefined;
}
