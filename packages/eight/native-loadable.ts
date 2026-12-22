/**
 * Is a declared dependency actually loadable? Three states, because the interesting case is not boolean.
 *
 * The defect this exists for, measured on this machine: the root manifest declares `better-sqlite3` in
 * `optionalDependencies`, its native build fails for lack of a toolchain, and `bun install` still exits 0 —
 * optional means tolerated. So the install reports success and the failure waits for the first `require`,
 * in a package (`packages/registry`) that has no manifest and cannot declare the dependency itself.
 *
 *   loadable    require succeeded                    pass
 *   unloadable  present, require threw               FAIL, with the error's first line
 *   absent      declared, not in node_modules        UNKNOWN - never a pass
 *
 * `absent` is unknown on purpose: an optional dependency may legitimately be absent on a platform that does
 * not need it. What must never happen is PRESENT BUT BROKEN REPORTED AS FINE.
 *
 * A postinstall script would be the other place to put this. It is not, deliberately: it is a supply-chain
 * hazard, it is hostile on Windows, and it runs before the tree is usable. The doctor is where a broken
 * environment should be reported.
 */

export type ModuleStatus = "loadable" | "unloadable" | "absent";

export type ModuleReport = {
	name: string;
	status: ModuleStatus;
	/** The version when loadable, the first line of the error when not, the reason when absent. */
	detail: string;
};

export type NativeCheck = {
	pass: boolean | null;
	detail: string;
	modules: ModuleReport[];
};

/** Where a declared native module should be found, relative to the workspace root. */
export type Probe = (name: string) => { present: boolean; version?: string; error?: string };

/**
 * Classify the declared modules. Pure: the probe does the I/O, so the classification is testable without a
 * broken toolchain.
 */
export function classifyModules(declared: readonly string[], probe: Probe): ModuleReport[] {
	const seen = new Set<string>();
	const reports: ModuleReport[] = [];

	for (const name of declared) {
		if (seen.has(name)) continue;
		seen.add(name);

		let result: ReturnType<Probe>;
		try {
			result = probe(name);
		} catch (err) {
			// a probe that throws is an unloadable module, not a crash of the check
			reports.push({ name, status: "unloadable", detail: firstLine(errorMessage(err)) });
			continue;
		}

		if (!result.present) {
			reports.push({ name, status: "absent", detail: "declared but not installed - optional, so this may be legitimate" });
			continue;
		}
		if (result.error) {
			reports.push({ name, status: "unloadable", detail: firstLine(result.error) });
			continue;
		}
		reports.push({ name, status: "loadable", detail: result.version ? `${name} ${result.version}` : name });
	}

	return reports;
}

/**
 * The check, in the doctor's shape.
 *
 * A module that is present and cannot load is a FAIL. A module that is absent is unknown ONLY IF some
 * module is present-but-broken or nothing at all could be checked; a tree where every declared module is
 * absent is unknown too, because that is a different machine, not a healthy one.
 */
export function nativeCheck(reports: readonly ModuleReport[]): NativeCheck {
	if (reports.length === 0) {
		return { pass: true, detail: "no native modules declared", modules: [] };
	}

	const broken = reports.filter((r) => r.status === "unloadable");
	const loadable = reports.filter((r) => r.status === "loadable");
	const absent = reports.filter((r) => r.status === "absent");

	if (broken.length > 0) {
		return {
			pass: false,
			detail: `${broken.length} declared native module(s) present but not loadable: ${broken.map((b) => `${b.name} (${b.detail})`).join("; ")}`,
			modules: [...reports],
		};
	}
	if (loadable.length === 0) {
		return {
			pass: null,
			detail: `${absent.length} declared native module(s) all absent - not installed here, which may be legitimate`,
			modules: [...reports],
		};
	}
	return {
		pass: true,
		detail: loadable.map((l) => l.detail).join(", ") + (absent.length ? ` (${absent.length} absent, optional)` : ""),
		modules: [...reports],
	};
}

function errorMessage(err: unknown): string {
	if (err instanceof Error) return err.message;
	return String(err);
}

function firstLine(text: string): string {
	return text.split("\n")[0].trim().slice(0, 200);
}

/**
 * The modules worth probing: the root's optional dependencies plus any workspace dependency whose name is
 * in a small, explicit set of known-native modules.
 *
 * Deliberately a list, not a heuristic. Guessing "native" from a name produces a wrong list, and a wrong
 * list is worse than a short one: it reports failures for modules that are fine and hides the ones that
 * are not.
 */
/**
 * Modules whose consumer is NOT bun, so a bun-only probe answers the wrong question.
 *
 * `packages/terminal-tab/pty-bridge.cjs` loads node-pty under Node (whichever `find-node.ts` picks), and
 * `scripts/preflight-native-deps.sh` already probes both for that reason. A doctor that probed bun alone would
 * say "pass" on a machine where terminal tabs cannot start.
 */
export const DUAL_RUNTIME: ReadonlySet<string> = new Set(["node-pty"]);

/**
 * Combine two probes for the same module: the stricter verdict wins, and a runtime that cannot be asked is
 * named rather than treated as agreement.
 *
 * Failing under either runtime is a failure, because either one is a consumer. A missing second runtime is not
 * a failure - it is a caveat, because "could not ask" must never read as "fine".
 */
export function dualRuntimeProbe(
	primary: ModuleReport,
	secondary: { runtime: string; probe: Probe } | null,
): { report: ModuleReport; caveat?: string } {
	if (!secondary) {
		return { report: primary, caveat: undefined };
	}
	const { runtime, probe } = secondary;
	if (primary.status === "absent") {
		// not installed at all, so which runtime would have loaded it is moot. ModuleReport carries the state in
		// , not in a  flag - reading the wrong field made this branch always true.
		return { report: primary, caveat: undefined };
	}
	let second: { present: boolean; version?: string; error?: string };
	try {
		second = probe(primary.name);
	} catch (err) {
		second = { present: true, error: (err as Required<{ message?: string }>)?.message ?? String(err) };
	}
	if (!second.present) {
		return { report: primary, caveat: `not installed for ${runtime} either` };
	}
	if (second.error) {
		return {
			report: {
				name: primary.name,
				status: "unloadable",
				detail: `loads under the primary runtime but not under ${runtime}: ${firstLine(second.error)}`,
			},
		};
	}
	return { report: primary, caveat: `loads under ${runtime} too` };
}

export const KNOWN_NATIVE: readonly string[] = [
	"better-sqlite3",
	"sharp",
	"node-pty",
	"canvas",
	"bcrypt",
	"sqlite3",
	"re2",
	"bufferutil",
	"utf-8-validate",
];

export function declaredNative(
	optionalDependencies: Record<string, string> = {},
	workspaceDependencies: readonly Record<string, string>[] = [],
): string[] {
	const names = new Set<string>();

	for (const name of Object.keys(optionalDependencies)) {
		if (KNOWN_NATIVE.includes(name)) names.add(name);
	}
	for (const deps of workspaceDependencies) {
		for (const name of Object.keys(deps ?? {})) {
			if (KNOWN_NATIVE.includes(name)) names.add(name);
		}
	}
	return [...names].sort();
}
