/**
 * Synced notes hold private facts (#146), so a model gets them only while everything the session
 * sends to runs on this computer (modelOnDevice, #131). Once one is read its text is in the
 * history, so that conversation is refused to any off-device model afterwards.
 *
 * This gate is the one place that state lives (#148). Every request asks refusal(). A child asks
 * the gate of the turn that started it. Saves write `held`, and a restore sets it again.
 * The owner's one explicit yes is EIGHT_IMPORTED_NOTES_OFF_DEVICE=1, never from a project .env.
 *
 * The same gate keeps a voice note's transcript or a Table channel's text here (`staysHere`, #141).
 * That yes is about notes, so it does not open this.
 */

import { modelOnDevice } from "../providers/local-providers";
import { trustedEnvValue } from "./run-command-sandbox";

/** Words that may not leave, for a session known by its two flags only. */
export const wordsStay = (s: { staysHere: boolean; readSyncedNotes: boolean }): boolean =>
	s.staysHere || (s.readSyncedNotes && trustedEnvValue("EIGHT_IMPORTED_NOTES_OFF_DEVICE") !== "1");

/** Where words go when nothing says where: never taken for this computer. */
export const SOMEWHERE = "a model that may not run on this computer";

type SendTarget = { provider: string; model?: string; endpoint?: string };

export class ImportedNotesGate {
	private read = false;
	private here = false;
	private yes = new Set<string>();
	/**
	 * Something of the person's desktop is in this conversation, and the models elsewhere they let
	 * see it. One record for a turn and the helpers it starts.
	 */
	private desktop = { taken: false, agreed: new Set<string>() };

	/**
	 * `targets`: every place the session may send to now; empty means it never reads notes (a
	 * shared scope, or a channel whose replies can leave the computer).
	 * `onHeld` runs once, when the first note text enters the conversation.
	 */
	constructor(
		private targets: () => SendTarget[],
		private onHeld?: () => void,
		/** Where the session sends, whether it may read notes or not. */
		private sends: () => SendTarget[] = targets,
		/** Runs once, when text that stays on this computer enters the conversation. */
		private onHere?: () => void,
	) {}

	/** This conversation has read a synced note. Nothing sets it back. */
	get held(): boolean {
		return this.read;
	}
	set held(value: boolean) {
		if (!value || this.read) return;
		this.read = true;
		this.onHeld?.();
	}

	/** This conversation holds text that never goes to a model elsewhere (#141). Nothing sets it back. */
	get staysHere(): boolean {
		return this.here;
	}
	stayHere(): void {
		if (this.here) return;
		this.here = true;
		this.onHere?.();
	}

	/** Hold the conversation here if every model it sends to runs here (#206). False: one does not. */
	holdHere(): boolean {
		const to = this.sends();
		if (!to.length || !to.every((t) => modelOnDevice(t.provider, t.model, process.env, t.endpoint)))
			return false;
		this.stayHere();
		return true;
	}

	/**
	 * It holds words that may not leave: its files are marked (#206) and extensions do not see it
	 * (#207). Not so for synced notes the person let leave.
	 */
	get mustStay(): boolean {
		return wordsStay({ staysHere: this.here, readSyncedNotes: this.read });
	}

	/** The model this conversation goes to, for a person to read. */
	sendsTo(): string {
		return this.sends()
			.map((t) => `${t.provider} ${t.model ?? ""}`.trim())
			.join(" and ");
	}

	leavesTo(): string | null {
		const to = this.sends();
		if (!to.length) return SOMEWHERE;
		const off = to.filter((t) => !modelOnDevice(t.provider, t.model, process.env, t.endpoint));
		return off.length
			? off.map((t) => `${t.provider} ${t.model ?? ""}`.trim()).join(" and ")
			: null;
	}

	private away(t: SendTarget): boolean {
		return !modelOnDevice(t.provider, t.model, process.env, t.endpoint);
	}

	/** Called after the person's yes where one was needed, so the models it goes to now are agreed. */
	tookDesktop(): void {
		this.desktop.taken = true;
		for (const t of this.sends().filter((t) => this.away(t))) this.agreeDesktop(t);
	}
	agreeDesktop(t: SendTarget): void {
		this.desktop.agreed.add(`${t.provider} ${t.model ?? ""}`);
	}
	/** Must the person be asked before this conversation goes on with `t`? */
	desktopAsks(t: SendTarget): boolean {
		return (
			this.desktop.taken &&
			this.away(t) &&
			!this.desktop.agreed.has(`${t.provider} ${t.model ?? ""}`)
		);
	}
	/** A helper was given text by the turn that started it. */
	shareDesktop(parent: ImportedNotesGate | undefined): void {
		if (parent) this.desktop = parent.desktop;
	}

	/** A person said yes to this exact call (held-call.ts). It counts once (#201). */
	noteYes(call: string): void {
		this.yes.add(call);
	}
	takeYes(call: string): boolean {
		return this.yes.delete(call);
	}

	/** It holds words that may not leave. Compaction and saves write this down as having read notes. */
	get confined(): boolean {
		return this.read || this.here;
	}

	/**
	 * For the side copies nobody is asked about: a cloud judge, a cloud save, the summary later chats
	 * get. None is made. A yes to one model is not a yes to these.
	 */
	get noCopies(): boolean {
		return this.confined || this.desktop.taken;
	}

	/** This session never reads notes, whatever its model. Its children do not either. */
	get barred(): boolean {
		return this.targets().length === 0;
	}

	private allowed(t: SendTarget): boolean {
		return (
			trustedEnvValue("EIGHT_IMPORTED_NOTES_OFF_DEVICE") === "1" ||
			modelOnDevice(t.provider, t.model, process.env, t.endpoint)
		);
	}

	mayRead(): boolean {
		return !this.barred && this.targets().every((t) => this.allowed(t));
	}

	/** Why this conversation may not be sent to `t`, or null. */
	refusal(t: SendTarget): string | null {
		if (this.here && !modelOnDevice(t.provider, t.model, process.env, t.endpoint))
			return `Not sent: this conversation holds voice or channel text that stays on this computer, and ${t.provider} ${t.model ?? ""} does not run here. Pick a model on this computer, or start a new conversation.`;
		if (!this.held) return null;
		if (this.barred)
			return "Not sent: this conversation may have read your synced notes, and replies here can leave this computer. Start a new conversation.";
		if (this.allowed(t)) return null;
		return `Not sent: this conversation may have read your synced notes, and ${t.provider} ${t.model ?? ""} does not run on this computer. Pick a model on this computer with /model, or start a new conversation.`;
	}
}
