/**
 * A person who types the next answer before the app has drawn the last one gets both names
 * saved as typed (#329). It saved "PlatoHera" for the Engineer. The real app each time.
 */
import { expect, test } from "bun:test";
import * as path from "node:path";
import { runAppHarness } from "./app-driver.js";

const named = (keys: string[]) =>
	runAppHarness(path.join(import.meta.dir, "setup-typing-ahead.harness.tsx"), {
		LM_STUDIO_HOST: "http://127.0.0.1:9",
		KEYS: JSON.stringify(keys),
	});
const BOTH = [{ phase: "named", orchestrator: "Plato", engineer: "Hera", qa: "QA" }];

test("the next name typed before the redraw", async () => {
	expect(await named(["Plato", "\r", "Hera"])).toEqual(BOTH);
}, 120_000);

test("both names in one read", async () => {
	expect(await named(["Plato\rHera"])).toEqual(BOTH);
}, 120_000);
