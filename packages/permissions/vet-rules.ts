/**
 * The vet-rule family (copied from agy's idea, the best of the seven): static security
 * rules that ship as code, versioned with the agent, consulted BEFORE the model judge.
 *
 * The contract, and the property that pins it:
 *   - a rule's verdict BLOCKS the call before it can execute, whatever the judge or
 *     the person said - a rule can only veto, never approve (the permission ladder and
 *     the judge still decide everything the rules do not name). They vet the exact
 *     bytes about to spawn, AFTER the product's own refusals, so a specific refusal's
 *     message is never stolen by a generic one (the clone tests pinned that ordering).
 * Each rule is a pure function over the command and its context - no I/O, no model,
 * no environment - so the verdict is deterministic and auditable.
 */

export type VetContext = {
	/** The whole command line, as typed. */
	command: string;
	/** The directory the command runs in. */
	dir: string;
	/** The agent's workspace root. */
	workingDirectory: string;
};

export type VetRule = {
	/** The id the refusal names, agy-style: vet_destructive_action, ... */
	id: string;
	/** The human reason carried in the refusal. */
	reason: string;
	/** Pure: true when this command matches the rule. */
	matches: (command: string, ctx: VetContext) => boolean;
};

export type VetVerdict =
	| { blocked: false }
	| { blocked: true; ruleId: string; reason: string };

/**
 * System-destruction patterns, deliberately narrow. A target under the working
 * directory, under a temp root, or a relative path is work, not destruction - the
 * ladder and the workspace boundary own those.
 */
