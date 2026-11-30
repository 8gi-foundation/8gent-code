/**
 * Keep the terminal's OSC 7577 token out of every child process.
 *
 * The terminal sets OSC7577_TOKEN in the environment of the programs it launches, so
 * that a program can prove a resume report is genuine. A child that inherited the
 * token could register a resume command of its own - and, if it runs with fewer
 * rights, one that later runs with the user's full rights.
 *
 * So the token is taken out of THIS process's environment at startup, before any child
 * can be spawned. One place, every child: the same reason lib/strip-bun-be-bun.ts runs
 * first for BUN_BE_BUN.
 *
 * The token is kept in memory for the reporter (lib/program-resume.ts) and nowhere else.
 */

import { takeProgramResumeToken } from "../../../../packages/program-resume/index.js";

/** The token, if the terminal advertised OSC 7577 support. Undefined otherwise. */
export const programResumeToken: string | undefined = takeProgramResumeToken(process.env);
