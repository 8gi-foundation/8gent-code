/** Harness for yolo-way-back.test.tsx (#329): the real app, a yes, its line, and the way back. */
import * as fs from "node:fs";
import * as path from "node:path";
import { requestTuiApproval } from "../../../../packages/permissions/tui-approval-channel.js";
import { readYoloChoice, writeYoloChoice } from "../../../../packages/permissions/yolo-pref.js";
import { CARD_MIN_SHOW_MS } from "../hooks/useApprovalCard.js";
import { bootApp, finish, tick, waitFor } from "./app-driver.js";

const dir = process.env.EIGHT_DATA_DIR ?? "";

async function main() {
	fs.mkdirSync(dir, { recursive: true });
	fs.writeFileSync(
		path.join(dir, "providers.json"),
		JSON.stringify({ activeProvider: "ollama", activeModel: "shell-test:1b" }),
	);
	if (process.env.SCENE === "restart") writeYoloChoice("yes");
	const app = await bootApp(160, 44, {});
	const flat = () =>
		app
			.frame()
			.join(" ")
			.replace(/[\s│]+/g, " ");
	const seen = (text: string) => waitFor(() => flat().includes(text), text, 8000);
	if (process.env.SCENE === "restart") {
		app.emit({ phase: "restart", infinite: flat().includes("perm Infinite") });
		return;
	}
	const command = requestTuiApproval({ action: "Shell", details: "", command: "printf ok" });
	await seen("Enable yolo mode?");
	await tick(CARD_MIN_SHOW_MS + 200);
	app.feed("y");
	await seen("[Y] approve");
	const line =
		"8gent will ask you far less from now on, also after a restart. To go back, type /mode yolo off.";
	const count = () => flat().split(line).length - 1;
	await seen(line);
	app.emit({
		phase: "yes",
		saved: readYoloChoice(),
		lines: count(),
		infinite: flat().includes("perm Infinite"),
	});
	app.feed("n");
	await command;
	await tick(300);
	await app.submit("/mode yolo off");
	await seen("Yolo off.");
	await tick(300);
	app.emit({
		phase: "back",
		saved: readYoloChoice(),
		infinite: flat().includes("perm Infinite"),
		asks: flat().includes("Permissions: Ask: asks before it runs a command"),
	});
}

main()
	.catch((e) => console.log(JSON.stringify({ phase: "error", message: String(e?.stack ?? e) })))
	.finally(() => finish(0));
