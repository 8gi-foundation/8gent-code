/**
 * 8gent Code - Sandbox Executor
 *
 * Layered sandboxing inspired by Unikraft micro-VMs
 * (https://github.com/unikraft/unikraft) — sub-50ms boot pattern
 * abstracted into four isolation layers. Auto-detects best available.
 *
 * Layers (weakest -> strongest):
 *   process  — Bun.spawn, stripped env, timeout kill
 *   tempdir  — process + isolated temp dir, destroyed after run
 *   seatbelt — macOS sandbox-exec, kernel-enforced deny-by-default profile
 *              built from the tool's capability manifest (#2756 step 2)
 *   docker   — docker run --rm --network none, memory + CPU limits
 *   microvm  — reserved for future Unikraft/Firecracker integration
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { killProcessTree, shellInvocation } from "../core/shell";
import { systemProgram } from "../core/system-program";
import type { IsolationLevel, SandboxOptions, SandboxResult } from "./sandbox-types.js";
import {
	buildSeatbeltProfile,
	isSeatbeltAvailable,
	seatbeltBinary,
	sessionScratchDir,
} from "./seatbelt.js";

// Re-export types for convenience
export type {
	IsolationLevel,
	SandboxOptions,
	SandboxResult,
} from "./sandbox-types.js";

/**
 * The image the docker boundary runs, pinned by digest.
 *
 * A tag is mutable, so `oven/bun:latest` decides what executes untrusted code
 * and the boundary can change underneath a caller with no diff in this repo.
 * The digest is the image's identity: it names one manifest, and that manifest
 * names one set of layers.
 *
 * **Updating it.** A pinned digest is its own outage when it goes stale, so
 * this is not a one-off:
 *
 * ```
 * docker buildx imagetools inspect oven/bun:latest --format '{{ .Manifest.Digest }}'
 * ```
 *
 * Take the digest it prints, put it here, and say in the commit message which
 * upstream tag it came from and what changed in it. The digest and the tag
 * together are the record; the tag alone is not.
 */
export const SANDBOX_IMAGE =
	"oven/bun@sha256:3f23864d3e8c923975c61971cabe67ee3d5a728f1e25a559256b95af719a3478";

// ============================================
// Detection
// ============================================

/**
 * Write the sandbox's environment to a file the docker client reads.
 *
 * The file is the only place the values live: they never reach the command
 * line, so they are not in the host process list. It is mode 600, in a
 * directory of its own, and the caller removes it.
 */
function writeEnvFile(env: Record<string, string>): string | null {
	const entries = Object.entries(env ?? {});
	if (entries.length === 0) return null;
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "8gent-env-"));
	const file = path.join(dir, "env");
	fs.writeFileSync(file, entries.map(([k, v]) => `${k}=${v}`).join("\n") + "\n", { mode: 0o600 });
	return file;
}

/** Remove the environment file and the directory it sits in. */
function removeEnvFile(file: string | null): void {
	if (!file) return;
	try {
		fs.rmSync(path.dirname(file), { recursive: true, force: true });
	} catch {
		// best-effort cleanup
	}
}

/** Minimal safe env — strip everything, keep only shell essentials */
function safeEnv(extra: Record<string, string> = {}): Record<string, string> {
	return {
		PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
		HOME: process.env.HOME ?? os.homedir(),
		TMPDIR: os.tmpdir(),
		...extra,
	};
}

/** Check if a binary is available on PATH */
async function hasBinary(bin: string): Promise<boolean> {
	try {
		const proc = Bun.spawn(["which", bin], {
			stdout: "pipe",
			stderr: "pipe",
			env: safeEnv(),
		});
		await proc.exited;
		return proc.exitCode === 0;
	} catch {
		return false;
	}
}

/**
 * Detect the best available isolation level on this machine.
 * On macOS the seatbelt layer wins: it is kernel-enforced, path-scoped,
 * and needs no daemon. Elsewhere prefers docker, then tempdir.
 */
export async function detectBestIsolation(): Promise<IsolationLevel> {
	if (isSeatbeltAvailable()) return "seatbelt";
	if (await hasBinary("docker")) {
		// Verify docker daemon is actually running (not just installed)
		try {
			const proc = Bun.spawn(["docker", "info"], {
				stdout: "pipe",
				stderr: "pipe",
				env: safeEnv(),
			});
			await proc.exited;
			if (proc.exitCode === 0) return "docker";
		} catch {
			// docker installed but daemon not running — fall through
		}
	}
	// tempdir is always available — it's just process + tmp cleanup
	return "tempdir";
}

