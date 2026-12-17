/**
 * Founder cell start command (8gi-ops#95): `bun run packages/daemon/cell.ts`.
 * The image runs it when CELL_MODE=founder (scripts/board-vessel/entrypoint.sh).
 *
 * Reads the cell env, points the daemon at one tenant (data on the volume, the
 * cell's model, no board, no Telegram), then starts the existing daemon. The
 * daemon is imported only after the env is set, because its modules read the
 * data dir and port at import time. Bad env refuses to start: no cell runs
 * uncapped or for the wrong tenant.
 */

import { applyCellEnv, FOUNDER_MODE, readCellConfig } from "./cell-mode";

if (import.meta.main) {
	let cell: ReturnType<typeof readCellConfig>;
	try {
		process.env.CELL_MODE ||= FOUNDER_MODE;
		cell = readCellConfig(process.env);
		if (!cell) throw new Error("CELL_MODE is unset");
		applyCellEnv(cell, process.env);
	} catch (err) {
		console.error(`[cell] refusing to start: ${err instanceof Error ? err.message : String(err)}`);
		process.exit(1);
	}
	const { main } = await import("./index");
	main({ cell }).catch((err) => {
		console.error(`[cell] fatal: ${err instanceof Error ? err.message : String(err)}`);
		process.exit(1);
	});
}
