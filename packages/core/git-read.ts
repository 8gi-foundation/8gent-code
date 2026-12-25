/**
 * For a git read 8gent makes by itself, outside the command sandbox, in a repository the model
 * can write to. Reading is not harmless there: git starts core.fsmonitor on `ls-files` and
 * gpg.program on `log`, and in a partial clone it fetches a missing object through whatever
 * address the repository names. With these, git starts no program and answers only from what is
 * on this computer.
 */

/** Goes before the subcommand. */
export const GIT_READ_CONFIG: readonly string[] = [
	"-c",
	"core.fsmonitor=false",
	"-c",
	"core.hooksPath=/dev/null",
	"-c",
	"log.showSignature=false",
];

/** Goes over the environment. The empty protocol list also holds a git too old for the first one. */
export const GIT_READ_ENV = {
	GIT_NO_LAZY_FETCH: "1",
	GIT_ALLOW_PROTOCOL: "",
	GIT_OPTIONAL_LOCKS: "0",
	// Its messages are matched below.
	LC_ALL: "C",
} as const;

/** True when git lacked an object and answered without it: `ls-files` still exits 0 then. */
export const gitReadIncomplete = (stderr: string | null | undefined): boolean =>
	/^error: (could not|unable to) read/im.test(stderr ?? "");