// ============================================
// Execution layers
// ============================================

/** Layer 1+2: process + temp dir isolation */
async function runInTempdir(
	command: string,
	opts: Required<Pick<SandboxOptions, "timeout" | "allowNetwork" | "env">>,
	workDir?: string,
): Promise<SandboxResult> {
	const useTmp = !workDir;
	const tmpDir = useTmp ? fs.mkdtempSync(path.join(os.tmpdir(), "8gent-sandbox-")) : workDir!;

	const start = Date.now();
	let timedOut = false;
	let stdout = "";
	let stderr = "";
	let exitCode = 1;

	try {
		const sh = shellInvocation(command);
		const proc = Bun.spawn([sh.file, ...sh.args], {
			cwd: tmpDir,
			stdout: "pipe",
			stderr: "pipe",
			env: safeEnv(opts.env),
			windowsHide: true,
			windowsVerbatimArguments: sh.windowsVerbatimArguments,
		});

		const timer = setTimeout(() => {
			timedOut = true;
			killProcessTree(proc.pid, "SIGTERM");
		}, opts.timeout);

		const [out, err] = await Promise.all([
			new Response(proc.stdout).text(),
			new Response(proc.stderr).text(),
		]);
		await proc.exited;
		clearTimeout(timer);

		stdout = out;
		stderr = err;
		exitCode = timedOut ? 124 : (proc.exitCode ?? 1);
	} finally {
		if (useTmp) {
			try {
				fs.rmSync(tmpDir, { recursive: true, force: true });
			} catch {
				// best-effort cleanup
			}
		}
	}

	return {
		stdout,
		stderr,
		exitCode,
		timedOut,
		isolation: workDir ? "process" : "tempdir",
		durationMs: Date.now() - start,
	};
}

/** Layer 3 (macOS): kernel-enforced seatbelt via sandbox-exec */
async function runInSeatbelt(
	command: string,
	opts: Required<Pick<SandboxOptions, "timeout" | "allowNetwork" | "env">> &
		Pick<SandboxOptions, "readPaths" | "writePaths">,
	workDir?: string,
): Promise<SandboxResult> {
	const useTmp = !workDir;
	const runDir = useTmp ? fs.mkdtempSync(path.join(os.tmpdir(), "8gent-seatbelt-")) : workDir!;
	// mkdtemp can hand back a symlinked path (/var -> /private/var); the
	// kernel matches the real path, so the profile must use it too.
	const realRunDir = fs.realpathSync(runDir);

	const profile = buildSeatbeltProfile({
		workDir: realRunDir,
		readPaths: opts.readPaths,
		writePaths: opts.writePaths,
		allowNetwork: opts.allowNetwork,
	});

	const start = Date.now();
	let timedOut = false;
	let stdout = "";
	let stderr = "";
	let exitCode = 1;

	try {
		const proc = Bun.spawn([seatbeltBinary(), "-p", profile, systemProgram("sh"), "-c", command], {
			cwd: realRunDir,
			stdout: "pipe",
			stderr: "pipe",
			// HOME and TMPDIR point INSIDE the sandbox so tools that expand
			// them stay within the kernel-allowed surface.
			env: safeEnv({ ...opts.env, HOME: realRunDir, TMPDIR: realRunDir }),
		});

		const timer = setTimeout(() => {
			timedOut = true;
			proc.kill();
		}, opts.timeout);

		const [out, err] = await Promise.all([
			new Response(proc.stdout).text(),
			new Response(proc.stderr).text(),
		]);
		await proc.exited;
		clearTimeout(timer);

		stdout = out;
		stderr = err;
		exitCode = timedOut ? 124 : (proc.exitCode ?? 1);
	} finally {
		if (useTmp) {
			try {
				fs.rmSync(runDir, { recursive: true, force: true });
			} catch {
				// best-effort cleanup
			}
		}
	}

	return {
		stdout,
		stderr,
		exitCode,
		timedOut,
		isolation: "seatbelt",
		durationMs: Date.now() - start,
	};
}

/** Layer 3: Docker container isolation */
/**
 * The `docker run` arguments for a sandboxed command.
 *
 * Exported because the three things this decides - the image, the mounts, and
 * where the environment goes - are properties of the boundary that a test can
 * read without a daemon. The arguments are the boundary.
 */
