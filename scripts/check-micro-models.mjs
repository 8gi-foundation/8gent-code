#!/usr/bin/env bun
/**
 * Check the shipped micro models: the file, the manifest, and the number.
 *
 * **A model is a file, and a file can arrive by another road.** The
 * distillation writes a micro model as a JSON artefact - the vocabulary's
 * weights, the bias and the report the fit measured. That artefact is not a
 * model file: a runtime on another platform cannot load a JSON of weights. So
 * each artefact is also exported as ONNX, with a manifest carrying what
 * ENGINE.md says a model carries - the sha256 and byte size of the file, the
 * format, the pinned backend and execution provider, the prompt template and
 * the answer token.
 *
 * **This check refuses a model that does not match its own manifest.** A
 * manifest's sha256 is a claim about a file; if the file has been edited, or
 * the manifest copied from another model, the claim is false and nothing in
 * the repository would say so. The check computes the sha256 of the file the
 * manifest names and compares it.
 *
 * **And it refuses a manifest whose numbers are not the artefact's.** The
 * exported model is measured on the same held-out rows the artefact was
 * measured on, and the two separations must be equal - the export must
 * reproduce the measurement it claims to carry.
 *
 * Usage: bun scripts/check-micro-models.mjs
 */
import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";

/**
 * The shipped models' directory.
 *
 * The path is relative, and deliberately so. `import.meta.url` is not usable
 * here: under a package.json script - which is how CI runs this check - the
 * module's URL comes back as `file://wsl.localhost/Ubuntu-24.04/home/...`,
 * whose path is `/Ubuntu-24.04/home/...`, a directory that does not exist. The
 * check then finds no model, prints "no exported micro model ships yet" and
 * exits 0, so a shipped model whose manifest is false passes CI. `process.cwd()`
 * is no better under that script: bun returns the same UNC form, though the
 * kernel's working directory - which a relative path is resolved against - is
 * correct. `check-milestones.mjs` reads its record the same way.
 */
const DISTILLED_DIR = "packages/decide/distilled";

export const EXIT_OK = 0;
export const EXIT_VIOLATION = 1;

/**
 * Where a model's file lives.
 *
 * "repository" - beside the manifest, in the tree. The micro models the
 * distillation writes are a kilobyte or two each, so they sit in the tree and
 * the check reads them there.
 *
 * "modelStore" - under the model store, with the path the manifest gives
 * relative to it. A model with tens of millions of parameters is 152 MB in
 * fp32, which does not belong in a repository; the teachers already live in
 * the store beside it. The manifest says which, so the check does not have
 * to guess.
 */
export function modelStore() {
	return process.env.EIGHT_MODEL_DIR || join(homedir(), ".8gent", "models");
}

/** The file a manifest names, resolved. */
export function modelPath(manifest, dir = DISTILLED_DIR) {
	if (typeof manifest?.file !== "string") return null;
	if (manifest.location === "modelStore") {
		const storePath = typeof manifest.storePath === "string" ? manifest.storePath : null;
		if (storePath === null) return null;
		return join(modelStore(), storePath);
	}
	return join(dir, manifest.file);
}

/** The manifests that ship beside a model file. */
export function manifestPaths(dir = DISTILLED_DIR) {
	let names = [];
	try {
		names = readdirSync(dir)
			.filter((n) => n.endsWith(".onnx.manifest.json"))
			.sort();
	} catch {
		return [];
	}
	return names.map((n) => join(dir, n));
}

