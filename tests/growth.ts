/**
 * How much longer `run` takes on 4n characters than on n, both sizes measured in
 * the same process, best of five in turn. Linear work gives about 4, quadratic
 * about 16, on a fast or a busy machine alike, where a limit in milliseconds
 * measures the machine. Tests ask for less than GROWTH_LIMIT.
 */
export const GROWTH_LIMIT = 9;

export function growth(run: (text: string) => void, make: (n: number) => string, n: number) {
	const small = make(n);
	const big = make(4 * n);
	const best = [Number.POSITIVE_INFINITY, Number.POSITIVE_INFINITY];
	// A quadratic run shows itself in one round; do not sit through five of them.
	for (let i = 0; i < 5 && (i === 0 || best[1] < 2000); i++)
		for (const [at, text] of [small, big].entries()) {
			const t0 = performance.now();
			run(text);
			best[at] = Math.min(best[at], performance.now() - t0);
		}
	// Linear, but far too slow, also fails. The best run counts, so a pause on the machine does not.
	if (best[0] > 250) return Number.POSITIVE_INFINITY;
	// Under half a millisecond the clock's own noise would decide.
	return best[1] / Math.max(best[0], 0.5);
}