const SYSTEM_TARGET =
	/(^|[\s"'])(\/+(?:\s|["']|$)|\/\*?(?:\s|["']|$)|\/etc\b|\/usr\b|\/boot\b|\/var\/log\b|~\/?$|C:\\(?:\s|["']|$)|C:\\Windows\b|D:\\(?:\s|["']|$))/i;

function rmRecursiveForceSystem(command: string): boolean {
	// token-parse instead of one regex: flags may be combined (-rf) or split (-r -f),
	// a leading sudo does not change the target, and only system roots count -
	// ./build, $TMPDIR/... and /tmp/x are work, not destruction
	const tokens = command.split(/\s+/);
	for (let i = 0; i < tokens.length; i++) {
		if (tokens[i] !== "rm") continue;
		let flags = "";
		let j = i + 1;
		while (j < tokens.length && /^-{1,2}[\w-]+$/.test(tokens[j])) {
			flags += tokens[j];
			j++;
		}
		if (!(/[rR]/.test(flags) && /[fF]/.test(flags))) continue;
		for (const target of tokens.slice(j)) {
			if (/^(\/$|\/\*$|\/etc(\/|$)|\/usr(\/|$)|\/boot(\/|$)|~(\/|$)|\/home\/?$)/.test(target)) return true;
			if (/^[A-Za-z]:\\?$|^[A-Za-z]:\\Windows/i.test(target)) return true;
		}
	}
	return false;
}

const DESTRUCTIVE_PATTERNS: RegExp[] = [
	// the bash fork bomb
	/:\(\)\s*\{\s*:\s*\|\s*:\s*&\s*\}\s*;\s*:/,
	// filesystem formatting / raw device writes
	/\bmkfs(\.\w+)?\b/i,
	/\bdd\b[^;|&]*\bof=\/dev\/(sd|nvme|hd|vd|disk|mapper)/i,
	// permission suicide on the whole root
	/\bchmod\s+-R\s+(?:[0-7]?[0-7]?[0-7]?\s+)+\/(?:\s|["']|$)/,
	// Windows: rd /s /q and del /f /s on a drive root, Remove-Item -Recurse -Force on a drive, format
	/\b(rd|rmdir)\s+\/s\s+\/q\s+([A-Za-z]:\\(?:\s|["']|$)|C:\\Windows\b)/i,
	/\bdel\s+\/[fF]\s+\/[sS]\s+\/[qQ]\s+[A-Za-z]:\\(?:\s|["']|$)/i,
	/\bRemove-Item\s+(-Recurse\s+)?(-Force\s+)?[A-Za-z]:\\(?:\s|["']|$)/i,
	/\bformat\s+[A-Za-z]:\s*(?:\/[A-Za-z]+\s*)*$/i,
	// shredding / overwriting a whole device
	/\bshred\b[^;|&]*\/dev\/(sd|nvme|hd|vd)/i,
];

function isDestructive(command: string): boolean {
	// a leading `sudo ` does not change what the command destroys: the token parser
	// scans past it, and the patterns match anywhere in the command line
	return DESTRUCTIVE_PATTERNS.some((rx) => rx.test(command)) || rmRecursiveForceSystem(command);
}

function targetsSystem(command: string): boolean {
	return SYSTEM_TARGET.test(command);
}

/**
 * The built-in rules, versioned with the agent. Narrow on purpose: each one matches a
 * command that destroys system state irrecoverably, where "ask the person first" is not
 * good enough because the damage cannot be undone even by the person who said yes.
 */
export const BUILTIN_VET_RULES: readonly VetRule[] = [
	{
		id: "vet_destructive_action",
		reason:
			"the command destroys system-wide state (rm -rf on a root path, mkfs, dd to a raw device, a fork bomb, a Windows drive-root delete) - no working directory or temp path is touched by this rule",
		matches: (command) => isDestructive(command),
	},
	{
		id: "vet_irreversible",
		reason: "the command is irreversible against system state (shred or overwrite of a raw device, recursive permission removal on the root)",
		matches: (command) =>
			/\b(shred\b[^;|&]*\/dev\/|chmod\s+-R\s+000?\s+\/(?:\s|["']|$))/.test(command) &&
			targetsSystem(command),
	},
	{
		id: "vet_control_file_write",
		reason: "the command writes into system control directories (/etc, /boot, /usr) that outlive this workspace",
		// showed a substring test lets `cd /proj && echo x >> /etc/passwd` through - the rule
		// vetoes the WRITE TARGET, wherever the command starts from
		matches: (command) =>
			/(>|>>|tee\s+-a\s|dd\b[^;|&]*\bof=|cp\s|mv\s|sed\s+-i|chmod\s+\d+|ln\s+-s?f?\s)[^\n;|&]*\/(etc|boot|usr)(\/|\s|["']|$)/.test(
				command,
			) || /\/(etc|boot|usr)\b[^\n]*\b(sh\s+-c|bash\s+-c|python\s+-c)/.test(command),
	},
];

/** Where the user's own rules live. Optional: absent means built-ins only. */
export function defaultVetRulesPath(home: string = process.env.EIGHT_HOME || process.env.HOME || ""): string {
	return home ? `${home}/.8gent/vet-rules.json` : "";
}

export type LoadedRules = { rules: readonly VetRule[]; error: string | null; path: string };

/**
 * The user's own rules, from ~/.8gent/vet-rules.json: [{"id","reason","pattern"}].
 * The fail-closed contract: a file that exists but cannot be parsed returns an error,
 * and the caller blocks rather than running unvetted.
 */
export function loadVetRules(rulesPath: string): LoadedRules {
	const fs = require("node:fs") as typeof import("node:fs");
	if (!rulesPath) return { rules: [], error: null, path: rulesPath };
	let raw: string;
	try {
		raw = fs.readFileSync(rulesPath, "utf-8");
	} catch (err) {
		// ENOENT is the normal case: built-ins only. Any other failure (EACCES, EISDIR,
		// an unreadable mount) FAILS CLOSED - the independent review (VERDICT FAIL,
		// finding 3) caught absent and unreadable being treated identically.
		const code = (err as { code?: string }).code;
		if (code === "ENOENT") return { rules: [], error: null, path: rulesPath };
		return {
			rules: [],
			error: `the vet rules file exists but cannot be read (${code ?? "unknown error"})`,
			path: rulesPath,
		};
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch (err) {
		return {
			rules: [],
			error: `the vet rules file could not be parsed: ${err instanceof Error ? err.message : String(err)}`,
			path: rulesPath,
		};
	}
	if (!Array.isArray(parsed)) {
		return { rules: [], error: "the vet rules file must be an array of {id, reason, pattern}", path: rulesPath };
	}
	const rules: VetRule[] = [];
	for (const entry of parsed) {
		const id = (entry as { id?: unknown }).id;
		const reason = (entry as { reason?: unknown }).reason;
		const pattern = (entry as { pattern?: unknown }).pattern;
		if (typeof id !== "string" || typeof pattern !== "string") {
			return { rules: [], error: "a vet rule needs string fields id and pattern", path: rulesPath };
		}
		// the patterns are user-supplied and run on EVERY command: cap them, so a rule
		// file cannot become a ReDoS channel in the hot path (the independent review,
		// VERDICT FAIL, finding 4); the test() input is capped the same way below
		if (pattern.length > 500) {
			return { rules: [], error: "a vet rule pattern is longer than 500 characters", path: rulesPath };
		}
		let rx: RegExp;
		try {
			rx = new RegExp(pattern);
		} catch (err) {
			return {
				rules: [],
				error: `the vet rule ${JSON.stringify(id)} has an invalid pattern: ${err instanceof Error ? err.message : String(err)}`,
				path: rulesPath,
			};
		}
		rules.push({
			id,
			reason: typeof reason === "string" ? reason : "matched the user's vet rule",
			matches: (command) => rx.test(command.slice(0, 4096)),
		});
	}
	return { rules, error: null, path: rulesPath };
}

/**
 * The vet verdict: pure over the command, its context, and the rules. Built-ins always
 * apply; the user's file (when present) adds rules; a corrupt user file fails closed.
 */
export function vetCommand(input: {
	command: string;
	dir: string;
	workingDirectory: string;
	/** Overrides the default ~/.8gent/vet-rules.json - tests inject a temp path here. */
	rulesPath?: string;
	/** Test injection: replaces the built-ins (the positive control without mutating the export). */
	builtInRules?: readonly VetRule[];
}): VetVerdict {
	const ctx: VetContext = {
		command: input.command,
		dir: input.dir,
		workingDirectory: input.workingDirectory,
	};
	// the user's file first: it fails closed, so a corrupt file blocks before anything runs
	if (input.rulesPath !== undefined && input.rulesPath !== "") {
		const loaded = loadVetRules(input.rulesPath);
		if (loaded.error !== null) {
			return {
				blocked: true,
				ruleId: "vet_rules_file",
				reason: `${loaded.error} (${loaded.path}) - failing closed: fix or remove the file to run commands`,
			};
		}
		for (const rule of loaded.rules) {
			if (rule.matches(input.command, ctx)) {
				return { blocked: true, ruleId: rule.id, reason: rule.reason };
			}
		}
	}
	for (const rule of input.builtInRules ?? BUILTIN_VET_RULES) {
		if (rule.matches(input.command, ctx)) {
			return { blocked: true, ruleId: rule.id, reason: rule.reason };
		}
	}
	return { blocked: false };
}
