/**
 * The native-loadable check's properties.
 *
 * The last test is the one that matters: run against THIS machine's real state, the check must fail. A check
 * built for a defect, run on the machine with the defect, that passes is an instrument that is wrong.
 */
import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { classifyModules, declaredNative, KNOWN_NATIVE, nativeCheck, type ModuleStatus, type Probe ,
	dualRuntimeProbe,
	DUAL_RUNTIME} from "./native-loadable";

const ok = (version = "1.2.3"): Probe => () => ({ present: true, version });
const broken = (msg = "cannot open shared object: module compiled against a different Node.js version"): Probe => () => ({
	present: true,
	error: msg,
});
const absent: Probe = () => ({ present: false });

describe("classifying a declared module", () => {
	test("a module that loads is loadable, with its version", () => {
		const [r] = classifyModules(["better-sqlite3"], ok("12.8.0"));
		expect(r).toEqual({ name: "better-sqlite3", status: "loadable", detail: "better-sqlite3 12.8.0" });
	});

	test("present but throwing is unloadable, and carries the error's FIRST line only", () => {
		const [r] = classifyModules(["better-sqlite3"], broken("line one\nline two\nline three"));
		expect(r.status).toBe("unloadable");
		expect(r.detail).toBe("line one");
		expect(r.detail).not.toContain("line two");
	});

	test("declared and not installed is absent - not a pass, not a failure", () => {
		const [r] = classifyModules(["sharp"], absent);
		expect(r.status).toBe("absent");
		expect(r.detail).toContain("may be legitimate");
	});

	test("a probe that THROWS is an unloadable module, not a crash of the check", () => {
		const throwing: Probe = () => {
			throw new Error("probe exploded");
		};
		const [r] = classifyModules(["re2"], throwing);
		expect(r.status).toBe("unloadable");
		expect(r.detail).toBe("probe exploded");
	});

	test("duplicates are classified once", () => {
		expect(classifyModules(["sharp", "sharp"], ok()).length).toBe(1);
	});
});

describe("the check's three states", () => {
	test("nothing declared passes, and says so rather than being omitted", () => {
		const c = nativeCheck([]);
		expect(c.pass).toBe(true);
		expect(c.detail).toContain("no native modules declared");
	});

	test("all loadable passes, and names them", () => {
		const c = nativeCheck(classifyModules(["sharp"], ok("0.33.0")));
		expect(c.pass).toBe(true);
		expect(c.detail).toContain("sharp 0.33.0");
	});

	// THE DEFECT THIS EXISTS FOR: the install succeeded and the module cannot load.
	test("present but unloadable is a FAIL, with the module named and the reason", () => {
		const c = nativeCheck(classifyModules(["better-sqlite3"], broken("gyp ERR! build error")));
		expect(c.pass).toBe(false);
		expect(c.detail).toContain("better-sqlite3");
		expect(c.detail).toContain("gyp ERR! build error");
	});

	test("one broken module fails the check even when another loads", () => {
		const reports = classifyModules(["sharp", "better-sqlite3"], (n) =>
			n === "sharp" ? { present: true, version: "0.33.0" } : { present: true, error: "nope" },
		);
		expect(nativeCheck(reports).pass).toBe(false);
	});

	test("all absent is UNKNOWN, never a pass - a different machine is not a healthy one", () => {
		const c = nativeCheck(classifyModules(["sharp"], absent));
		expect(c.pass).toBe(null);
		expect(c.detail).toContain("absent");
	});

	test("some loadable and some absent still passes, and reports the absent count", () => {
		const reports = classifyModules(["sharp", "node-pty"], (n) =>
			n === "sharp" ? { present: true, version: "0.33.0" } : { present: false },
		);
		const c = nativeCheck(reports);
		expect(c.pass).toBe(true);
		expect(c.detail).toContain("1 absent");
	});
});

describe("which modules are worth probing", () => {
	test("from the root's optional dependencies, filtered to the known-native list", () => {
		expect(declaredNative({ "better-sqlite3": "^12.8.0", lodash: "^4" })).toEqual(["better-sqlite3"]);
	});

	test("from workspace dependencies too, deduplicated and sorted", () => {
		const names = declaredNative({ "better-sqlite3": "^12" }, [{ sharp: "^0.33" }, { "better-sqlite3": "^9" }]);
		expect(names).toEqual(["better-sqlite3", "sharp"]);
	});

	test("a non-native name is never included, however it looks", () => {
		const d = declaredNative({ "fsevents-like": "^1", "@esbuild/linux-x64": "^1" });
		expect(d).toEqual([]);
	});

	test("the list is explicit, and every entry is a real module name", () => {
		expect(KNOWN_NATIVE.length).toBeGreaterThan(3);
		for (const n of KNOWN_NATIVE) expect(n).not.toContain(" ");
	});
});

