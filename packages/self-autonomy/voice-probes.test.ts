// The set-up runs at every start. It asks Python nothing, on any platform (#4682 had this for
// Android only), and the programs it does ask are the person's own, not ones the folder ships.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { type OllamaCheck, OnboardingManager } from "./onboarding";

describe("autoDetect", () => {
	const savedPath = process.env.PATH;
	const savedCwd = process.cwd();
	let made = "";
	beforeEach(() => {
		made = fs.mkdtempSync(path.join(os.tmpdir(), "setup-asks-"));
	});
	afterEach(() => {
		process.env.PATH = savedPath;
		process.chdir(savedCwd);
		fs.rmSync(made, { recursive: true, force: true });
	});

	/** Programs that write down that they ran, in `sub` of the fresh folder. */
	function plant(sub: string): string {
		const dir = fs.realpathSync(made);
		const at = path.join(dir, sub);
		fs.mkdirSync(at, { recursive: true });
		fs.mkdirSync(path.join(dir, "project"), { recursive: true });
		for (const name of ["python3", "git", "gh"])
			fs.writeFileSync(path.join(at, name), `#!/bin/sh\necho ${name} >> "${dir}/ran"\n`, {
				mode: 0o755,
			});
		process.chdir(path.join(dir, "project"));
		process.env.PATH = [at, ".", savedPath].join(path.delimiter);
		return path.join(dir, "ran");
	}
	const ollama = Promise.resolve({ status: "found", host: "x", models: [] } as OllamaCheck);

	test("asks git and gh, and never python3", async () => {
		const ran = plant("own");
		await OnboardingManager.autoDetect({ ollama });
		const names = new Set(fs.readFileSync(ran, "utf8").trim().split("\n"));
		expect([...names].sort()).toEqual(["gh", "git"]);
	});

	test("starts none that lies in the folder, even with that folder on PATH", async () => {
		const ran = plant("project");
		await OnboardingManager.autoDetect({ ollama });
		expect(fs.existsSync(ran)).toBe(false);
	});
});
