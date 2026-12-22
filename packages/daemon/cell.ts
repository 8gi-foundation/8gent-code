/**
 * Founder cell start command (8gi-ops#95): `bun run packages/daemon/cell.ts`.
 * The image runs it when CELL_MODE=founder (scripts/board-vessel/entrypoint.sh).
 *
 * Reads the cell env, points the daemon at one tenant (data on the volume, the
 * cell's model, no board, no Telegram), then starts the existing daemon. The
 * daemon is imported only after the env is set, because its modules read the
 * data dir and port at import time. Bad env refuses to start: no cell runs
 * uncapped or for the wrong tenant. Nor without the run_command OS sandbox,
 * the only thing that keeps a shell off the daily cap ledger.
 */

import { type CellConfig, FOUNDER_MODE, bootCell } from "./cell-mode";

if (import.meta.main) {
	let cell: CellConfig;
	try {
		process.env.CELL_MODE ||= FOUNDER_MODE;
		// Applies the cell env (EIGHT_SEATBELT=require among it), then refuses to
		// start unless run_command's OS sandbox can be applied here (8SO B1).
		cell = await bootCell(process.env);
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
