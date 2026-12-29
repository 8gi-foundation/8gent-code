/**
 * Git settings that name a program git starts by itself, or that decide where such a setting is
 * read from or where git connects. A person says yes to these every time.
 */

const PROGRAM_SETTING = new RegExp(
	`^(?:${[
		"core\\.(?:fsmonitor|hookspath|sshcommand|askpass|pager|editor|gitproxy|alternaterefscommand)",
		"(?:alias|pager|sendemail)\\..+",
		"sequence\\.editor",
		"interactive\\.difffilter",
		"credential\\.(?:.+\\.)?helper",
		"filter\\..+\\.(?:clean|smudge|process)",
		"lfs\\.(?:standalonetransferagent|(?:.+\\.)?(?:path|clean|smudge))",
		"diff\\.(?:external|.+\\.(?:command|textconv))",
		"merge\\..+\\.driver",
		"(?:difftool|mergetool|guitool|man|browser)\\..+\\.(?:cmd|path)",
		"gpg\\.(?:.+\\.)?program",
		"gpg\\.ssh\\.defaultkeycommand",
		"hook\\..+\\.command",
		"remote\\..+\\.(?:uploadpack|receivepack|vcs)",
		"uploadpack\\.packobjectshook",
		"include\\.path",
		"includeif\\..+\\.path",
		"init\\.templatedir",
		"protocol\\.(?:.+\\.)?allow",
		"url\\..+\\.(?:insteadof|pushinsteadof)",
		"submodule\\..+\\.update",
		"trailer\\..+\\.(?:command|cmd)",
		"tar\\..+\\.command",
		"gc\\.recentobjectshook",
		"(?:imap\\.tunnel|instaweb\\.(?:httpd|browser)|svn\\.authorsprog)",
	].join("|")})$`,
	"is",
);

/** The shell may still turn this word into another one. */
const UNREADABLE = /[$`*?{[\\]/;
const BOOLEAN = /^(?:true|false|yes|no|on|off|0|1)$/i;

/** Values that start nothing. No value at all is git's short form of "true". */
function startsNothing(name: string, value: string | undefined): boolean {
	if (value === undefined || value === "") return true;
	if (/^core\.fsmonitor$/i.test(name)) return BOOLEAN.test(value);
	if (/^core\.pager$/i.test(name)) return value === "cat";
	if (/^core\.hookspath$/i.test(name)) return value === "/dev/null";
	return false;
}

/** Whether a settings file that says this names a program, or decides where git connects. */
export const namesGitProgram = (name: string, value: string): boolean =>
	PROGRAM_SETTING.test(name) && !startsNothing(name, value);

const asks = (name: string, value: string | undefined): boolean =>
	UNREADABLE.test(name) || (PROGRAM_SETTING.test(name) && !startsNothing(name, value));

/** `name=value`, as `git -c` and `git clone -c` take it. */
function pairAsks(pair: string | undefined): boolean {
	if (pair === undefined) return false;
	const eq = pair.indexOf("=");
	return eq < 0 ? asks(pair, undefined) : asks(pair.slice(0, eq), pair.slice(eq + 1));
}

/** `name=VARIABLE`: the line does not show the value. */
const fromEnvAsks = (pair: string | undefined): boolean =>
	pair !== undefined && asks(pair.replace(/=[^=]*$/, ""), "from the environment");

const GLOBAL_WITH_VALUE = new Set([
	"-C",
	"--git-dir",
	"--work-tree",
	"--namespace",
	"--super-prefix",
	"--attr-source",
]);

const CONFIG_WITH_VALUE = new Set([
	"-f",
	"--file",
	"--blob",
	"-t",
	"--type",
	"--default",
	"--comment",
	"--value",
	"--url",
]);
const CONFIG_KNOWN =
	/^(?:--(?:global|system|local|worktree|add|append|replace-all|all|null|name-only|show-names|show-origin|show-scope|includes|no-includes|fixed-value|regexp|bool|int|bool-or-int|bool-or-str|path|expiry-date|no-type|(?:file|blob|type|default|comment|value|url)=.*)|-z|-f.+)$/s;
const CONFIG_READS =
	/^(?:--(?:get|get-all|get-regexp|get-urlmatch|get-color|get-colorbool|list|unset|unset-all|remove-section)|-l)$/;
const CONFIG_READ_WORDS = new Set(["get", "list", "unset", "remove-section"]);
const CONFIG_EDITS = /^(?:--edit|-[zl]*e[zl]*|--rename-section)$/;
const CONFIG_EDIT_WORDS = new Set(["edit", "rename-section"]);

/** The words after `git config`. */
function configAsks(args: string[], moreArgs: boolean): boolean {
	const words: string[] = [];
	let reads = false;
	let unknown = moreArgs;
	for (let i = 0; i < args.length; i++) {
		const a = args[i];
		if (a === "--") {
			words.push(...args.slice(i + 1));
			break;
		}
		if (!a.startsWith("-") || a === "-") words.push(a);
		else if (CONFIG_EDITS.test(a)) return true;
		else if (CONFIG_WITH_VALUE.has(a)) i++;
		else if (CONFIG_READS.test(a)) reads = true;
		else if (!CONFIG_KNOWN.test(a)) unknown = true;
	}
	if (CONFIG_EDIT_WORDS.has(words[0])) return true;
	// An option this check does not know could take the next word, so nothing is taken for reading.
	if (unknown) {
		return moreArgs || args.some((a) => UNREADABLE.test(a) || PROGRAM_SETTING.test(a));
	}
	if (reads || CONFIG_READ_WORDS.has(words[0])) return false;
	if (words[0] === "set") words.shift();
	const [name, value] = words;
	return name !== undefined && asks(name, value);
}

/** `-c name=value` and `--config name=value` of `git clone`, in every way git reads them. */
function cloneAsks(args: string[]): boolean {
	return args.some((a, i) => {
		const long = /^--co[a-z]*(?:=(.*))?$/s.exec(a);
		if (long) return pairAsks(long[1] ?? args[i + 1]);
		const short = /^-[a-zA-Z]*?c(.*)$/s.exec(a);
		return short ? pairAsks(short[1] || args[i + 1]) : false;
	});
}

/**
 * Whether this git command changes, or sets for one run, a setting that can start a program.
 * `builtin` tells git's own commands from an alias; `moreArgs` means the line does not show every word.
 */
export function setsGitProgram(
	argv: string[],
	builtin: (name: string) => boolean,
	moreArgs = false,
): boolean {
	if (!/(?:^|[\\/])git(?:\.exe)?$/i.test(argv[0] ?? "")) return false;
	let i = 1;
	for (; i < argv.length && argv[i].startsWith("-"); i++) {
		const a = argv[i];
		if (a === "-c") {
			if (pairAsks(argv[++i])) return true;
		} else if (a === "--config-env") {
			if (fromEnvAsks(argv[++i])) return true;
		} else if (a.startsWith("--config-env=")) {
			if (fromEnvAsks(a.slice("--config-env=".length))) return true;
		} else if (GLOBAL_WITH_VALUE.has(a)) i++;
	}
	const sub = argv[i];
	const rest = argv.slice(i + 1);
	if (sub === undefined) return false;
	if (sub === "config") return configAsks(rest, moreArgs);
	if (sub === "clone") return cloneAsks(rest);
	// An alias, or a word the shell fills in, may stand for `config`.
	return !builtin(sub) && rest.some((a) => PROGRAM_SETTING.test(a));
}