export function buildDockerArgs(
	command: string,
	opts: {
		allowNetwork: boolean;
		env: Record<string, string>;
		readPaths?: string[];
	},
	tmpDir: string,
	envFile: string | null,
): string[] {
	const networkFlag = opts.allowNetwork ? [] : ["--network", "none"];

	// The caller's source tree, mounted read-only, at the same path it has on
	// the host: a caller that needs a test file living elsewhere in the tree
	// cannot express it otherwise, and the failure reads as a scoring failure
	// rather than a mount failure.
	const readMounts = (opts.readPaths ?? []).flatMap((p) => ["-v", `${p}:${p}:ro`]);

	// Secrets do not go on the command line. `-e KEY=VALUE` puts the value in
	// the host process list, where it stays for the life of the container and
	// anything that can read the process table can read it. `--env-file` is
	// read by the docker client, so the value never reaches argv.
	const envFlags = envFile ? ["--env-file", envFile] : [];

	return [
		"docker",
		"run",
		"--rm",
		...networkFlag,
		"--memory",
		"512m",
		"--cpus",
		"1",
		"--read-only",
		"--tmpfs",
		"/tmp",
		"-v",
		`${tmpDir}:/work`,
		...readMounts,
		"-w",
		"/work",
		...envFlags,
		SANDBOX_IMAGE,
		"sh",
		"-c",
		command,
	];
}

async function runInDocker(
	command: string,
	opts: Required<Pick<SandboxOptions, "timeout" | "allowNetwork" | "env">> &
		Pick<SandboxOptions, "readPaths">,
	workDir?: string,
): Promise<SandboxResult> {
	const useTmp = !workDir;
	const tmpDir = useTmp ? fs.mkdtempSync(path.join(os.tmpdir(), "8gent-docker-")) : workDir!;

	const start = Date.now();
	let timedOut = false;

	const envFile = writeEnvFile(opts.env);

	const dockerArgs = buildDockerArgs(
		command,
		{ allowNetwork: opts.allowNetwork, env: opts.env, readPaths: opts.readPaths },
		tmpDir,
		envFile,
	);

	let stdout = "";
	let stderr = "";
	let exitCode = 1;

	try {
		const proc = Bun.spawn(dockerArgs, {
			stdout: "pipe",
			stderr: "pipe",
			env: safeEnv(),
		});

		const timer = setTimeout(() => {
			timedOut = true;
			proc.kill();
		}, opts.timeout);

		const [out, err] = await Promise.all([
			new Response(proc.stdout).text(),
			new Response(proc.stderr).text(),
		]);
		await proc.exited;
		clearTimeout(timer);

		stdout = out;
		stderr = err;
		exitCode = timedOut ? 124 : (proc.exitCode ?? 1);
	} finally {
		removeEnvFile(envFile);
		if (useTmp) {
			try {
				fs.rmSync(tmpDir, { recursive: true, force: true });
			} catch {
				// best-effort cleanup
			}
		}
	}

	return {
		stdout,
		stderr,
		exitCode,
		timedOut,
		isolation: "docker",
		durationMs: Date.now() - start,
	};
}

// ============================================
// Public API
// ============================================

/**
 * Run a shell command in the best available sandbox.
 *
 * @example
 * const result = await runSandboxed("node -e 'console.log(1+1)'");
 * console.log(result.stdout); // "2\n"
 */
export async function runSandboxed(
	command: string,
	opts: SandboxOptions = {},
): Promise<SandboxResult> {
	const timeout = opts.timeout ?? 30_000;
	const allowNetwork = opts.allowNetwork ?? false;
	const env = opts.env ?? {};
	const isolation = opts.isolation ?? (await detectBestIsolation());

	const resolved = { timeout, allowNetwork, env };

	// Per-session scratch dir: shared across the session's runs, destroyed
	// with the session (destroySessionScratch), not after each command.
	const workDir = opts.workDir ?? (opts.sessionId ? sessionScratchDir(opts.sessionId) : undefined);

	if (isolation === "seatbelt") {
		if (isSeatbeltAvailable()) {
			return runInSeatbelt(
				command,
				{ ...resolved, readPaths: opts.readPaths, writePaths: opts.writePaths },
				workDir,
			);
		}
		// Requested but unavailable (non-macOS): fall back to tempdir.
		return runInTempdir(command, resolved, workDir);
	}

	if (isolation === "docker") {
		return runInDocker(command, { ...resolved, readPaths: opts.readPaths }, workDir);
	}

	// process = explicit process-only (no temp dir creation/cleanup)
	if (isolation === "process") {
		return runInTempdir(command, resolved, workDir ?? process.cwd());
	}

	// tempdir (default) or microvm fallback to tempdir until VMs are supported
	return runInTempdir(command, resolved, workDir);
}
