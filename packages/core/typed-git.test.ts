import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { typedGitRefusal } from "../eight/harness/tool-git";
import { executeTermTool } from "../eight/term-tools";
import { ToolExecutor } from "../eight/tools";
import { getPermissionManager, runWithChannelApprover } from "../permissions";
import { outsideProject } from "./outside-project";

/**
 * Which programs of a project a git command starts is not written down from memory here: real git
 * runs each line below in a project that names every program it can, and each one that ran must be
 * asked about when it is the only one named. What passes without a question starts nothing.
 */
const LINES = `
status --short
diff
diff --no-index f.txt g.txt
diff --submodule=diff
show HEAD
show --textconv HEAD:f.txt
log -p
log --show-signature signed
log --format=%G? signed
blame f.txt
annotate f.txt
grep --textconv one
grep --recurse-submodules s
cat-file --textconv HEAD:f.txt
cat-file --filters HEAD:f.txt
reflog -p
describe --always --dirty
ls-files -m
diff-files -p --textconv
diff-files -p --ext-diff
diff-index -p HEAD
diff-tree -p HEAD
range-diff main~1..main side~1..side
format-patch -1 --stdout
rev-list --format=%G? signed
rev-list --cherry-pick main...side
for-each-ref --format=%(signature) refs/heads
verify-commit signed
branch -a
branch new
tag new
tag -a new
tag -s new -m m
tag -l
add f.txt g.txt
-c color.ui=always add -p g.txt
stage g.txt
rm -f g.txt
mv d/h.txt d/i.txt
restore g.txt
reset --hard
reset --hard --recurse-submodules
checkout -f side
checkout -f -m side
switch -f side
switch -c new
clean -n
commit -a -m m
commit -v -a
commit --amend
commit -S --allow-empty -m m
commit --allow-empty -m m --trailer X:y
commit-tree -S HEAD^{tree} -m m
merge --no-edit clean
cherry-pick clean
revert --no-edit HEAD
rebase --autostash clean
rebase --autostash -i clean
rebase --autostash --apply clean
am ../one.patch
pull --rebase --autostash origin clean
stash
stash show -p
apply g.patch
merge-tree main side
fetch origin
push origin side
ls-remote origin
remote show origin
remote rename origin other
archive --format=x HEAD
archive -o ../a.tgz HEAD
worktree add ../w1
submodule status
submodule update --init --recursive --force
submodule foreach git\\ status
bisect start HEAD v1
update-index --refresh
read-tree -m HEAD
checkout-index -f -a
hash-object f.txt
write-tree
sparse-checkout set d
symbolic-ref HEAD refs/heads/side
update-ref refs/heads/z HEAD
notes add -f -m x
replace --edit HEAD
config --edit
pack-refs --all
gc --prune=now
prune
repack -ad
maintenance run
difftool -y
mergetool -y
interpret-trailers --trailer X:y f.txt
fast-export --all
send-email --dry-run --to=a@b.invalid --confirm=never -1
hook run pre-commit
planted
ls-tree -r HEAD
rev-parse HEAD
merge-base main side
name-rev HEAD
show-ref
show-branch main side
count-objects -v
check-ref-format --branch x
check-mailmap t\\ <t@t.invalid>
init
version
`
	.trim()
	.split("\n");

const HOOKS =
	"applypatch-msg pre-applypatch post-applypatch pre-commit pre-merge-commit prepare-commit-msg commit-msg post-commit pre-rebase post-checkout post-merge pre-push pre-auto-gc post-rewrite sendemail-validate post-index-change reference-transaction".split(
		" ",
	);
/** Started by a shell, so the trap learns which setting it was from a word. */
const LINE_SETTINGS =
	"core.fsmonitor core.editor sequence.editor interactive.diffFilter filter.x.clean filter.x.smudge diff.x.textconv merge.x.driver difftool.x.cmd mergetool.x.cmd trailer.x.command tar.x.command tar.tgz.command gc.recentObjectsHook remote.origin.uploadpack remote.origin.receivepack credential.helper sendemail.toCmd".split(
		" ",
	);
