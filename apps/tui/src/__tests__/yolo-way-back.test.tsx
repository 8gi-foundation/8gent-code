/** A yes to the one-time question says how to go back, and that way works (#329). The real app. */
import { expect, test } from "bun:test";
import * as path from "node:path";
import { runAppHarness } from "./app-driver.js";

test("a yes prints the way back once, and /mode yolo off goes back to asking", async () => {
	expect(await runAppHarness(path.join(import.meta.dir, "yolo-way-back.harness.tsx"))).toEqual([
		{ phase: "yes", saved: "yes", lines: 1, infinite: true },
		{ phase: "back", saved: "no", infinite: false, asks: true },
	]);
}, 120_000);

test("the yes still holds after a restart", async () => {
	const harness = path.join(import.meta.dir, "yolo-way-back.harness.tsx");
	expect(await runAppHarness(harness, { SCENE: "restart" })).toEqual([
		{ phase: "restart", infinite: true },
	]);
}, 120_000);
