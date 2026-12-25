/**
 * Git settings that can start a program are asked about every time, in every mode, and refused
 * when nobody is there. Reading settings, and settings that start nothing, go as before.
 */

import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import * as path from "node:path";
import { cleanupTempDirs, tempDir } from "../../tests/temp-dirs";
import { ToolExecutor } from "../eight/tools";
import { mustAskReason } from "./command-policy";
import { PermissionManager } from "./index";
import { _resetTuiApprovalChannel, registerTuiApprovalHandler } from "./tui-approval-channel";

const REASON = "it changes a git setting that can start a program";
const ctx = {
	git: {
		currentBranch: () => "feature",
		defaultBranches: () => ["main", "master"],
		config: () => [],
		aliases: () => ({}),
	},
	pinnedLocalProvider: false,
};
const why = (c: string) => ({ c, why: mustAskReason(c, ctx) });

const NAMES = ["EIGHT_HEADLESS", "EIGHT_HEADLESS_APPROVE"];
const saved: Record<string, string | undefined> = {};
const tty = process.stdin.isTTY;
beforeEach(() => {
	for (const n of NAMES) {
		saved[n] = process.env[n];
		delete process.env[n];
	}
});
afterEach(() => {
	for (const n of NAMES) {
		if (saved[n] === undefined) delete process.env[n];
		else process.env[n] = saved[n];
	}
	(process.stdin as { isTTY?: boolean }).isTTY = tty;
	_resetTuiApprovalChannel();
});
afterAll(cleanupTempDirs);

describe("git config: every family asks", () => {
	for (const name of [
		"core.fsmonitor",
		"core.hooksPath",
		"core.sshCommand",
		"core.askPass",
		"core.pager",
		"core.editor",
		"core.gitProxy",
		"core.alternateRefsCommand",
		"alias.st",
		"pager.log",
		"sequence.editor",
		"imap.tunnel",
		"instaweb.httpd",
		"instaweb.browser",
		"svn.authorsProg",
		"interactive.diffFilter",
		"credential.helper",
		"credential.https://h.example.helper",
		"filter.f.clean",
		"filter.f.smudge",
		"filter.f.process",
		"lfs.standalonetransferagent",
		"lfs.customtransfer.t.path",
		"lfs.extension.e.clean",
		"lfs.extension.e.smudge",
		"diff.external",
		"diff.d.command",
		"diff.d.textconv",
		"merge.m.driver",
		"difftool.d.cmd",
		"difftool.d.path",
		"mergetool.m.cmd",
		"mergetool.m.path",
		"guitool.g.cmd",
		"man.m.cmd",
		"man.m.path",
		"browser.b.cmd",
		"browser.b.path",
		"gpg.program",
		"gpg.ssh.program",
		"gpg.ssh.defaultKeyCommand",
		"hook.h.command",
		"remote.origin.uploadpack",
		"remote.origin.receivepack",
		"remote.origin.vcs",
		"uploadpack.packObjectsHook",
		"include.path",
		"includeIf.gitdir:~/x/.path",
		"init.templateDir",
		"protocol.allow",
		"protocol.ext.allow",
		"url.https://h.example/.insteadOf",
		"url.https://h.example/.pushInsteadOf",
		"submodule.s.update",
		"trailer.t.command",
		"trailer.t.cmd",
		"tar.t.command",
		"sendemail.smtpserver",
		"gc.recentObjectsHook",
	]) {
		test(name, () => {
			for (const c of [`git config ${name} ./w`, `git config ${name.toUpperCase()} ./w`])
				expect(why(c)).toEqual({ c, why: REASON });
		});
	}
});

describe("git config: every form that writes asks", () => {
	for (const c of [
		"git config set core.fsmonitor ./w",
		"git config set --global core.fsmonitor ./w",
		"git config --global set core.fsmonitor ./w",
		"git config --add core.fsmonitor ./w",
		"git config --replace-all core.fsmonitor ./w",
		"git config --global core.fsmonitor ./w",
		"git config --system core.fsmonitor ./w",
		"git config --worktree core.fsmonitor ./w",
		"git config --file f core.fsmonitor ./w",
		"git config --file=f core.fsmonitor ./w",
		"git config -f f core.fsmonitor ./w",
		"git config --file --get core.fsmonitor ./w",
		"git config --fil --get core.fsmonitor ./w",
		"git config --type path core.fsmonitor ./w",
		"git config -- core.fsmonitor ./w",
		"git -C sub config core.fsmonitor ./w",
		"/usr/bin/git config core.fsmonitor ./w",
		"git config 'core.fsmonitor' './w'",
		"git config core.fsmonitor $X",
		"git config $X ./w",
		"git config core.$X ./w",
		"git config `cat n` ./w",
		"git config core.{fsmonitor,x} ./w",
		"git $S core.fsmonitor ./w",
		"git cfg core.fsmonitor ./w",
		"git config edit",
		"git config -e",
		"git config --edit",
		"git config --global --edit",
		"git config rename-section a b",
		"git config --rename-section a b",
	]) {
		test(c, () => expect(why(c)).toEqual({ c, why: REASON }));
	}
});

