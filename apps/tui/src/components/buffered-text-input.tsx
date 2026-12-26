/**
 * 8gent Code - Burst-safe single-line text input
 *
 * Drop-in for ink-text-input's default export (same props we use), with one
 * difference: the current value and cursor live in refs that are updated
 * synchronously on every keystroke.
 *
 * Why: ink-text-input reads `value` from the render closure. Ink re-binds
 * useInput handlers only after React flushes passive effects, so when a
 * terminal burst (fast typing, a paste, tmux send-keys) delivers several
 * stdin reads before that flush, each read starts from the stale value.
 * Characters are dropped and an Enter in the burst submits the stale (often
 * empty) value, so the message needs a second Enter.
 */

import { Text, useInput } from "ink";
import React, { useRef, useState } from "react";
import { isApprovalKeyClaimed } from "../hooks/useApprovalCard.js";

export interface BufferedTextInputProps {
	value: string;
	onChange: (value: string) => void;
	onSubmit?: (value: string) => void;
	placeholder?: string;
	focus?: boolean;
	/** Render nothing of the value, only the placeholder (a key being typed). */
	mask?: boolean;
	/**
	 * What is typed now, shared with the parent. A parent that clears the line on
	 * Enter empties this too: its cleared `value` comes only with the next render,
	 * and a key read before that would be added to the text just sent.
	 */
	valueRef?: { current: string };
	/** The answer is one line (a setup question), so a break after it is an Enter. */
	oneLine?: boolean;
}

/** Draft and read together at least this long: a paste the terminal split, not keys. */
const SPLIT_PASTE_CHARS = 1000;

/**
 * A busy app reads an Enter and the keys typed after it as one text, "\rHera".
 * Returns what to add before that Enter, and what was typed after it.
 *
 * Only for a one-line answer (a setup question). In the chat the same text can be
 * a paste that begins with a line break, and nothing marks it as one, so there it
 * stays text and is never sent without an Enter. One read sends at most one line:
 * `rest` stays in the field, so a paste never sends itself line by line.
 */
export function enterThenText(
	draft: string,
	chunk: string,
): { before: string; rest: string } | null {
	if (draft.length + chunk.length >= SPLIT_PASTE_CHARS) return null;
	const m = /^([^\r\n]*)(?:\r\n|\r|\n)([^\r\n]+)[\r\n]*$/.exec(chunk);
	if (!m) return null;
	const [, before, rest] = m;
	if (before === "" && draft === "") return null;
	return { before, rest };
}

export function BufferedTextInput({
	value,
	onChange,
	onSubmit,
	placeholder = "",
	focus = true,
	mask = false,
	valueRef: shared,
	oneLine = false,
}: BufferedTextInputProps) {
	const own = useRef(value);
	const valueRef = shared ?? own;
	const cursorRef = useRef(value.length);
	// Bumped to re-render when only the cursor moves.
	const [, setTick] = useState(0);

	// The parent owns the value. A render always carries its latest state, so
	// adopt it; keystrokes between renders keep building on the ref.
	// A value that differs from the ref came from the parent (history, Tab
	// accept, clear after submit, input transform): cursor goes to the end.
	if (valueRef.current !== value) {
		valueRef.current = value;
		cursorRef.current = value.length;
	}

	useInput(
		(input, key) => {
			if (key.upArrow || key.downArrow || key.tab || (key.ctrl && input === "c")) return;
			// Y/N/E/S answer a pending approval card; they are not text (#3055).
			if (isApprovalKeyClaimed(input, key)) return;

			let current = valueRef.current;
			let cursor = Math.min(cursorRef.current, current.length);
			let text = input;

			if (key.return) {
				// Alt+Enter (meta) queues a follow-up; CommandInput owns it (#3918 D1).
				if (!key.meta) onSubmit?.(current);
				return;
			}

			const typedAhead =
				oneLine && !mask && !key.ctrl && !key.meta ? enterThenText(current, input) : null;
			if (typedAhead) {
				const { before, rest } = typedAhead;
				const answer = current.slice(0, cursor) + before + current.slice(cursor);
				valueRef.current = answer;
				cursorRef.current = answer.length;
				if (before) onChange(answer);
				onSubmit?.(answer);
				current = valueRef.current;
				cursor = Math.min(cursorRef.current, current.length);
				text = rest;
			}

			let next = current;
			let nextCursor = cursor;
			if (key.leftArrow) {
				nextCursor = Math.max(0, cursor - 1);
			} else if (key.rightArrow) {
				nextCursor = Math.min(current.length, cursor + 1);
			} else if (key.backspace || key.delete) {
				if (cursor > 0) {
					next = current.slice(0, cursor - 1) + current.slice(cursor);
					nextCursor = cursor - 1;
				}
			} else if (text && !key.ctrl && !key.meta) {
				// Ink reports Ctrl+P as input "p" with key.ctrl, and hands it to
				// every active handler. Ctrl+letter is a shortcut, never text,
				// or the app's shortcut also types its letter here (#3166).
				next = current.slice(0, cursor) + text + current.slice(cursor);
				nextCursor = cursor + text.length;
			}

			valueRef.current = next;
			cursorRef.current = nextCursor;
			if (next !== current) onChange(next);
			else setTick((n) => n + 1);
		},
		{ isActive: focus },
	);

	if (!value || mask) {
		if (!focus) return <Text dimColor>{placeholder}</Text>;
		return (
			<Text>
				<Text inverse> </Text>
				<Text dimColor>{placeholder}</Text>
			</Text>
		);
	}

	if (!focus) return <Text>{value}</Text>;

	const cursor = Math.min(cursorRef.current, value.length);
	return (
		<Text>
			{value.slice(0, cursor)}
			<Text inverse>{value[cursor] ?? " "}</Text>
			{value.slice(cursor + 1)}
		</Text>
	);
}
