/**
 * One check before anything is sent out of this computer: a push, a pull request, an issue, a deploy,
 * a setting on a service, or a picture or text that goes to a rented service. Both tool paths use it,
 * and the command form of the same act (send-acts.ts) meets the same answers, so neither is looser.
 *
 * - The person is asked. A No stands for the rest of the turn, by whatever door.
 * - Nobody there means no, unless the person named the act when the run started
 *   (`8gent run --allow-send push`). That names the act, this project and its own remotes, for this
 *   run. Words in the task, a project file or a project's .env name nothing: only run.ts sets it.
 * - Infinite is a yes for a push, a pull request and an issue, and for nothing else here.
 * - A push to the default branch, a forced push and another project are never covered.
 */

import { readFileSync, realpathSync } from "node:fs";
import * as path from "node:path";
import { someoneToAsk } from "./desktop-gate";
import { channelCanAsk, getPermissionManager } from "./index";
import { currentPermissionHolder, currentPermissionMode, planModeRefusal } from "./permission-mode";
import {
	NAMED_SENDS,
	type NamedSend,
	SEND_WORDS,
	type Send,
	type SendAct,
	ghElsewhere,
	pushAddresses,
} from "./send-acts";

const INFINITE_SENDS = new Set<SendAct>(["push", "pr", "issue"]);

// ── named at the start ────────────────────────────────────────────────────

interface Named {
	acts: Set<string>;
	root: string;
	remotes: Map<string, string>;
	vercel: string | null;
}
let named: Named | null = null;

const real = (p: string) => {
	try {
		return realpathSync(p);
	} catch {
		return path.resolve(p);
	}
};
function vercelProject(root: string): string | null {
	try {
		const id = JSON.parse(
			readFileSync(path.join(root, ".vercel", "project.json"), "utf8"),
		).projectId;
		return typeof id === "string" && id ? id : null;
	} catch {
		return null;
	}
}

/** The acts the person named for this run. Its project and remotes are read now, before any turn. */
export function nameSends(acts: readonly NamedSend[], cwd: string): void {
	const root = real(cwd);
	named = acts.length
		? { acts: new Set(acts), root, remotes: pushAddresses(root), vercel: vercelProject(root) }
		: null;
}

/** `push,pr` as acts, or the words it does not know. */
export function parseNamedSends(value: string): { acts: NamedSend[]; unknown: string[] } {
	const words = value.split(/[\s,]+/).filter(Boolean);
	const known = (w: string): w is NamedSend => (NAMED_SENDS as readonly string[]).includes(w);
	return { acts: words.filter(known), unknown: words.filter((w) => !known(w)) };
}

function namedCovers(send: Send, dir: string | null, project?: string): boolean {
	if (dir === null || !named?.acts.has(send.act)) return false;
	const at = real(dir);
	if (at !== named.root && !at.startsWith(named.root + path.sep)) return false;
	if (send.act === "rented") return true;
	if (send.act === "push" || send.act === "pr" || send.act === "issue") {
		// The remotes are where they were when the person said so.
		const now = pushAddresses(at);
		if (send.remote !== undefined && !named.remotes.has(send.remote)) return false;
		return (
			now.size > 0 &&
			now.size === named.remotes.size &&
			[...now].every(([name, to]) => named?.remotes.get(name) === to)
		);
	}
	const target = project ?? vercelProject(at);
	return named.vercel !== null && target === named.vercel;
}

// ── a No for the turn, a yes for the session ──────────────────────────────

const NO_HOLDER = {};
const nos = new WeakMap<object, Set<SendAct>>();
const yeses = new WeakMap<object, Set<SendAct>>();

/** The tab, or the run: a helper shares the answers its parent got. */
function whose(): object {
	let h = currentPermissionHolder();
	while (h?.parent) h = h.parent;
	return h ?? NO_HOLDER;
}
const mark = (in_: WeakMap<object, Set<SendAct>>, act: SendAct) => {
	const who = whose();
	in_.set(who, (in_.get(who) ?? new Set()).add(act));
};

/** The person's next message: what they said No to may be asked again. */
export function newSendTurn(): void {
	nos.delete(whose());
}
export const noteSendAnswer = (act: SendAct, yes: boolean): void => {
	if (!yes) mark(nos, act);
	else if (act === "vercel-read") mark(yeses, act);
};
const saidNo = (act: SendAct) => nos.get(whose())?.has(act) === true;

