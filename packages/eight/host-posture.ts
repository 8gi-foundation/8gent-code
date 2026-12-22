/**
 * Host posture: the one privilege question a coding agent should answer about itself.
 *
 * Huntley's rule, which is not an instruction to the model but a property of the machine:
 * root-level agents belong on throwaway machines, never in production. An agent cannot be
 * told that - it has to be able to see it, and refuse.
 *
 * Why this is a real risk here and not a borrowed slogan: this estate's cross-platform parity
 * run produced 115 failures that were ONE fact - files written by a different user, so git
 * answered "detected dubious ownership". Root is how that happens at scale: everything the
 * agent writes becomes root-owned, and the next person's repository refuses to work.
 *
 * EVIDENCE vs CLAIMS - the distinction an independent review forced, and it is the whole
 * design. A marker file or a container is a property of the MACHINE: something had to be
 * provisioned for it to be true. `CI=true` and `EIGHT_THROWAWAY=1` are claims about the
 * ENVIRONMENT'S OPINION OF ITSELF: a self-hosted runner on a production box sets CI, and an
 * agent that can write its own env can grant itself the exemption. Only machine evidence
 * exempts root. A claim alone is not a pass - it is an unknown, and an unknown escalates.
 *
 * Four answers:
 *   uid 0 + machine evidence     - throwaway, said out loud with the signal that proved it;
 *   uid 0 + only a claim         - UNKNOWN: visible, escalated, never green;
 *   uid 0 + nothing              - FAIL, naming the workspace at risk;
 *   no uid at all (Windows)      - not applicable, and it says so.
 */

/**
 * Deliberately structural: this module does not import the doctor, because the doctor imports
 * this one. A shape that needs no import cannot drift in either direction.
 */
export type PostureCheck = { name: "privilege"; pass: boolean | null; detail: string };

export type Posture = {
	/** The effective uid, or null where the platform has no such notion. */
	uid: number | null;
	root: boolean;
	/** Evidence: a provisioned property of the machine. Only these exempt root. */
	machineSignals: string[];
	/** Claims: the environment's opinion of itself. Never enough on their own. */
	claimSignals: string[];
	/** True only when the machine itself says it is disposable. */
	throwaway: boolean;
};

export type PostureInput = {
	/** `process.getuid?.()` - undefined on Windows, which is why it is `number | null`. */
	uid?: number | null;
	env?: Record<string, string | undefined>;
	/** Whether a `/.8gent-throwaway` marker exists. Provisioned, so: evidence. */
	marker?: boolean;
	/** Whether `/.dockerenv` exists. A container is throwaway by construction. */
	dockerEnv?: boolean;
};

const TRUTHY = new Set(["1", "true", "yes", "on"]);

export function hostPosture(input: PostureInput = {}): Posture {
	const env = input.env ?? (typeof process !== "undefined" ? process.env : {});
	const uid =
		input.uid === undefined
			? typeof process !== "undefined" && typeof process.getuid === "function"
				? process.getuid()
				: null
			: input.uid;

	const machineSignals: string[] = [];
	if (input.marker) machineSignals.push("a /.8gent-throwaway marker");
	if (input.dockerEnv) machineSignals.push("a container (/.dockerenv)");

	const claimSignals: string[] = [];
	if (TRUTHY.has(String(env.EIGHT_THROWAWAY ?? "").toLowerCase())) claimSignals.push("EIGHT_THROWAWAY=1");
	if (TRUTHY.has(String(env.CI ?? "").toLowerCase())) claimSignals.push("CI");

	return {
		uid,
		root: uid === 0,
		machineSignals,
		claimSignals,
		// Only machine evidence exempts. This is the review's finding, and the point of the
		// module: a variable the agent can set cannot be its own permission.
		throwaway: machineSignals.length > 0,
	};
}

/** The check, in the doctor's shape. It can fail, and it can say unknown. */
export function postureCheck(posture: Posture, workspace?: string): PostureCheck {
	if (posture.uid === null) {
		return {
			name: "privilege",
			pass: true,
			detail: "no uid on this platform (Windows) - privilege is not the question here",
		};
	}
	if (!posture.root) {
		return { name: "privilege", pass: true, detail: `uid ${posture.uid}` };
	}
	if (posture.throwaway) {
		return {
			name: "privilege",
			pass: true,
			detail:
				`uid 0 in a throwaway - ${posture.machineSignals.join(", ")} (root is acceptable here, and only here); ` +
				"if the workspace is a mount from outside this container, the files still land where the next user reads them",
		};
	}
	if (posture.claimSignals.length > 0) {
		return {
			name: "privilege",
			pass: null,
			detail:
				`uid 0, and only an assertion says this host is throwaway (${posture.claimSignals.join(", ")}) - ` +
				"nothing about the machine confirms it. Treat as unattended, not exempt",
		};
	}
	const at = workspace ? ` at ${workspace}` : "";
	return {
		name: "privilege",
		pass: false,
		detail:
			`uid 0 in a workspace that is not a throwaway${at} - everything written becomes root-owned, ` +
			"and the next non-root user's git refuses with 'detected dubious ownership'",
	};
}
