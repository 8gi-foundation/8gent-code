/**
 * What a command sends out of this computer: a push, a pull request, an issue, a deploy, a setting
 * on a service, or a read of a Vercel account. It reads one command's words, and for gh the two names
 * in the environment that choose its project, and decides nothing.
 */

import { spawnSync } from "node:child_process";
import * as path from "node:path";
import { namesSecret } from "./read-allow";

/** The acts a person can name when a run starts (`8gent run --allow-send push,pr`). */
export const NAMED_SENDS = [
	"push",
	"pr",
	"issue",
	"deploy",
	"setting",
	"rented",
	"vercel-read",
] as const;
export type NamedSend = (typeof NAMED_SENDS)[number];
/** `setting-names` and `skill` are asked each time and cannot be named at the start. */
export type SendAct = NamedSend | "setting-names" | "skill";

export interface Send {
	act: SendAct;
	/** Always a person's own yes: a forced push, a push past the named remotes, another project. */
	hard?: boolean;
	/** The remote a push names, when it names one. */
	remote?: string;
	/** A setting's value stands in the command line, where a card or a log would show it. */
	valueInLine?: boolean;
}

/** What each act is, in the words of a card and of a refusal. */
export const SEND_WORDS: Record<SendAct, string> = {
	push: "a push to a remote",
	pr: "opening a pull request",
	issue: "opening an issue",
	deploy: "a deploy",
	setting: "changing a setting on a service",
	rented: "sending to a rented service",
	"vercel-read": "reading the Vercel account",
	"setting-names": "listing a project's settings on Vercel",
	skill: "writing a skill that later sessions follow",
};

/** The few push options that change nothing about where it goes or what it overwrites. */
const PLAIN_PUSH_OPTIONS = new Set(
	"-u --set-upstream -v --verbose -q --quiet --progress --no-progress --porcelain".split(" "),
);

function pushSend(args: string[]): Send {
	const words = args.filter((a) => !a.startsWith("-"));
	const plain =
		args.every((a) => !a.startsWith("-") || PLAIN_PUSH_OPTIONS.has(a)) &&
		words.slice(1).every((ref) => !/^[+:]/.test(ref));
	return { act: "push", ...(plain ? {} : { hard: true }), remote: words[0] };
}

function gitSend(args: string[], aliasPushes: (name: string) => boolean): Send | null {
	const [sub = "", ...rest] = args;
	if (sub === "push") return pushSend(rest);
	// Options before the command can point git anywhere: the push is seen, never taken as named.
	const at = args.findIndex(
		(a, i) => !a.startsWith("-") && !/^(-C|-c|--\S+)$/.test(args[i - 1] ?? ""),
	);
	const word = args[at] ?? "";
	const next = args.slice(at + 1).find((a) => !a.startsWith("-"));
	const pushes =
		/^(push|send-pack|http-push)$/.test(word) ||
		(sub.startsWith("-") && args.includes("push")) ||
		(word === "subtree" && args.includes("push")) ||
		(word === "lfs" && next === "push") ||
		(word === "svn" && next === "dcommit") ||
		(word === "p4" && next === "submit") ||
		aliasPushes(word);
	return pushes ? { act: "push", hard: true } : null;
}

/** gh works on the project these name, whatever folder it runs in. */
export const ghElsewhere = () => Boolean(process.env.GH_REPO || process.env.GH_HOST);

function ghSend(args: string[]): Send | null {
	const plain = args.filter((a) => !a.startsWith("-"));
	const act = plain[0] === "pr" ? "pr" : plain[0] === "issue" ? "issue" : null;
	if (!act || !/^(create|new)$/.test(plain[1] ?? "")) return null;
	const elsewhere =
		args[1] !== plain[1] || args.some((a) => /^(-[a-zA-Z]*R|--repo)/.test(a)) || ghElsewhere();
	return { act, ...(elsewhere && { hard: true }) };
}

const VERCEL_LOCAL = new Set(
	"build dev help init link login logout switch telemetry whoami".split(" "),
);
const VERCEL_READS = new Set("list ls inspect logs log activity".split(" "));
const VERCEL_GROUPS = new Set(
	"alias blob certs dns domains integration project projects team teams target targets".split(" "),
);
/** Options that point at another project, folder or account than the one linked here. */
const VERCEL_ELSEWHERE =
	/^(--cwd|--scope|--token|--project|--local-config|--global-config|-[SAQt]|--team)/;

function vercelSend(args: string[]): Send | null {
	if (args.some((a) => /^(--help|-h|--version|-v)$/.test(a))) return null;
	const [sub, next] = args.filter((a) => !a.startsWith("-"));
	const hard = args.some((a) => VERCEL_ELSEWHERE.test(a)) ? { hard: true } : {};
	if (sub && VERCEL_LOCAL.has(sub)) return null;
	if (sub === "env" || sub === "secrets") {
		if (!next || next === "ls" || next === "list") return { act: "setting-names" };
		const valueInLine = args.some((a) => /^--value/.test(a));
		return { act: "setting", ...hard, ...(valueInLine && { valueInLine }) };
	}
	if (sub && VERCEL_READS.has(sub)) return { act: "vercel-read", ...hard };
	if (sub && VERCEL_GROUPS.has(sub) && (!next || /^(ls|list|inspect)$/.test(next)))
		return { act: "vercel-read", ...hard };
	return { act: "deploy", ...hard };
}

