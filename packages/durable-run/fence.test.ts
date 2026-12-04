/**
 * The fence's properties. Every one is the two-runner case, because one runner cannot fail here.
 *
 * Armin's bar: not "does it work alone" but "what happens when two think they own the run".
 */
import { describe, expect, test } from "bun:test";
import { acquire, fencedWrite, isCurrent, release, renew, type Lease, type LeaseStore } from "./fence";

/** An in-memory store with the same read/write shape the SQLite-backed one has. */
function store(initial: Lease | null = null): LeaseStore & { peek: () => Lease | null } {
	let row = initial;
	return {
		read: () => row,
		write: (l) => {
			row = l;
		},
		peek: () => row,
	};
}

const T0 = 1_000_000;
const now = (t: number) => () => t;

describe("acquiring", () => {
	test("the first runner takes the lease at epoch 1", () => {
		const s = store();
		const r = acquire(s, "alice", { now: now(T0) });
		expect(r).toEqual({ ok: true, epoch: 1 });
		expect(s.peek()).toEqual({ epoch: 1, holder: "alice", expiresAt: T0 + 60_000 });
	});

	// The rule that makes it a fence rather than a note.
	test("a second LIVE runner is refused, and told who holds it", () => {
		const s = store();
		acquire(s, "alice", { now: now(T0) });
		const r = acquire(s, "bob", { now: now(T0 + 1000) });
		expect(r.ok).toBe(false);
		if (!r.ok) {
			expect(r.reason).toBe("held");
			expect(r.current?.holder).toBe("alice");
		}
	});

	test("the SAME runner re-acquiring bumps the epoch - a resume is a new term", () => {
		const s = store();
		expect(acquire(s, "alice", { now: now(T0) })).toEqual({ ok: true, epoch: 1 });
		expect(acquire(s, "alice", { now: now(T0 + 10) })).toEqual({ ok: true, epoch: 2 });
	});

	// A crashed runner must not wedge a run forever.
	test("an EXPIRED lease can be taken, and taking it fences the old holder", () => {
		const s = store();
		const first = acquire(s, "alice", { now: now(T0), ttlMs: 1000 });
		expect(first.ok).toBe(true);
		const aliceEpoch = first.ok ? first.epoch : 0;

		const second = acquire(s, "bob", { now: now(T0 + 1001) });
		expect(second).toEqual({ ok: true, epoch: aliceEpoch + 1 });
		// Alice still believes she holds it. She does not.
		expect(isCurrent(s, aliceEpoch)).toBe(false);
	});

	test("the boundary: a lease expiring exactly now is still held", () => {
		const s = store();
		acquire(s, "alice", { now: now(T0), ttlMs: 1000 });
		expect(acquire(s, "bob", { now: now(T0 + 1000) }).ok).toBe(false);
		expect(acquire(s, "bob", { now: now(T0 + 1001) }).ok).toBe(true);
	});
});

describe("renewing", () => {
	test("the holder renews and keeps the epoch", () => {
		const s = store();
		const a = acquire(s, "alice", { now: now(T0) });
		expect(a.ok).toBe(true);
		const epoch = a.ok ? a.epoch : 0;
		expect(renew(s, "alice", epoch, { now: now(T0 + 500) })).toEqual({ ok: true, epoch });
		expect(s.peek()?.expiresAt).toBe(T0 + 500 + 60_000);
	});

	test("renewing with a stale epoch is refused, not silently upgraded", () => {
		const s = store();
		const a = acquire(s, "alice", { now: now(T0), ttlMs: 1 });
		const epoch = a.ok ? a.epoch : 0;
		acquire(s, "bob", { now: now(T0 + 2) }); // bob takes over
		const r = renew(s, "alice", epoch, { now: now(T0 + 3) });
		expect(r.ok).toBe(false);
		if (!r.ok) expect(r.current?.holder).toBe("bob");
	});

	test("renewing when there is no lease at all says so", () => {
		const s = store();
		const r = renew(s, "alice", 1, { now: now(T0) });
		expect(r.ok).toBe(false);
		if (!r.ok) expect(r.reason).toBe("none");
	});
});

describe("writing under a fence", () => {
	// The behaviour a convention cannot give: the write itself is refused.
	test("a write under the current epoch happens, and returns the value", () => {
		const s = store();
		const a = acquire(s, "alice", { now: now(T0) });
		const epoch = a.ok ? a.epoch : 0;
		let wrote = false;
		const r = fencedWrite(s, epoch, () => {
			wrote = true;
			return "done";
		});
		expect(r).toEqual({ ok: true, value: "done" });
		expect(wrote).toBe(true);
	});

	test("a write under a SUPERSEDED epoch is refused and does not run", () => {
		const s = store();
		const a = acquire(s, "alice", { now: now(T0), ttlMs: 1 });
		const aliceEpoch = a.ok ? a.epoch : 0;
		acquire(s, "bob", { now: now(T0 + 2) }); // bob takes over

		let wrote = false;
		const r = fencedWrite(s, aliceEpoch, () => {
			wrote = true;
		});
		expect(r.ok).toBe(false);
		if (!r.ok) {
			expect(r.reason).toBe("fenced");
			expect(r.current?.holder).toBe("bob");
		}
		// The point of a fence: the effect did not happen.
		expect(wrote).toBe(false);
	});

	// "Nobody owns it, so anyone may write" is the assumption that makes two writers.
	test("a write with NO lease in force is refused", () => {
		const s = store();
		const r = fencedWrite(s, 1, () => "should not happen");
		expect(r.ok).toBe(false);
		if (!r.ok) expect(r.reason).toBe("none");
	});
});

describe("releasing", () => {
	test("the holder releases, and the lease is immediately available", () => {
		const s = store();
		const a = acquire(s, "alice", { now: now(T0) });
		const epoch = a.ok ? a.epoch : 0;
		release(s, "alice", epoch);
		expect(s.peek()?.expiresAt).toBe(0);
		expect(acquire(s, "bob", { now: now(T0 + 1) }).ok).toBe(true);
	});

	test("releasing someone else's lease is a no-op, not a takeover", () => {
		const s = store();
		acquire(s, "alice", { now: now(T0) });
		release(s, "bob", 1);
		expect(s.peek()?.holder).toBe("alice");
		expect(s.peek()?.expiresAt).toBe(T0 + 60_000);
	});
});