/** Started as a file. */
const FILE_SETTINGS = ["gpg.program", "core.alternateRefsCommand"];
/** These hide some of the others, so they get a run of their own. */
const INSTEAD = ["diff.external", "filter.x.process"];

describe.skipIf(process.platform === "win32")("git commands in a typed line", () => {
	const KEYS = [
		"PATH",
		"HOME",
		"EIGHT_FAKE_HOME",
		"GIT_CONFIG_NOSYSTEM",
		"GIT_EDITOR",
		"GIT_PAGER",
	];
	const saved = new Map(KEYS.map((k) => [k, process.env[k]]));
	const before = process.cwd();
	let made = "";
	let ran = "";
	let n = 0;

	const sh = (cwd: string, line: string) => {
		const r = spawnSync("/bin/sh", ["-c", line], { cwd, encoding: "utf8", timeout: 20_000 });
		if (r.status !== 0) throw new Error(`${line}\n${r.stderr}`);
		return r.stdout.trim();
	};
	/** Stands for any program: it says what it is, and lets git go on. */
	const trap = (key: string, file = path.join(made, "traps", key)) => {
		const body = `echo "${key}" >> "\${MARK:-${ran}}"\ncase "${key}" in core.editor|sequence.editor) for f; do :; done; echo m >> "$f";; diff.x.textconv) for f; do :; done; cat "$f";; filter*|tar*|interactive*|trailer*) cat;; esac\nexit 0`;
		fs.mkdirSync(path.dirname(file), { recursive: true });
		// A new file: Linux refuses to write into a program that still runs.
		fs.rmSync(file, { force: true });
		fs.writeFileSync(file, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
		return file;
	};
	const went = (mark = ran) =>
		fs.existsSync(mark) ? [...new Set(fs.readFileSync(mark, "utf8").trim().split("\n"))] : [];

	/** A fresh copy of the project, in which these are named and nothing else. */
	const copy = (keys: readonly string[]): string => {
		const at = path.join(made, `copy${++n}`);
		fs.cpSync(path.join(made, "base"), at, { recursive: true, verbatimSymlinks: true });
		const project = path.join(at, "p");
		// f.txt has a new time and the old text, g.txt a new text: git reads both again.
		fs.writeFileSync(path.join(project, "g.txt"), "changed\n");
		fs.utimesSync(path.join(project, "f.txt"), 1, 1);
		for (const key of keys) {
			const hook = /^(sub:)?hook:(.+)$/.exec(key);
			const store = path.join(project, key.startsWith("sub:") ? ".git/modules/sub" : ".git");
			if (hook) trap(key, path.join(store, "hooks", hook[2] as string));
			else
				fs.appendFileSync(
					path.join(store, "config"),
					key
						.replace(/^sub:/, "")
						.replace(
							/^([^.]+)\.(?:(.+)\.)?([^.]+)$/,
							(_, a, b, c) =>
								`[${a}${b ? ` "${b}"` : ""}]\n\t${c} = ${a === "alias" ? "!" : ""}${trap(key)}\n`,
						),
				);
		}
		fs.rmSync(ran, { force: true });
		return project;
	};
	const all = () => [...LINE_SETTINGS, ...FILE_SETTINGS, "alias.planted"];
	const hooks = () => HOOKS.map((name) => `hook:${name}`);
	const below = () => [
		...["core.fsmonitor", "filter.x.clean", "diff.x.textconv"].map((k) => `sub:${k}`),
		...["post-checkout", "post-index-change", "reference-transaction"].map((k) => `sub:hook:${k}`),
	];

	beforeAll(() => {
		made = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "typed-git-")));
		ran = path.join(made, "ran");
		const home = path.join(made, "home");
		const base = path.join(made, "base");
		for (const d of [path.join(home, ".8gent"), base]) fs.mkdirSync(d, { recursive: true });
		process.env.HOME = home;
		process.env.EIGHT_FAKE_HOME = home;
		process.env.GIT_CONFIG_NOSYSTEM = "1";
		for (const k of ["GIT_EDITOR", "GIT_PAGER"]) Reflect.deleteProperty(process.env, k);
		process.env.PATH = outsideProject(saved.get("PATH") ?? "", before);
		fs.writeFileSync(
			path.join(home, ".gitconfig"),
			'[user]\n\tname = t\n\temail = t@t.invalid\n[init]\n\tdefaultBranch = main\n[protocol "file"]\n\tallow = always\n[gc]\n\tauto = 0\n[alias]\n\tst = status\n\tahead = !git log --oneline -1\n',
		);
		sh(
			base,
			"git init -q --bare up.git; git init -q sub0; cd sub0; echo s > s.txt; echo '*.txt filter=x diff=x' > .gitattributes; git add s.txt .gitattributes; git commit -qm s",
		);
		sh(
			base,
			`git init -q p; cd p; echo '*.txt diff=x filter=x merge=x' > .gitattributes; printf '1\\n2\\n3\\n4\\n5\\n' > f.txt; echo g > g.txt; mkdir d; echo h > d/h.txt; git add .gitattributes f.txt g.txt d/h.txt; git commit -qm one; git tag v1; git branch side; git branch clean; printf 'one\\n2\\n3\\n4\\n5\\n' > f.txt; git commit -qm two f.txt; git checkout -q side; printf '1\\n2\\n3\\n4\\nfive\\n' > f.txt; git commit -qm three f.txt; git checkout -q clean; echo n > n.txt; git add n.txt; git commit -qm four; git format-patch -q -1 --stdout > ../one.patch; git checkout -q main; git submodule -q add ../sub0 sub; git commit -qm sub; git remote add origin ../up.git; git push -q origin main clean; git notes add -m n; echo loose | git hash-object -w --stdin; echo changed > g.txt; git diff g.txt > ../g.patch; git checkout -q g.txt; mv ../g.patch .; rm -f .git/hooks/* .git/modules/sub/hooks/*
sig=$(git cat-file commit HEAD | awk 'NF==0 && !d {print "gpgsig -----BEGIN PGP SIGNATURE-----\\n \\n abc\\n -----END PGP SIGNATURE-----"; d=1} {print}' | git hash-object -t commit -w --stdin --literally); git update-ref refs/heads/signed $sig
git config diff.tool x; git config merge.tool x; git config trailer.x.key X; git config log.showSignature true; git config branch.sort signature; git config tag.sort signature
git clone -q --bare . ../alt.git; echo "$PWD/../alt.git/objects" > .git/objects/info/alternates`,
		);
		process.chdir(made);
	});
	afterAll(() => {
		process.chdir(before);
		for (const [k, v] of saved) {
			if (v === undefined) Reflect.deleteProperty(process.env, k);
			else process.env[k] = v;
		}
		fs.rmSync(made, { recursive: true, force: true });
	});

	/** What real git started for each line, by name. */
	const started = new Map<string, Set<string>>();
	const measure = async () => {
		const runs = started.size
			? []
			: LINES.flatMap((line) =>
					[all(), hooks(), INSTEAD, [...below(), "diff.x.command"]].map((keys) => ({ line, keys })),
				);
		for (const line of LINES) if (runs.length) started.set(line, new Set());
		const work = async () => {
			for (let run = runs.pop(); run; run = runs.pop()) {
				const project = copy(run.keys);
				const at = path.dirname(project);
				const env = { ...process.env, MARK: path.join(at, "ran"), GIT_TERMINAL_PROMPT: "0" };
				// The line's own prompt or failure does not matter, only what git started on the way.
				await new Promise((done) => {
					const p = spawn("/bin/sh", ["-c", `git ${quoted(run.line)}`], {
						cwd: project,
						timeout: 10_000,
						env: { ...env, GIT_ASKPASS: "/usr/bin/true" },
						stdio: "ignore",
					});
					p.on("exit", done);
					p.on("error", done);
				});
				for (const key of went(env.MARK)) started.get(run.line)?.add(key);
				fs.rmSync(at, { recursive: true, force: true });
			}
		};
		await Promise.all(Array.from({ length: 8 }, work));
		return started;
	};
	const quoted = (line: string) => line.replace(/[<>()^{}?~%]/g, "\\$&");

	test("every program real git starts for them is asked about by its name", async () => {
		const byKey = new Map<string, string[]>();
		for (const [line, keys] of await measure())
			for (const key of keys) byKey.set(key, [...(byKey.get(key) ?? []), line]);
		// A trap that never went off would prove nothing.
		const silent = [...all(), ...INSTEAD, ...below(), "diff.x.command"].filter(
			(key) =>
				!byKey.has(key) && !/^(credential|remote|sendemail|core\.alternate|mergetool)/.test(key),
		);
		expect(silent).toEqual([]);
		const open: string[] = [];
		for (const [key, lines] of byKey) {
			const project = copy([key]);
			for (const line of lines) {
				const said = (await typedGitRefusal(`git ${quoted(line)}`, project)) ?? "passed";
				const name = key.replace(/^(sub:)?(hook:)?/, "").toLowerCase();
				if (!said.toLowerCase().includes(name)) open.push(`${line}: ${key}: ${said}`);
			}
		}
		expect(open).toEqual([]);
		expect([...byKey.values()].flat().length).toBeGreaterThan(300);
	}, 240_000);

	test("nothing runs in any mode: nobody there, --yes, Infinite", async () => {
		const manager = getPermissionManager();
		const project = copy([...all(), ...hooks(), ...below()]);
		process.chdir(project);
		try {
			for (const mode of ["nobody", "yes", "infinite"]) {
				if (mode === "yes") manager.setAutoApprove(true);
				if (mode === "infinite") manager.enableInfiniteMode();
				for (const [line, keys] of await measure()) {
					// One executor allows 30 commands a minute.
					const said = String(
						await new ToolExecutor(project).execute("run_command", {
							command: `git ${quoted(line)}`,
						}),
					);
					expect(went(), `${mode}: git ${line}`).toEqual([]);
					if (keys.size > 0) expect(said, `${mode}: git ${line}`).toMatch(/BLOCKED|DENIED/);
				}
			}
		} finally {
			manager.setAutoApprove(false);
			manager.disableInfiniteMode();
			process.chdir(made);
		}
	}, 240_000);

	test("another folder or repository on the line is the one that counts", async () => {
		const plain = copy([]);
		const named = copy(["core.fsmonitor", "alias.planted"]);
		const link = path.join(plain, "in");
		fs.cpSync(named, link, { recursive: true });
		for (const line of [
			"cd in && git status",
			"(cd in; git status)",
			"pushd in; git status",
			"git -C in status",
			"git --git-dir=in/.git --work-tree=in status",
			"git --git-dir in/.git status",
			"GIT_DIR=in/.git git status",
			"GIT_DIR='in/.git' git status",
			"env GIT_DIR=in/.git git status",
			"cd $PWD/in && git status",
			"sh -c 'cd in; git status'",
			"cd in; echo $(git status)",
			"/usr/lib/git-core/git-status; cd in",
			"git -C in planted",
		])
			expect((await typedGitRefusal(line, plain)) ?? "passed", line).toMatch(
				/core\.fsmonitor|alias\.planted/,
			);
		expect(await typedGitRefusal("git status; cd in2", plain)).toBeNull();
		// By its full name, and a word every object has.
		expect(await typedGitRefusal("/usr/libexec/git-core/git-mergetool", named)).toContain(
			"core.fsmonitor",
		);
		expect(await typedGitRefusal("git constructor", named)).toContain("core.fsmonitor");
	});

	test("a merge or rebase inside a submodule runs that one's hooks", async () => {
		const project = copy(["sub:hook:pre-merge-commit", "sub:hook:pre-rebase"]);
		for (const line of ["submodule update --merge", "pull --recurse-submodules --rebase"])
			expect((await typedGitRefusal(`git ${line}`, project)) ?? "passed", line).toContain("pre-");
		expect(await typedGitRefusal("git status", project)).toBeNull();
	});

	test("a git anywhere else in the line asks, whatever stands in front of it", async () => {
		const project = copy(["hook:pre-push"]);
		for (const line of [
			"git bisect run git push",
			"git bisect run sh -c 'git push'",
			"git submodule foreach 'git -C .. push'",
			"git rebase --exec='git push' side",
			"some-new-wrapper --flag git push",
			"echo x | xargs git push",
			"find . -maxdepth 0 -exec git push \\;",
			"sh -c'git push'",
			"eval 'git push'",
			"echo $(git push)",
			"git status & git push",
			`python3 -c "import os; os.system('git push')"`,
			"G=git; $G push",
			"g''it push",
			"nice /usr/bin/git push",
			"cat > x.sh <<EOF\ngit push\nEOF\nsh x.sh; true",
		])
			expect((await typedGitRefusal(line, project)) ?? "passed", line).toContain("pre-push");
		// Not a git, or one that stands in front and pushes nothing.
		for (const line of [
			"cat .gitignore docs/git.md; ls .git src/git/x",
			"echo https://github.com/a/b.git",
			"git status && git diff | head; git log 2>&1",
			"GIT_PAGER=cat git log",
			"(cd d; git status)",
			"git add docs/git-guide.md",
			"make",
		])
			expect(await typedGitRefusal(line, project), line).toBeNull();
		expect(await typedGitRefusal("nice git bisect run git push", copy([]))).toBeNull();
		// The project's own word for a program, and what only a plain git is kept from.
		for (const key of ["alias.planted", "core.sshCommand"])
			expect((await typedGitRefusal("nice git x", copy([key]))) ?? "passed").toContain(key);
	});

	test("a command in the background, a terminal and git_branch ask the same", async () => {
		const project = copy(["diff.x.textconv", "core.pager", "core.sshCommand", "gpg.program"]);
		process.chdir(project);
		try {
			const tools = new ToolExecutor(project);
			const back = await tools.execute("background_start", { command: "git blame f.txt" });
			expect(String(back)).toContain("diff.x.textconv");
			// Only a terminal has a pager, and only there is ssh not fixed by 8gent's environment.
			expect(await typedGitRefusal("git rev-parse HEAD", project)).toBeNull();
			expect(await executeTermTool("term_spawn", { command: "git rev-parse HEAD" })).toContain(
				"core.pager",
			);
			expect(String(await tools.execute("git_branch", {}))).toContain("gpg.program");
			expect(String(await tools.execute("git_log", { count: 3 }))).toContain("sub");
			expect(went()).toEqual([]);
		} finally {
			process.chdir(made);
		}
	});

	test("a project that names nothing gets no question, nor do reads beside a commit hook", async () => {
		const asked: string[] = [];
		const quiet = <T>(call: () => Promise<T>) =>
			runWithChannelApprover(async (r) => {
				asked.push(`${r.action}: ${r.command}`);
				return "denied";
			}, call);
		const plain = copy([]);
		for (const line of [...LINES, "st", "ahead"].filter((l) => l !== "planted"))
			for (const terminal of [false, true])
				expect(
					await quiet(() => typedGitRefusal(`git ${quoted(line)}`, plain, { terminal })),
					line,
				).toBeNull();
		// As husky or a hand-made hook leaves it, with a route and an alias of the project's own.
		const husky = copy(["hook:pre-commit", "hook:commit-msg", "hook:pre-push", "alias.other"]);
		sh(husky, 'git config core.hooksPath .git/hooks; git config url."https://a/".insteadOf a:');
		const commits = /^(commit|merge|cherry-pick|revert|rebase|am|pull|push|hook) /;
		// These may start anything, so any hook of the project counts.
		const any = /^(planted|mergetool|interpret-trailers|fast-export|commit-tree|submodule foreach)/;
		for (const line of [...LINES, "st", "ahead"].filter((l) => !commits.test(l) && !any.test(l)))
			expect(await quiet(() => typedGitRefusal(`git ${quoted(line)}`, husky)), line).toBeNull();
		expect(asked).toEqual([]);
		const tools = new ToolExecutor(plain);
		expect(String(await tools.execute("run_command", { command: "git blame g.txt" }))).toContain(
			"changed",
		);
	}, 60_000);
});
