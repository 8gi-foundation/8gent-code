/**
 * The finished one-file program has no native vector library in it, and takes none from the folder
 * it runs in. Memory then compares the vectors itself: slower, with the same answers. Each case
 * runs in a process of its own, because the library is chosen once per process.
 */
import { afterAll, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dir = mkdtempSync(join(tmpdir(), "no-vec-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const script = join(dir, "search.ts");
writeFileSync(
	script,
	`const [db, library, write] = process.argv.slice(2);
if (library === "missing")
	Bun.plugin({ name: "no library", setup(b) {
		b.module("sqlite-vec", () => ({ loader: "object", exports: { load() { throw new Error("not in this program"); } } }));
	} });
const { MemoryStore } = await import(${JSON.stringify(join(import.meta.dir, "store.ts"))});
const { ensureSqliteSupportsExtensions } = await import(${JSON.stringify(join(import.meta.dir, "sqlite-vec.ts"))});
ensureSqliteSupportsExtensions();
// Two numbers a text: how much it speaks of the sea, and of bread.
const vector = (t: string) => new Float32Array([t.split("sea").length - 1, t.split("bread").length - 1, 0.1]);
const store = new MemoryStore(db, {
	generate: async (t: string) => vector(t), generateBatch: async (ts: string[]) => ts.map(vector),
	dimensions: 3, model: "two words", available: true,
});
const add = (id: string, content: string) => store.write({
	id, type: "core", scope: "project", category: "architecture", key: id, title: id, content,
	confidence: 0.9, evidenceCount: 1, tags: [], importance: 0.5, decayFactor: 1, accessCount: 0,
	lastAccessed: 1, createdAt: 1, updatedAt: 1, version: 1, source: "user_explicit",
});
if (write) { add("a", "sea sea sea"); add("b", "bread bread"); add("c", "sea and bread"); await Bun.sleep(200); }
// No text holds the word asked for: only the vectors can find it.
const ids = async (q: string) => (await store.recall(q, { limit: 3 })).map((r: { memory: { id: string } }) => r.memory.id);
const out = { native: store.hasNativeVectorSearch(), sea: await ids("seaside"), bread: await ids("breadcrumb") };
if (!write) store.forget("a");
console.log(JSON.stringify({ ...out, after: await ids("seaside") }));
store.close();
`,
);

function search(db: string, library: "missing" | "own", write: boolean) {
	const r = spawnSync(process.execPath, [script, join(dir, db), library, write ? "write" : ""], {
		encoding: "utf8",
		timeout: 60_000,
	});
	expect(r.stderr).not.toContain("error:");
	expect(r.status).toBe(0);
	return JSON.parse(r.stdout.trim().split("\n").at(-1) ?? "");
}

test("without the native library memory is written, found, and forgotten all the same", () => {
	const wrote = search("plain.db", "missing", true);
	expect(wrote).toEqual({ native: false, sea: ["a", "c"], bread: ["b", "c"], after: ["a", "c"] });
	const reopened = search("plain.db", "missing", false);
	expect(reopened).toEqual({ native: false, sea: ["a", "c"], bread: ["b", "c"], after: ["c"] });
});

test("a memory written with the library is found and forgotten without it", () => {
	const wrote = search("native.db", "own", true);
	expect([wrote.sea, wrote.bread]).toEqual([
		["a", "c"],
		["b", "c"],
	]);
	// Only a Mac without Homebrew's SQLite may lack it here.
	if (process.platform !== "darwin") expect(wrote.native).toBe(true);
	const reopened = search("native.db", "missing", false);
	expect(reopened).toEqual({ native: false, sea: ["a", "c"], bread: ["b", "c"], after: ["c"] });
});
