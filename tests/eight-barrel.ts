/**
 * The real exports of the eight barrel, taken once.
 *
 * bun's mock.module is process-wide: a file that swaps "../eight" for a fake also
 * swaps what every later file in the same run sees, and the fake then reaches the
 * files that build an Agent (they get a stub with no chat()). Putting the barrel
 * back with the exports that happened to be there at that moment puts the fake
 * back instead of the real thing, so the copy has to be taken before any file
 * mocks the barrel: every file that mocks it takes its copy from here (#294).
 *
 * Import this before calling mock.module on the barrel.
 */
export const realEightBarrel: Record<string, unknown> = {
	...((await import("../packages/eight")) as Record<string, unknown>),
};
