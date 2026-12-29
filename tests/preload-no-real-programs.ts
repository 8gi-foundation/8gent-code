/**
 * Test preload (bunfig.toml [test].preload): no test starts one of the person's own programs that
 * can act for them, cost money, speak or open a window. A test that needs one brings a stand-in and
 * puts it on PATH; when that stand-in is not the one found, the next `claude` on PATH is the real one.
 *
 * So in front of every PATH a test inherits stands a folder of ours with a stub for each such
 * program this computer has. The stub writes down its name and exits, and the test that let it
 * start fails. A program that is absent stays absent, so "is it installed" answers as before;
 * EIGHT_TEST_STUB_ALL=1 puts all of them there, to search a machine that has none of them.
 *
 * Three questions only read: `--version`, `ollama list`, and `gh auth status`, which 8gent asks
 * whenever it begins. The stub answers them ("not there", "not signed in") and the test goes on.
 * supertonic is not on the list: it writes a sound file and does nothing else, and one test is
 * there to hear from the real one.
 *
 * Not caught: a full path, and a PATH the test writes itself (`/usr/bin:/bin` holds `ssh`).
 */
import { afterAll, afterEach } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";

const NAMES = [
	...["claude", "codex", "gemini", "cursor-agent", "opencode", "aider", "goose", "grok"],
	...["gh", "glab", "git-lfs", "ssh", "scp", "sftp", "vercel", "fly", "flyctl", "hcloud"],
	...["open", "xdg-open", "osascript", "say", "espeak", "spd-say", "afplay", "ffplay", "rec"],
	...["ollama", "lms", "brew", "browser-use", "whisper-cli", "cliclick"],
];

if (process.platform !== "win32") {
	const dir = mkdtempSync(join(tmpdir(), "8gent-test-stubs-"));
	const started = `${dir}.started`;
	const real = (process.env.PATH ?? "").split(delimiter).filter(Boolean);
	for (const name of NAMES)
		if (process.env.EIGHT_TEST_STUB_ALL === "1" || real.some((d) => existsSync(join(d, name))))
			writeFileSync(
				join(dir, name),
				`#!/bin/sh\ncase "${name} $*" in "gh auth status"* | "ollama list" | "${name} --version") exit 1 ;; esac\necho "${name} $*" >> "${started}"\necho "not the real ${name}: tests bring a stand-in (tests/preload-no-real-programs.ts)" >&2\nexit 97\n`,
				{ mode: 0o755 },
			);
	process.env.PATH = [dir, ...real].join(delimiter);

	const check = () => {
		if (!existsSync(started)) return;
		const what = readFileSync(started, "utf8").trim().split("\n");
		rmSync(started, { force: true });
		throw new Error(
			`a test reached for a real program instead of its stand-in: ${what.map((l) => l.slice(0, 120)).join("; ")}`,
		);
	};
	afterEach(check);
	afterAll(() => {
		rmSync(dir, { recursive: true, force: true });
		check();
	});
}