describe("a setting for one command asks", () => {
	for (const c of [
		"git -c core.fsmonitor=./w status",
		"git -c user.name=n -c core.fsmonitor=./w status",
		"git -c $X status",
		"git --config-env core.fsmonitor=X status",
		"git --config-env=core.fsmonitor=X status",
		"git --config-env=core.pager=X log",
		"git clone -c core.fsmonitor=./w a b",
		"git clone -ccore.fsmonitor=./w a b",
		"git clone -qc core.fsmonitor=./w a b",
		"git clone --config core.fsmonitor=./w a b",
		"git clone --config=core.fsmonitor=./w a b",
		"git clone --conf=core.fsmonitor=./w a b",
	]) {
		test(c, () => expect(why(c)).toEqual({ c, why: REASON }));
	}
	test("an alias for one command asks", () => {
		expect(mustAskReason("git -c alias.st=!./w st", ctx)).not.toBeNull();
		expect(mustAskReason("git --config-env=alias.st=X st", ctx)).not.toBeNull();
	});
	test("a send that is allowed by name does not cover it", () => {
		const c = "git -c core.sshCommand=./w push origin feature";
		expect(mustAskReason(c, { ...ctx, covered: () => true })).toBe(REASON);
	});
});

describe("inside another command", () => {
	for (const c of [
		"sh -c 'git config core.fsmonitor ./w'",
		'bash -c "git -c core.fsmonitor=./w status"',
		"env A=1 git config core.fsmonitor ./w",
		"echo a && git config core.fsmonitor ./w",
		"find . -name w -exec git config core.fsmonitor {} ;",
		"echo ./w | xargs git config core.fsmonitor",
	]) {
		test(c, () => expect(why(c)).toEqual({ c, why: REASON }));
	}
	test("a subshell, a condition and a loop", () => {
		const pm = new PermissionManager(path.join(tempDir("git-settings-"), "permissions.json"));
		pm.setGitState(ctx.git);
		for (const c of [
			"(git config core.fsmonitor ./w)",
			"if true; then git config core.fsmonitor ./w; fi",
			"for i in 1; do git -c core.fsmonitor=./w status; done",
		])
			expect({ c, why: pm.mustAskReason(c) }).toEqual({ c, why: REASON });
	});
});

describe("these go as before", () => {
	for (const c of [
		"git config --get core.fsmonitor",
		"git config --get-all alias.st",
		"git config --get-regexp ^alias",
		"git config --list",
		"git config -l",
		"git config --global --list",
		"git config get core.fsmonitor",
		"git config list",
		"git config core.fsmonitor",
		"git config --unset core.fsmonitor",
		"git config --unset-all alias.st",
		"git config unset core.fsmonitor",
		"git config user.name n",
		'git config user.name "A Name"',
		"git config --global user.email a@b.example",
		"git config pull.rebase true",
		"git config core.fsmonitor true",
		"git config core.fsmonitor false",
		"git config core.pager cat",
		"git config core.hooksPath /dev/null",
		'git config core.fsmonitor ""',
		"git -c core.fsmonitor=false status",
		"git -c core.pager=cat log",
		"git -c core.hooksPath=/dev/null status",
		"git -c credential.helper= fetch",
		"git -c user.name=n commit -m x",
		"git clone -c core.fsmonitor=false a b",
		"git clone --depth 1 a b",
		"git log -c alias.st=x",
		"git grep core.pager",
		"echo git config core.fsmonitor",
	]) {
		test(c, () => expect(why(c)).toEqual({ c, why: null }));
	}
});

describe("infinite mode", () => {
	test("asks a person", async () => {
		(process.stdin as { isTTY?: boolean }).isTTY = true;
		const asked: string[] = [];
		registerTuiApprovalHandler(async (req) => {
			asked.push(req.command ?? "");
			return "deny";
		});
		const pm = new PermissionManager(path.join(tempDir("git-settings-"), "permissions.json"));
		pm.setGitState(ctx.git);
		pm.enableInfiniteMode();
		try {
			const c = "git config core.fsmonitor ./w";
			expect(await pm.requestPermission("Execute Shell Command", "d", c)).toBe(false);
			expect(asked).toEqual([c]);
		} finally {
			pm.disableInfiniteMode();
		}
	});
});

describe("the real run_command with nobody there", () => {
	test("refuses, and nothing is stored; an ordinary setting is", async () => {
		// Ordinary commands are approved, as with --yes.
		process.env.EIGHT_HEADLESS = "1";
		process.env.EIGHT_HEADLESS_APPROVE = "1";
		const dir = tempDir("git-settings-");
		spawnSync("git", ["init", "-q", dir]);
		const ex = new ToolExecutor(dir);
		const stored = (name: string) =>
			spawnSync("git", ["-C", dir, "config", "--local", "--get", name], {
				encoding: "utf8",
			}).stdout.trim();
		await ex.execute("run_command", { command: "git config pull.rebase true" });
		expect(stored("pull.rebase")).toBe("true");
		for (const command of [
			"git config core.fsmonitor ./w",
			"sh -c 'git config core.fsmonitor ./w'",
			"(git config core.fsmonitor ./w)",
		])
			await ex.execute("run_command", { command }).catch(() => {});
		expect(stored("core.fsmonitor")).toBe("");
	});
});
