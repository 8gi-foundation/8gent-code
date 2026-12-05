/**
 * The fence: a lease with an epoch, so a runner that lost it cannot write.
 *
 * The folder is already the lease - one state file, and `preparePrivateFile` refuses a shared or
 * linked folder before anything is written. That is a convention, and Armin's bar is an invariant:
 * a process can be paused, lose its lease to another runner, and wake up believing it still holds
 * it. Without an epoch its next write silently lands, and the run now has two writers.
 *
 * Three rules, and they are the whole module:
 *
 *   1. A LEASE IS BOUGHT OR LOST, NEVER SHARED. `acquire` either returns the epoch it now holds,
 *      or refuses. There is no "acquired but read-only" middle state.
 *   2. A WRITE CARRIES THE EPOCH THAT WAS VALID WHEN THE WORK BEGAN. If the epoch moved, the work
 *      is stale by definition - the other runner has already been told it owns the run - and the
 *      write is REFUSED rather than merged. Refusing is safe; merging is how two runners interleave.
 *   3. AN EXPIRED LEASE CAN BE TAKEN. A crashed runner must not wedge the run forever, so a lease
 *      past its expiry is available, and taking it bumps the epoch, which fences the old holder.
 *
 * Stored in the same SQLite file as the transcript, because a fence in a second file is a fence that
 * can disagree with the thing it protects.
 */

export type Clock = () => number;

export type Lease = {
	/** The epoch this holder owns. Bumped every time the lease changes hands. */
	epoch: number;
	/** Who holds it. Free-form: a pid, a host, a name. */
	holder: string;
	/** When the lease stops being valid, in epoch milliseconds. */
	expiresAt: number;
};

export type LeaseStore = {
	/** One row, or nothing. */
	read(): Lease | null;
	write(lease: Lease): void;
};

export type FenceRefusal = {
	ok: false;
	reason: "held" | "stale" | "none";
	/** The lease that is actually in force, so the caller can explain what happened. */
	current: Lease | null;
};

export type FenceOk = { ok: true; epoch: number };

/**
 * Take the lease, or refuse and say who holds it.
 *
 * `ttlMs` is how long a holder is trusted without renewing. A lease whose expiry has passed is
 * available: a crashed runner must not wedge a run, and the epoch bump fences it if it comes back.
 */
export function acquire(
	store: LeaseStore,
	holder: string,
	opts: { now?: Clock; ttlMs?: number } = {},
): FenceOk | FenceRefusal {
	const now = (opts.now ?? Date.now)();
	const ttl = opts.ttlMs ?? 60_000;
	const current = store.read();

	// , not : a lease is valid UP TO AND INCLUDING its expiry instant. The half-open
	// convention (valid while now < expiresAt) hands the lease away one tick early, which is how a
	// fence grows a two-writer window at exactly the moment a paused runner wakes up.
	if (current && current.holder !== holder && current.expiresAt >= now) {
		return { ok: false, reason: "held", current };
	}

	const epoch = (current?.epoch ?? 0) + 1;
	store.write({ epoch, holder, expiresAt: now + ttl });
	return { ok: true, epoch };
}

/** Renew a lease the caller still holds. A lease lost to another holder is never silently renewed. */
export function renew(
	store: LeaseStore,
	holder: string,
	epoch: number,
	opts: { now?: Clock; ttlMs?: number } = {},
): FenceOk | FenceRefusal {
	const now = (opts.now ?? Date.now)();
	const current = store.read();
	if (!current) return { ok: false, reason: "none", current: null };
	if (current.epoch !== epoch || current.holder !== holder) {
		return { ok: false, reason: "stale", current };
	}
	store.write({ ...current, expiresAt: now + (opts.ttlMs ?? 60_000) });
	return { ok: true, epoch };
}

/**
 * Is this epoch still the one in force? The check every write makes.
 *
 * Deliberately strict about `current === null`: no lease means no right to write. A run with no
 * lease at all is a run nobody owns, and "nobody owns it so anyone may write" is precisely the
 * assumption that produces two writers.
 */
export function isCurrent(store: LeaseStore, epoch: number): boolean {
	const current = store.read();
	return current !== null && current.epoch === epoch;
}

export type WriteRefusal = { ok: false; reason: "fenced" | "none"; current: Lease | null };

/**
 * Run a write only if the epoch is still current. The write itself is the caller's; this decides
 * whether it may happen at all.
 */
export function fencedWrite<T>(store: LeaseStore, epoch: number, write: () => T): { ok: true; value: T } | WriteRefusal {
	const current = store.read();
	if (!current) return { ok: false, reason: "none", current: null };
	if (current.epoch !== epoch) return { ok: false, reason: "fenced", current };
	return { ok: true, value: write() };
}

/** Release the lease, if this holder still owns it. Releasing someone else's lease is a no-op. */
export function release(store: LeaseStore, holder: string, epoch: number): void {
	const current = store.read();
	if (current && current.epoch === epoch && current.holder === holder) {
		store.write({ ...current, expiresAt: 0 });
	}
}