/** May this go with no question now? `dir` is the folder it runs in, null when nobody can tell. */
export function sendCovered(
	send: Send,
	dir: string | null,
	project?: string,
	infinite = getPermissionManager().isInfiniteMode(),
): boolean {
	if (send.hard || saidNo(send.act)) return false;
	if (yeses.get(whose())?.has(send.act)) return true;
	if (INFINITE_SENDS.has(send.act) && infinite) return true;
	return namedCovers(send, dir, project);
}

// ── refusals ──────────────────────────────────────────────────────────────

const again = (act: SendAct) =>
	`[PERMISSION DENIED] The person said no to ${SEND_WORDS[act]}. It was not done, and it is not asked again in this turn. Do not try it another way.`;

function nobody(send: Send): string {
	const start = send.hard
		? "This one always needs the person's own yes, so nothing given at the start covers it."
		: (NAMED_SENDS as readonly string[]).includes(send.act)
			? `To allow it, start with: 8gent run --allow-send ${send.act}.`
			: "It needs a person there to say yes.";
	return `[BLOCKED] Not done: ${SEND_WORDS[send.act]}. Nobody is here to say yes. ${start} Do not retry this call or try it another way; carry on with the rest, and say in the final reply that this was not done.`;
}

/** Can a person answer a question about a send now, here or on the channel this turn came from? */
const canAsk = () => channelCanAsk() || someoneToAsk();

/** Stops a command that sends, before anything asks about it. Null: the usual checks go on. */
export function commandSendStop(command: string): string | null {
	const pm = getPermissionManager();
	const sends = pm.commandSends(command);
	if (sends.length === 0) return null;
	const piped =
		sends.some((s) => s.act === "setting") && /[|]|<<|\/env\b.*(-d|--data)/.test(command);
	if (piped || sends.some((s) => s.valueInLine))
		return "[BLOCKED] Not done: a setting's value may not stand in a command, where a card and a log would show it. The person can set it, or the command can read it from a file with <.";
	const refused = sends.find((s) => saidNo(s.act));
	if (refused) return again(refused.act);
	if (canAsk()) return null;
	const open = sends.find((s) => !pm.sendCovered(s));
	if (open) return nobody(open);
	// What is named may go. What stands around it on the line needs a yes, and nobody can give one.
	if (pm.isInfiniteMode() || pm.approvesOrdinary() || pm.checkPermission(command) !== "ask")
		return null;
	return `[BLOCKED] Not run: ${SEND_WORDS[sends[0].act]} may go, but only as a command of its own, with nothing else on the line. Run the rest first, then that command alone.`;
}

/**
 * The check before a tool sends. Null when it may go, else the refusal for the model.
 * `card` is all the person reads before they answer, so it says what goes and where.
 */
export async function sendGate(
	send: Send,
	card: string,
	opts: { cwd: string; project?: string; toolName: string },
): Promise<string | null> {
	if (currentPermissionMode() === "plan")
		return (
			(await planModeRefusal(opts.toolName, {})) ??
			`[PLAN MODE] Not done: ${SEND_WORDS[send.act]}. Plan mode does not run this.`
		);
	return askToSend(send, card, opts);
}

async function askToSend(
	asked: Send,
	card: string,
	opts: { cwd: string; project?: string },
): Promise<string | null> {
	const elsewhere = (asked.act === "pr" || asked.act === "issue") && ghElsewhere();
	const send = elsewhere ? { ...asked, hard: true } : asked;
	if (saidNo(send.act)) return again(send.act);
	if (sendCovered(send, opts.cwd, opts.project)) return null;
	if (!canAsk()) return nobody(send);
	const what = SEND_WORDS[send.act];
	const yes = await getPermissionManager().askThisCall(
		what[0].toUpperCase() + what.slice(1),
		send.act === "skill"
			? "Later sessions read this text as their own instructions."
			: "This leaves your computer.",
		card,
	);
	noteSendAnswer(send.act, yes);
	return yes ? null : again(send.act);
}

/**
 * Before a conversation that holds something of the person's desktop goes on with a model elsewhere:
 * a local model failed over, or the person picked another. Plan mode does not decide it.
 */
export const desktopLeavesGate = (model: string, opts: { cwd: string }) =>
	askToSend(
		{ act: "rented" },
		`This chat goes on with ${model}, which does not run on your computer. The chat holds something 8gent took from your desktop: clipboard text, a picture of the screen or the names of your windows. All of the chat goes there.`,
		opts,
	);

/** Before a picture or text goes to a service other than the model the person chose for the chat. */
export const rentedGate = (
	what: string,
	service: string,
	opts: { cwd: string; toolName: string },
) =>
	sendGate(
		{ act: "rented" },
		`${what} goes to ${service}. That is a rented service, not on your computer, and not the model you chose for this chat.`,
		opts,
	);
