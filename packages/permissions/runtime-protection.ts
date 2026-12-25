/**
 * What run_command may not write so that the programs 8gent starts stay the ones
 * the person installed (#82). run-command-sandbox.ts turns this into kernel rules.
 *
 * One allowed command that replaced `bun`, `node` or the `8gent` launcher, or put a
 * file of that name earlier on PATH, would run its own code outside the sandbox at
 * the next start. `git` and `gh` are started by 8gent itself, so they count too.
 *
 * PATH directories stay writable, because `npm install -g`, `pip` and `brew` put
 * programs there. Only the names below are refused in them. Everything is worked
 * out from the running process and PATH, per command, so an upgrade the person
 * makes in their own terminal is followed.
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

/** Programs 8gent is started by, or starts by name. `node` runs the npm launcher. */
export const RUNTIME_NAMES = [
	"bun",
	"bunx",
	"node",
	"git",
	"gh",
	"8gent",
	"8gent-code",
	"8",
	// 8gent starts these by the system's path (core/system-program.ts). A hook's own command
	// line may still name them bare, and none is something to install here.
	"sh",
	"bash",
	"ps",
	"security",
] as const;

const PACKAGE_NAME = "@8gi-foundation/8gent-code";

export interface RuntimeProtection {
	/** Programs, and every symlink on the way to them: no write, replace, rename or remove. */
	files: string[];
	/** Installed 8gent packages: the whole tree. */
	dirs: string[];
	/** Folders above those: may not be renamed or removed, and stay writable inside. */
	pinned: string[];
	/** PATH folders where no entry with a RUNTIME_NAMES name may be created or changed. */
	shadowDirs: string[];
	/** PATH folders that do not exist yet: a prepared folder or link may not be put there. */
	missingDirs: string[];
}

export interface RuntimeHost {
	execPath: string;
	/** PATH values to protect. Several, because an entry may only ever be added. */
	paths: readonly (string | undefined)[];
	home: string;
	/** A folder inside the running 8gent package. */
	moduleDir: string;
}

// Read at load, before anything the session does can change process.env.PATH.
const pathAtLoad = process.env.PATH;

export function currentRuntimeHost(): RuntimeHost {
	return {
		execPath: process.execPath,
		paths: [pathAtLoad, process.env.PATH],
		home: os.homedir(),
		moduleDir: import.meta.dirname,
	};
}

/**
 * Walk a path one component at a time, as the kernel does. `links` are the symlinks met,
 * each spelled by its real folder; `folders` the real folders passed through; `real` the
 * end, or undefined when it does not exist.
 */
export function walkPath(p: string): { links: string[]; folders: string[]; real?: string } {
	const links: string[] = [];
	const folders: string[] = [];
	const root = path.parse(path.resolve(p)).root;
	let todo = path.resolve(p).slice(root.length).split(path.sep).filter(Boolean);
	let at = root;
	for (let hops = 0; todo.length > 0; ) {
		const name = todo.shift() as string;
		if (name === ".") continue;
		if (name === "..") {
			at = path.dirname(at);
			continue;
		}
		const next = path.join(at, name);
		let target: string | undefined;
		try {
			if (fs.lstatSync(next).isSymbolicLink()) target = fs.readlinkSync(next);
		} catch {
			return { links, folders };
		}
		if (target === undefined) {
			at = next;
			if (todo.length > 0) folders.push(at);
			continue;
		}
		links.push(next);
		if (++hops > 40) return { links, folders };
		if (path.isAbsolute(target)) at = path.parse(target).root;
		todo = [...target.slice(path.isAbsolute(target) ? at.length : 0).split(path.sep), ...todo];
		todo = todo.filter(Boolean);
	}
	return { links, folders, real: at };
}

/** The 8gent package a file belongs to, or undefined. */
function packageRootOf(file: string): string | undefined {
	for (let dir = path.dirname(file); ; dir = path.dirname(dir)) {
		try {
			const pkg = JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8"));
			if (pkg?.name === PACKAGE_NAME) return dir;
		} catch {}
		if (path.dirname(dir) === dir) return undefined;
	}
}

/** Installed by a package manager, as against a source checkout someone is working in. */
const isInstalled = (packageRoot: string) => packageRoot.split(path.sep).includes("node_modules");

/**
 * PATH folders to guard. Left out: relative entries; a project's node_modules/.bin, which
 * `npm install` fills and a terminal's PATH does not hold; and Bun's own temporary
 * `bun-node-*` folder, which every `bun run` fills with a `node` link.
 */
function pathFolders(paths: RuntimeHost["paths"]): string[] {
	return paths
		.flatMap((p) => (p ?? "").split(path.delimiter))
		.filter((d) => path.isAbsolute(d))
		.map((d) => path.resolve(d))
		.filter((d) => !d.endsWith(path.join("node_modules", ".bin")))
		.filter((d) => !path.basename(d).startsWith("bun-node-"));
}

export function runtimeProtection(host: RuntimeHost = currentRuntimeHost()): RuntimeProtection {
	const files = new Set<string>();
	const dirs = new Set<string>();
	const pinned = new Set<string>();
	const shadowDirs = new Set<string>();
	const missingDirs = new Set<string>();

	const follow = (p: string): string | undefined => {
		const { links, folders, real } = walkPath(p);
		for (const l of links) files.add(l);
		for (const f of folders) pinned.add(f);
		return real;
	};
	const addPackage = (file: string) => {
		const root = packageRootOf(file);
		if (!root || !isInstalled(root)) return;
		follow(root);
		dirs.add(root);
	};

	const runtime = follow(host.execPath);
	if (runtime) files.add(runtime);
	addPackage(path.join(host.moduleDir, "x"));

	const onPath = new Set(pathFolders(host.paths));
	// A daemon started by launchd or systemd has a short PATH; the person's terminal has
	// these too, and the shadow would be waiting there.
	const bunBin = path.join(host.home, ".bun", "bin");
	const usual = [
		path.join(host.home, ".local", "bin"),
		bunBin,
		"/usr/local/bin",
		...(process.platform === "darwin" ? ["/opt/homebrew/bin"] : []),
	];
	for (const dir of new Set([...onPath, ...usual])) {
		const real = follow(dir);
		shadowDirs.add(real ?? dir);
		if (!real) {
			// `bun install` must be able to make ~/.bun, so that one only when PATH names it.
			if (onPath.has(dir) || dir !== bunBin) missingDirs.add(dir);
			continue;
		}
		pinned.add(real);
		for (const name of RUNTIME_NAMES) {
			const program = follow(path.join(real, name));
			if (!program) continue;
			// `npm link` from a source checkout: the launcher there is a file being worked on.
			const root = packageRootOf(program);
			const checkout = root !== undefined && !isInstalled(root);
			if (checkout && program === path.join(root, "bin", "8gent-run.js")) continue;
			files.add(program);
			addPackage(program);
		}
	}
	return {
		files: [...files],
		dirs: [...dirs],
		pinned: [...pinned].filter((d) => d !== path.parse(d).root),
		shadowDirs: [...shadowDirs],
		missingDirs: [...missingDirs],
	};
}
