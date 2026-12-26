import { type RefObject, type SetStateAction, useCallback, useRef, useState } from "react";

/**
 * State with its newest value in `now.current`, before the next drawing. Two keys can arrive
 * before a screen is drawn again; the second one must see what the first one did.
 */
export function useLive<T>(
	initial: T | (() => T),
): [T, (next: SetStateAction<T>) => void, RefObject<T>] {
	const [value, draw] = useState(initial);
	const now = useRef(value);
	const set = useCallback((next: SetStateAction<T>) => {
		now.current = typeof next === "function" ? (next as (prev: T) => T)(now.current) : next;
		draw(now.current);
	}, []);
	return [value, set, now];
}