/** What is wrong with a manifest, given the file it names. */
export function violationsFor(manifest, dir = DISTILLED_DIR) {
	const out = [];
	if (!manifest || typeof manifest !== "object") return ["the manifest is not an object"];
	for (const key of ["name", "format", "backend", "ep", "file", "sha256", "bytes"]) {
		if (typeof manifest[key] !== "string" && typeof manifest[key] !== "number") {
			out.push(`the manifest has no ${key}`);
		}
	}
	if (typeof manifest.file !== "string") return out;
	const path = modelPath(manifest, dir);
	if (path === null) {
		out.push("it names a file in the model store but gives no storePath");
		return out;
	}
	if (!existsSync(path)) {
		out.push(`the file it names is not there: ${manifest.file}`);
		return out;
	}
	const blob = readFileSync(path);
	const digest = createHash("sha256").update(blob).digest("hex");
	if (digest !== manifest.sha256) {
		out.push(
			`the file's sha256 is ${digest.slice(0, 16)}, the manifest says ${String(manifest.sha256).slice(0, 16)}`,
		);
	}
	if (blob.length !== manifest.bytes) {
		out.push(`the file is ${blob.length} bytes, the manifest says ${String(manifest.bytes)}`);
	}
	// The report the manifest carries must be the artefact's own report: the
	// exported model is the same function, so its numbers are the same.
	const report = manifest.report ?? {};
	const shipped = report.shipped;
	const exported = report.exported;
	if (shipped?.auc !== undefined && exported?.auc !== undefined) {
		if (Math.abs(shipped.auc - exported.auc) > 1e-9) {
			out.push(
				`the exported model's separation is ${exported.auc}, the artefact's own is ${shipped.auc}`,
			);
		}
	}
	// And the artefact the manifest names must say the same thing. The check
	// above compares the manifest with itself; this compares it with the file
	// the manifest was made from, which is the file that can drift - a re-fit
	// rewrites the artefact and leaves the manifest behind.
	if (typeof manifest.source === "string" && exported?.auc !== undefined) {
		const artefactPath = join(dir, manifest.source);
		if (!existsSync(artefactPath)) {
			out.push(`the artefact it names is not there: ${manifest.source}`);
		} else {
			let artefact = null;
			try {
				artefact = JSON.parse(readFileSync(artefactPath, "utf8"));
			} catch (err) {
				out.push(
					`the artefact it names cannot be read: ${err instanceof Error ? err.message : String(err)}`,
				);
			}
			const artefactAuc = artefact?.report?.shipped?.auc;
			if (typeof artefactAuc === "number" && Math.abs(artefactAuc - exported.auc) > 1e-9) {
				out.push(
					`the artefact's own separation is ${artefactAuc}, the manifest claims ${exported.auc}`,
				);
			}
		}
	}
	return out;
}

export function checkModels(dir = DISTILLED_DIR) {
	const manifests = manifestPaths(dir);
	const violations = [];
	for (const path of manifests) {
		let parsed;
		try {
			parsed = JSON.parse(readFileSync(path, "utf8"));
		} catch (err) {
			violations.push(`${basename(path)}: ${err instanceof Error ? err.message : String(err)}`);
			continue;
		}
		for (const violation of violationsFor(parsed, dir)) {
			violations.push(`${basename(path)}: ${violation}`);
		}
	}
	return { manifests, violations };
}

async function main() {
	const { manifests, violations } = checkModels();
	if (manifests.length === 0) {
		process.stdout.write("[micro-models] no exported micro model ships yet\n");
		return EXIT_OK;
	}
	for (const path of manifests) {
		const manifest = JSON.parse(readFileSync(path, "utf8"));
		const file = join(DISTILLED_DIR, String(manifest.file));
		const size = existsSync(file) ? statSync(file).size : 0;
		process.stdout.write(
			`[micro-models]   ${manifest.name}: ${manifest.format} ${size} bytes, ${manifest.backend}/${manifest.ep}\n`,
		);
	}
	if (violations.length > 0) {
		process.stderr.write("[micro-models] a shipped model does not match its manifest:\n");
		for (const violation of violations) process.stderr.write(`  ${violation}\n`);
		return EXIT_VIOLATION;
	}
	process.stdout.write("[micro-models] every shipped model matches its manifest\n");
	return EXIT_OK;
}

if (import.meta.main) process.exit(await main());
