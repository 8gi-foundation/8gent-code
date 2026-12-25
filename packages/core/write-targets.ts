/**
 * Which file a write tool names in its arguments. Pure, no I/O.
 *
 * In core because both the edit scope (permissions) and the gate adapter (hooks) read it.
 */

import * as path from "node:path";

/** Scoped write tools that name their file in `out`: the media and office tools. */
const OUT_ARG_TOOLS = new Set([
	"speak",
	"render_video_deck",
	"make_docx",
	"make_xlsx",
	"make_pptx",
]);

/** The argument that names the file a scoped write tool writes: `out` for the media and office tools, else `path`. */
export function scopedWriteTarget(
	toolName: string,
	args: Record<string, unknown> | undefined,
): unknown {
	return OUT_ARG_TOOLS.has(toolName) ? args?.out : args?.path;
}

/**
 * What a film_craft call writes, as the model named it (#3599): action=bed its wav,
 * action=plan its out_dir and the mp4 inside it. list and mix write nothing.
 */
export function filmCraftWriteTargets(args: Record<string, unknown>): string[] {
	const str = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : undefined);
	const dir = str(args.out_dir) ?? "video";
	if (args.action === "bed") return [str(args.out) ?? path.join(dir, "bed.wav")];
	if (args.action === "plan") return [dir, path.join(dir, str(args.out) ?? "film.mp4")];
	return [];
}
