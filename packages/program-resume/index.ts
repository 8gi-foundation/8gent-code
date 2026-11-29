/**
 * The public entrypoint of the program-resume package.
 *
 * Cross-workspace imports use a package's public entrypoint (the index.ts at the
 * package root); deep imports would bypass the package's documented API.
 */

export {
	MAX_ARGV_ELEMENTS,
	MAX_SEQUENCE_BYTES,
	PROGRAM_RESUME_TOKEN_ENV,
	formatProgramResume,
	formatProgramResumeClear,
	takeProgramResumeToken,
	withoutProgramResumeToken,
} from "./program-resume.js";
export type { ProgramResumeCommand, ProgramResumeSender } from "./program-resume.js";