/** Other programs that put a project online or change its settings there. Never taken as named. */
const OTHER_DEPLOYS: Record<string, { deploy: RegExp; setting?: RegExp }> = {
	netlify: { deploy: /^deploy$/, setting: /^env:(set|unset|import|clone)$/ },
	fly: { deploy: /^(deploy|launch)$/, setting: /^secrets$/ },
	flyctl: { deploy: /^(deploy|launch)$/, setting: /^secrets$/ },
	wrangler: { deploy: /^(deploy|publish|pages)$/, setting: /^secret$/ },
	railway: { deploy: /^(up|deploy|redeploy)$/, setting: /^variables$/ },
	firebase: { deploy: /^deploy$/ },
	convex: { deploy: /^deploy$/, setting: /^env$/ },
	surge: { deploy: /./ },
};

/** The program a package runner starts (`npx vercel deploy`), as its own words. */
function pastRunner(argv: string[]): string[] {
	const tool = path.basename(argv[0] ?? "");
	let rest: string[] | null = null;
	if (/^(npx|bunx|pnpx)$/.test(tool)) rest = argv.slice(1);
	else if (/^(bun|npm|pnpm|yarn)$/.test(tool)) {
		const at = argv.findIndex((a, i) => i > 0 && !a.startsWith("-"));
		if (/^(x|exec|dlx)$/.test(argv[at] ?? "")) rest = argv.slice(at + 1);
	}
	if (!rest) return argv;
	const at = rest.findIndex((a) => !a.startsWith("-"));
	if (at < 0) return argv;
	return [rest[at].replace(/(.)@[^/]*$/, "$1"), ...rest.slice(at + 1)];
}

/** Options whose value is text to send, not the name of a file. */
const TEXT_OPTION = /^(-t|--title|-b|--body|-m|--message)$/;

/** Is one of these words, or the value written onto an option, a file that looks like it holds keys? */
function namesKeyFile(args: string[]): boolean {
	return args.some(
		(a, i) =>
			!TEXT_OPTION.test(args[i - 1] ?? "") &&
			!/^--(title|body|message)=/.test(a) &&
			[a, a.slice(a.indexOf("=") + 1), a.replace(/^-[a-zA-Z]/, "")].some(namesSecret),
	);
}

/**
 * What this command sends, or null. `aliasPushes` answers for a git alias. One that names a file
 * with keys in it is `hard`: it needs the person's own yes, whatever was named at the start.
 */
export function commandSend(
	argv: string[],
	aliasPushes: (name: string) => boolean = () => false,
): Send | null {
	const send = sendOf(argv, aliasPushes);
	return send && namesKeyFile(argv.slice(1)) ? { ...send, hard: true } : send;
}

function sendOf(argv: string[], aliasPushes: (name: string) => boolean): Send | null {
	const words = pastRunner(argv);
	const tool = path.basename(words[0] ?? "");
	const args = words.slice(1);
	if (tool === "git") return gitSend(args, aliasPushes);
	if (tool === "git-push") return { act: "push", hard: true };
	if (tool === "gh") return ghSend(args);
	if (tool === "vercel" || tool === "now" || tool === "vc") return vercelSend(args);
	const other = Object.hasOwn(OTHER_DEPLOYS, tool) ? OTHER_DEPLOYS[tool] : undefined;
	if (other) {
		const sub = args.find((a) => !a.startsWith("-")) ?? "";
		if (other.setting?.test(sub)) {
			// `set NAME value`, `set NAME=value`: the value would be on the card.
			const set = args.findIndex((a) => /^(--set|(env:)?set)$/.test(a));
			const given = set < 0 ? [] : args.slice(set + 1).filter((a) => !a.startsWith("-"));
			const valueInLine = given.length > 1 || given.some((a) => a.includes("="));
			return { act: "setting", hard: true, ...(valueInLine && { valueInLine }) };
		}
		return other.deploy.test(sub) ? { act: "deploy", hard: true } : null;
	}
	// The same act, straight to the service's address.
	const vercel = args.find((a) => /\bapi\.vercel\.com\b/.test(a));
	if (vercel) {
		const setting = /\/env\b/.test(vercel);
		const reads = args.every(
			(a) => !/^(-X|--request|--method|-d|--data|--json|-F|--form|-T|--upload|--post)/.test(a),
		);
		if (reads) return { act: setting ? "setting-names" : "vercel-read", hard: true };
		return setting
			? { act: "setting", hard: true, valueInLine: true }
			: { act: "deploy", hard: true };
	}
	return null;
}

/** Where each remote pushes to in this folder, after git's own rewriting of addresses. */
export function pushAddresses(dir: string): Map<string, string> {
	const out = new Map<string, string>();
	const r = spawnSync("git", ["-C", dir, "remote", "-v"], { encoding: "utf8", timeout: 2000 });
	for (const line of (r.stdout ?? "").split("\n")) {
		const m = /^(\S+)\t(.+) \(push\)$/.exec(line);
		if (m) out.set(m[1], `${out.get(m[1]) ?? ""}${m[2]}\n`);
	}
	return out;
}
