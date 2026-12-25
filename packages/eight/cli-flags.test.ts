/**
 * `8gent chat --model name "..."` as a person types it: the name after a space is the model, not
 * the first word of the message. It used to end in "(name ?? "").trim is not a function".
 */
import { afterAll, describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { join } from "node:path";
import { startStubModel } from "../../scripts/lib/packed-install-probes";
import { tempDir } from "../../tests/temp-dirs";

const ROOT = join(import.meta.dir, "..", "..");
const stub = startStubModel();
afterAll(() => stub.stop());

function chat(...args: string[]): Promise<{ status: number | null; out: string }> {
	const home = tempDir("8gent-chat-flags-");
	return new Promise((done) => {
		const c = spawn(
			process.execPath,
			[
				"--no-env-file",
				`--config=${join(ROOT, "bin/bunfig.empty.toml")}`,
				join(ROOT, "bin/8gent.ts"),
				"chat",
				...args,
			],
			{
				cwd: home,
				env: {
					HOME: home,
					PATH: process.env.PATH ?? "",
					OLLAMA_BASE_URL: `http://127.0.0.1:${stub.port}`,
					NO_PROXY: "127.0.0.1",
				} as unknown as NodeJS.ProcessEnv,
				stdio: ["ignore", "pipe", "pipe"],
			},
		);
		let out = "";
		c.stdout?.on("data", (d) => {
			out += d;
		});
		c.stderr?.on("data", (d) => {
			out += d;
		});
		c.on("exit", (status) => done({ status, out }));
	});
}

describe("8gent chat reads its options both ways", () => {
	for (const model of [["--model", "stub:1b"], ["--model=stub:1b"]]) {
		test(`${model.join(" ")}: that model gets the message, and only the message`, async () => {
			const r = await chat("--json", ...model, "Say", "hello");
			expect(r.out).not.toContain("is not a function");
			expect(JSON.parse(r.out.slice(r.out.indexOf("{")))).toMatchObject({
				success: true,
				model: "stub:1b",
				message: "Say hello",
			});
			expect(r.status).toBe(0);
		}, 60_000);
	}
	for (const args of [
		["hi", "--model"],
		["--model", "--json", "hi"],
		["--model=", "hi"],
	]) {
		test(`${args.join(" ")}: says the name is missing, in words`, async () => {
			const r = await chat(...args);
			expect(r.status).toBe(1);
			expect(r.out).toContain("--model needs a value");
			expect(r.out).not.toContain("is not a function");
		}, 60_000);
	}
});