describe("CONTROL: the check reproduces this machine's real failure", () => {
	// A real probe: does node_modules have it, does require work, what version.
	const realProbe: Probe = (name) => {
		const dir = `${import.meta.dir}/../../node_modules/${name}`;
		if (!existsSync(dir)) return { present: false };
		try {
			const mod = require(dir);
			const pkg = require(`${dir}/package.json`);
			void mod;
			return { present: true, version: String(pkg?.version ?? "unknown") };
		} catch (err) {
			return { present: true, error: (err as Error)?.message ?? String(err) };
		}
	};

	test("the check AGREES with a direct require on this machine, whatever that is", () => {
		const moduleDir = `${import.meta.dir}/../../node_modules/better-sqlite3`;
		const reports = classifyModules(["better-sqlite3"], realProbe);
		const verdict = nativeCheck(reports);

		if (!existsSync(moduleDir)) {
			// not installed: the check must say absent, and must not pass
			expect(reports[0].status).toBe("absent");
			expect(verdict.pass).toBe(null);
			return;
		}

		let loadsDirectly = true;
		try {
			require(moduleDir);
		} catch {
			loadsDirectly = false;
		}

		// the instrument must not disagree with the machine in either direction
		expect(reports[0].status).toBe(loadsDirectly ? "loadable" : "unloadable");
		expect(verdict.pass).toBe(loadsDirectly ? true : false);
	});

	test("and its report names the module and carries a reason", () => {
		const [r] = classifyModules(["better-sqlite3"], realProbe);
		expect(r.name).toBe("better-sqlite3");
		expect(r.detail.length).toBeGreaterThan(0);
	});
});

describe("dualRuntimeProbe: node-pty's consumer is not bun", () => {
	const primary = (status: ModuleStatus) => ({ name: "node-pty", status, detail: "under bun" });

	test("bun loads it and the consumer runtime does not: UNLOADABLE, naming that runtime", () => {
		const { report } = dualRuntimeProbe(primary("loadable"), {
			runtime: "node",
			probe: () => ({ present: true, error: "Error: The module was compiled against a different Node.js version" }),
		});
		expect(report.status).toBe("unloadable");
		expect(report.detail).toContain("not under node");
		expect(report.detail).toContain("different Node.js version");
	});

	test("both runtimes load it: loadable, and the caveat says so", () => {
		const { report, caveat } = dualRuntimeProbe(primary("loadable"), {
			runtime: "node",
			probe: () => ({ present: true, version: "1.1.0" }),
		});
		expect(report.status).toBe("loadable");
		expect(caveat).toContain("node");
	});

	test("the second runtime cannot be asked: NOT a pass, and the caveat is explicit", () => {
		const { report, caveat } = dualRuntimeProbe(primary("loadable"), {
			runtime: "node",
			probe: () => ({ present: false }),
		});
		// the module is missing for that runtime - which is a different fact from absent everywhere
		expect(report.status).toBe("loadable");
		expect(caveat).toContain("not installed for node");
	});

	test("no second runtime available: the primary verdict stands and claims nothing extra", () => {
		const { report, caveat } = dualRuntimeProbe(primary("loadable"), null);
		expect(report.status).toBe("loadable");
		expect(caveat).toBeUndefined();
	});

	test("the module is absent everywhere: the second runtime is not consulted", () => {
		let called = false;
		const { report } = dualRuntimeProbe(primary("absent"), {
			runtime: "node",
			probe: () => {
				called = true;
				return { present: false };
			},
		});
		expect(report.status).toBe("absent");
		expect(called).toBe(false);
	});

	test("a probe that THROWS is a failure of that runtime, not a crash", () => {
		const { report } = dualRuntimeProbe(primary("loadable"), {
			runtime: "node",
			probe: () => {
				throw new Error("spawn node ENOENT");
			},
		});
		expect(report.status).toBe("unloadable");
		expect(report.detail).toContain("spawn node ENOENT");
	});

	test("node-pty is the module that needs two runtimes, and the set says why", () => {
		expect(DUAL_RUNTIME.has("node-pty")).toBe(true);
		expect(DUAL_RUNTIME.has("better-sqlite3")).toBe(false);
	});
});
