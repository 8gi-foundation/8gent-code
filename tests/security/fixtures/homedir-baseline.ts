/**
 * Baseline for tests/security/home-resolver.test.ts: runtime files that still
 * call homedir() directly, with their call counts, as of origin/main 0611301d
 * (2026-09-28).
 *
 * These are NOT legitimate uses. Every entry is un-migrated backlog from
 * #2971 step 2 (route every call site through packages/core/home.ts
 * resolveHome()). The single legitimate direct call, packages/core/home.ts,
 * is excluded in the test itself.
 *
 * Rule: this map may only shrink. When a file is migrated, delete its entry
 * (or lower its count); the test fails on stale entries so the ratchet stays
 * tight. Adding an entry needs a reviewer to accept a new un-sandboxable path.
 */
export const HOMEDIR_BASELINE: Record<string, number> = {};
