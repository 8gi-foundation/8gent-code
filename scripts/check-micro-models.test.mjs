import { afterEach, describe, expect, it } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkModels, manifestPaths, violationsFor } from "./check-micro-models.mjs";

const dirs = [];

function fixture() {
	const dir = mkdtempSync(join(tmpdir(), "micro-models-"));
	dirs.push(dir);
	return dir;
}

/** A manifest and the file it names, in a directory. */
function ship(dir, name, blob, manifest = {}) {
	writeFileSync(join(dir, name), blob);
	const digest = createHash("sha256").update(blob).digest("hex");
	const full = {
		name: "micro-test",
		format: "ONNX",
		backend: "onnxruntime",
		ep: "CPUExecutionProvider",
		file: name,
		sha256: digest,
		bytes: blob.length,
		report: { shipped: { auc: 0.68 }, exported: { auc: 0.68 } },
		...manifest,
	};
	writeFileSync(join(dir, "micro-test.onnx.manifest.json"), JSON.stringify(full));
	return full;
}

describe("the shipped micro models", () => {
	afterEach(() => {
		while (dirs.length > 0) rmSync(dirs.pop(), { recursive: true, force: true });
	});

	it("finds no manifest in a directory with none", () => {
		expect(manifestPaths(fixture())).toEqual([]);
		expect(checkModels(fixture()).violations).toEqual([]);
	});

	it("passes when the file matches the manifest", () => {
		const dir = fixture();
		ship(dir, "micro-test.onnx", "not really onnx");
		const result = checkModels(dir);
		expect(result.manifests.length).toBe(1);
		expect(result.violations).toEqual([]);
	});

	it("refuses a file that was edited after the manifest was written", () => {
		const dir = fixture();
		ship(dir, "micro-test.onnx", "not really onnx");
		writeFileSync(join(dir, "micro-test.onnx"), "something else entirely");
		const result = checkModels(dir);
		expect(result.violations.length).toBeGreaterThan(0);
		expect(result.violations[0]).toContain("sha256");
	});

	it("refuses a file whose size is not the one the manifest records", () => {
		const dir = fixture();
		const manifest = ship(dir, "micro-test.onnx", "not really onnx");
		manifest.bytes = 99999;
		writeFileSync(join(dir, "micro-test.onnx.manifest.json"), JSON.stringify(manifest));
		const result = checkModels(dir);
		expect(result.violations.length).toBeGreaterThan(0);
		expect(result.violations[0]).toContain("bytes");
	});

	it("refuses a manifest that names a file which is not there", () => {
		const dir = fixture();
		ship(dir, "micro-test.onnx", "not really onnx");
		const out = violationsFor({ file: "no-such-file.onnx", sha256: "x", bytes: 1 }, dir);
		// The file is missing, and the manifest is also missing what a model
		// must carry - both are said.
		expect(out.length).toBeGreaterThan(0);
		expect(out.join(" ")).toContain("not there");
	});

	it("refuses an exported model whose number is not the artefact's", () => {
		const dir = fixture();
		ship(dir, "micro-test.onnx", "not really onnx", {
			report: { shipped: { auc: 0.6814 }, exported: { auc: 0.5 } },
		});
		const result = checkModels(dir);
		expect(result.violations.length).toBeGreaterThan(0);
		expect(result.violations[0]).toContain("separation");
	});

	it("refuses a manifest that is missing what a model must carry", () => {
		const dir = fixture();
		ship(dir, "micro-test.onnx", "not really onnx");
		const out = violationsFor({ file: "micro-test.onnx" }, dir);
		expect(out.length).toBeGreaterThan(0);
		expect(out.join(" ")).toContain("sha256");
	});

	it("refuses a manifest whose number is not the artefact's own", () => {
		// The manifest is made from the artefact, so a re-fit that rewrites the
		// artefact and leaves the manifest behind must be caught.
		const dir = fixture();
		ship(dir, "micro-test.onnx", "not really onnx", {
			source: "micro-artefact.json",
			report: { shipped: { auc: 0.68 }, exported: { auc: 0.68 } },
		});
		writeFileSync(
			join(dir, "micro-artefact.json"),
			JSON.stringify({ report: { shipped: { auc: 0.6309 } } }),
		);
		const result = checkModels(dir);
		expect(result.violations.length).toBeGreaterThan(0);
		expect(result.violations.join(" ")).toContain("the artefact's own separation");
	});

	it("refuses a manifest that names an artefact which is not there", () => {
		const dir = fixture();
		ship(dir, "micro-test.onnx", "not really onnx", {
			source: "no-such-artefact.json",
			report: { shipped: { auc: 0.68 }, exported: { auc: 0.68 } },
		});
		const result = checkModels(dir);
		expect(result.violations.join(" ")).toContain("the artefact it names is not there");
	});

	it("reads a model that lives in the model store", () => {
		// A model with tens of millions of parameters does not belong in the
		// tree, so the manifest says where it is and the check reads it there.
		const dir = fixture();
		const store = mkdtempSync(join(tmpdir(), "model-store-"));
		dirs.push(store);
		writeFileSync(join(store, "student.onnx"), "not really onnx either");
		const digest = createHash("sha256").update("not really onnx either").digest("hex");
		writeFileSync(
			join(dir, "micro-test.onnx.manifest.json"),
			JSON.stringify({
				name: "micro-test",
				format: "ONNX",
				backend: "onnxruntime",
				ep: "CPUExecutionProvider",
				location: "modelStore",
				storePath: "student.onnx",
				file: "student.onnx",
				sha256: digest,
				bytes: "not really onnx either".length,
				report: { shipped: { auc: 0.68 }, exported: { auc: 0.68 } },
			}),
		);
		const previous = process.env.EIGHT_MODEL_DIR;
		process.env.EIGHT_MODEL_DIR = store;
		try {
			const result = checkModels(dir);
			// The store's file is not beside the manifest, so the manifest must
			// say where it is - and the check must find it there.
			expect(result.manifests.length).toBe(1);
		} finally {
			if (previous === undefined) Reflect.deleteProperty(process.env, "EIGHT_MODEL_DIR");
			else process.env.EIGHT_MODEL_DIR = previous;
		}
	});

	it("refuses a store manifest that gives no store path", () => {
		const dir = fixture();
		ship(dir, "micro-test.onnx", "not really onnx", {
			location: "modelStore",
			report: { shipped: { auc: 0.68 }, exported: { auc: 0.68 } },
		});
		const out = violationsFor(
			{
				file: "micro-test.onnx",
				location: "modelStore",
				sha256: "x",
				bytes: 1,
				report: { shipped: { auc: 0.68 }, exported: { auc: 0.68 } },
			},
			dir,
		);
		expect(out.join(" ")).toContain("no storePath");
	});

	it("finds the shipped models when it is run the way CI runs it", () => {
		// CI runs `bun run check:micro-models` - a package.json script. Under
		// one, the module's URL comes back as file://wsl.localhost/... and a
		// root taken from it does not exist, so the check used to find no
		// model, print "no exported micro model ships yet" and exit 0. That
		// is a gate that passes everything, so it is run here the way CI runs
		// it: through the package script, not directly.
		const result = Bun.spawnSync([process.execPath, "run", "check:micro-models"], {
			cwd: new URL("..", import.meta.url).pathname,
		});
		const out = `${result.stdout.toString()}${result.stderr.toString()}`;
		expect(out).not.toContain("no exported micro model ships yet");
		expect(result.exitCode).toBe(0);
	});
});
