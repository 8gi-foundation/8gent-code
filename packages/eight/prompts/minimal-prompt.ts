/**
 * The runtime-only prompt: arm B1 of the Freehand screening run.
 *
 * Written from what the runtime actually needs, in the order a model needs it. Deliberately absent:
 * planning doctrines, personas, step sequences, "always/never" rules, style guides. The audit
 * (PROMPT-AUDIT.md) found the shipped prompt carries 3,103 words, 35.5% of them planning doctrine and
 * three competing planning frameworks of 601 words between them. B1's hypothesis is narrow and
 * testable: the model chooses better than the doctrine does.
 *
 * Constraints this file must keep, enforced by minimal-prompt.test.ts:
 *   - at most 250 words, so it cannot drift back toward 3,103
 *   - at least 80 words, because an under-specified runtime is not minimalism, it is a blank page
 *   - no planning verb, no persona, no role-play
 *   - it must state the working directory, where answers go, and that the meter is visible
 *
 * Selected by EIGHT_MINIMAL_PROMPT=1. Default behaviour is untouched: a flag, not a fork.
 */

export type MinimalPromptInput = {
	/** Where the agent starts. The tasks are workspace-relative, so this has to be concrete. */
	cwd: string;
	/** The model name, so the prompt does not claim a capability the model lacks. */
	model?: string;
};

/** The whole point is that this is small, so it is a function of almost nothing. */
export function minimalPrompt(input: MinimalPromptInput): string {
	const model = input.model?.trim();
	return `You are a coding agent working in ${input.cwd}.

You have one shell. Every command you run is a subprocess with a timeout you choose, and its output
comes back to you. You may write files, read files, and run programs.

Tools: shell (run commands), read (open a file), write (create or replace a file), edit (change part of
a file). Nothing else is provided; if a task needs something, write it with the shell.

How a task ends: the task text says which file your answer goes into. Write that file. Then stop.

The conversation is yours to manage. Earlier output stays in the transcript unless you remove it; if it
is large and no longer relevant, removing it is allowed and is often correct.

Your token budget and spend so far are shown to you. You may stop early if the task is done, and you
should stop rather than repeat work you have already done.

If something is impossible with the tools above, say so plainly and stop; do not pretend to have done
it.${model ? `\n\nModel: ${model}.` : ""}`;
}

/** The word count, exported so the test and any audit agree on the definition. */
export function wordCount(text: string): number {
	return text.split(/\s+/).filter(Boolean).length;
}

/** Words that make a prompt a doctrine rather than a runtime description. */
export const DOCTRINE_MARKERS: readonly string[] = [
	"plan",
	"planning",
	"outline",
	"roadmap",
	"break down",
	"break it down",
	"method",
	"discipline",
	"persona",
	"you are a senior",
	"you are an expert",
	"act as",
	"always",
	"never must",
];

/** True when the text reads as doctrine rather than a description of the runtime. */
export function readsAsDoctrine(text: string): boolean {
	const lower = text.toLowerCase();
	return DOCTRINE_MARKERS.some((m) => lower.includes(m));
}
