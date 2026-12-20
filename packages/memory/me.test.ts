import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
	addFact,
	buildMeContext,
	confirmTerm,
	forgetFact,
	importMe,
	loadMe,
	meBlockForTurn,
	parseFact,
	proposeTerm,
	undoTerm,
} from "./me.js";
import { estimateTokens } from "./types.js";

const fact = (name: string, desc: string, type: string, body: string) =>
	`---\nname: ${name}\ndescription: ${desc}\nmetadata:\n  type: ${type}\n---\n${body}\n`;

let dir: string;
beforeEach(() => {
	dir = fs.mkdtempSync(path.join(os.tmpdir(), "me-test-"));
	fs.writeFileSync(
		path.join(dir, "forge.md"),
		fact(
			"forge",
			"Forgejo is the source of truth",
			"reference",
			"Forgejo is truth. GitHub is a mirror.",
		),
	);
	fs.writeFileSync(
		path.join(dir, "style.md"),
		fact("style", "no em dashes", "feedback", "Never write em dashes in copy."),
	);
	fs.writeFileSync(
		path.join(dir, "garden.md"),
		fact("garden", "tomato plan", "user", "Plant tomatoes in May."),
	);
	fs.writeFileSync(path.join(dir, "notes.md"), "no frontmatter here\n");
	fs.writeFileSync(
		path.join(dir, "ME.md"),
		"- [forge](forge.md) - truth\n- [style](style.md) - dashes\n- [garden](garden.md) - tomatoes\n",
	);
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

describe("loadMe", () => {
	test("loads facts sorted by name and the index verbatim; skips files without frontmatter", () => {
		const me = loadMe(dir);
		expect(me.facts.map((f) => f.name)).toEqual(["forge", "garden", "style"]);
		expect(me.facts[0].type).toBe("reference");
		expect(me.index).toContain("- [forge](forge.md) - truth");
	});
	test("missing folder is an empty profile", () => {
		expect(loadMe(path.join(dir, "nope"))).toEqual({
			dir: path.join(dir, "nope"),
			index: "",
			facts: [],
		});
	});
	test("rejects an unknown type", () => {
		expect(parseFact("x.md", fact("x", "d", "bogus", "b"))).toBeNull();
	});
});

describe("buildMeContext", () => {
	test("no query gives the index only", () => {
		const out = buildMeContext(loadMe(dir));
		expect(out).toBe(loadMe(dir).index.trim());
	});
	test("query adds matching bodies only, best score then name", () => {
		const out = buildMeContext(loadMe(dir), "which repo is the source of truth, forgejo or github");
		expect(out).toContain("### forge\nForgejo is truth.");
		expect(out).not.toContain("Plant tomatoes");
		const again = buildMeContext(
			loadMe(dir),
			"which repo is the source of truth, forgejo or github",
		);
		expect(again).toBe(out);
	});
	test("trims to maxTokens", () => {
		const out = buildMeContext(loadMe(dir), "forgejo tomatoes dashes", 20);
		expect(estimateTokens(out)).toBeLessThanOrEqual(20);
	});
});

describe("add and forget", () => {
	test("round trip touches only that fact", () => {
		const f = addFact(dir, "I prefer tabs over spaces");
		expect(f.type).toBe("user");
		expect(loadMe(dir).facts.map((x) => x.name)).toContain(f.name);
		expect(fs.readFileSync(path.join(dir, "ME.md"), "utf8")).toContain(`](${f.file})`);
		expect(forgetFact(dir, f.name)).toBe(true);
		expect(fs.existsSync(path.join(dir, f.file))).toBe(false);
		expect(fs.readFileSync(path.join(dir, "ME.md"), "utf8")).not.toContain(f.file);
		expect(fs.existsSync(path.join(dir, "forge.md"))).toBe(true);
		expect(fs.existsSync(path.join(dir, "notes.md"))).toBe(true);
		expect(forgetFact(dir, "does-not-exist")).toBe(false);
	});
	test("same text twice gets a distinct file", () => {
		const a = addFact(dir, "same words");
		const b = addFact(dir, "same words");
		expect(a.file).not.toBe(b.file);
	});
	test("forget never reaches outside the folder", () => {
		expect(forgetFact(dir, "../etc")).toBe(false);
	});
});

describe("importMe", () => {
	test("copies shaped files, renames MEMORY.md, skips existing", () => {
		const src = fs.mkdtempSync(path.join(os.tmpdir(), "me-src-"));
		const dest = fs.mkdtempSync(path.join(os.tmpdir(), "me-dest-"));
		try {
			fs.writeFileSync(path.join(src, "a.md"), fact("a", "d", "user", "A"));
			fs.writeFileSync(path.join(src, "b.md"), fact("b", "d", "project", "B"));
			fs.writeFileSync(path.join(src, "junk.md"), "plain\n");
			fs.writeFileSync(path.join(src, "MEMORY.md"), "- [a](a.md) - a\n");
			expect(importMe(src, dest)).toEqual({ imported: 2, skipped: 0, ignored: 1, index: "copied" });
			expect(fs.readFileSync(path.join(dest, "ME.md"), "utf8")).toContain("[a](a.md)");
			fs.writeFileSync(path.join(dest, "a.md"), fact("a", "d", "user", "EDITED"));
			expect(importMe(src, dest)).toEqual({ imported: 0, skipped: 2, ignored: 1, index: "kept" });
			expect(fs.readFileSync(path.join(dest, "a.md"), "utf8")).toContain("EDITED");
		} finally {
			fs.rmSync(src, { recursive: true, force: true });
			fs.rmSync(dest, { recursive: true, force: true });
		}
	});
});

describe("meBlockForTurn (the assembled block per turn)", () => {
	test("off by default", () => {
		expect(meBlockForTurn("forgejo", { EIGHT_ME_DIR: dir })).toBeNull();
	});
	test("on: ## ME block holds the matching fact body", () => {
		const b = meBlockForTurn("is forgejo the truth?", { EIGHT_ME: "1", EIGHT_ME_DIR: dir });
		expect(b?.startsWith("## ME\n")).toBe(true);
		expect(b).toContain("GitHub is a mirror.");
	});
});

// POSIX only: it asserts POSIX symlink semantics.
describe.skipIf(process.platform === "win32")("symlinks are never followed", () => {
	test("import skips a symlink in src that points outside src", () => {
		const outside = fs.mkdtempSync(path.join(os.tmpdir(), "me-out-"));
		const src = fs.mkdtempSync(path.join(os.tmpdir(), "me-src-"));
		const dest = fs.mkdtempSync(path.join(os.tmpdir(), "me-dest-"));
		try {
			fs.writeFileSync(path.join(outside, "secret.md"), fact("secret", "d", "user", "S"));
			fs.symlinkSync(path.join(outside, "secret.md"), path.join(src, "s.md"));
			fs.symlinkSync(path.join(outside, "secret.md"), path.join(src, "MEMORY.md"));
			fs.writeFileSync(path.join(src, "ok.md"), fact("ok", "d", "user", "O"));
			expect(importMe(src, dest)).toEqual({ imported: 1, skipped: 0, ignored: 0, index: "none" });
			expect(fs.existsSync(path.join(dest, "s.md"))).toBe(false);
			expect(fs.existsSync(path.join(dest, "ME.md"))).toBe(false);
		} finally {
			for (const d of [outside, src, dest]) fs.rmSync(d, { recursive: true, force: true });
		}
	});
	test("a dangling symlink in dest is not written through", () => {
		const src = fs.mkdtempSync(path.join(os.tmpdir(), "me-src-"));
		const dest = fs.mkdtempSync(path.join(os.tmpdir(), "me-dest-"));
		const target = path.join(os.tmpdir(), `me-dangling-${process.pid}.md`);
		try {
			fs.writeFileSync(path.join(src, "a.md"), fact("a", "d", "user", "A"));
			fs.symlinkSync(target, path.join(dest, "a.md"));
			expect(importMe(src, dest).skipped).toBe(1);
			expect(fs.existsSync(target)).toBe(false);
		} finally {
			for (const d of [src, dest]) fs.rmSync(d, { recursive: true, force: true });
		}
	});
	test("a symlinked fact or index in the me dir is ignored on load", () => {
		const outside = fs.mkdtempSync(path.join(os.tmpdir(), "me-out-"));
		try {
			fs.writeFileSync(path.join(outside, "x.md"), fact("x", "d", "user", "X"));
			fs.symlinkSync(path.join(outside, "x.md"), path.join(dir, "x.md"));
			fs.rmSync(path.join(dir, "ME.md"));
			fs.symlinkSync(path.join(outside, "x.md"), path.join(dir, "ME.md"));
			const me = loadMe(dir);
			expect(me.facts.map((f) => f.name)).not.toContain("x");
			expect(me.index).toBe("");
			expect(() => addFact(dir, "note")).toThrow();
		} finally {
			fs.rmSync(outside, { recursive: true, force: true });
		}
	});
});

describe("founder's map: terms are proposed, confirmed and undone (8gi-ops#419)", () => {
	const on = () => ({ EIGHT_ME: "1", EIGHT_ME_DIR: dir });
	const ask = "how many clients did we win in March?";
	const customer = {
		name: "customer",
		definition: "Someone who paid at least once in the last 12 months.",
		synonyms: "client, buyer",
		lives_in: "Stripe",
		built_from: "orders, refunds",
		source: "founder, 19 Dec session",
	};

	test("a proposal is invisible to answers until confirmed", () => {
		const file = proposeTerm(dir, customer);
		expect(file).toBe(path.join(dir, "proposed", "customer.md"));
		expect(meBlockForTurn(ask, on()) ?? "").not.toContain("paid at least once");
		expect(loadMe(dir).facts.map((f) => f.name)).not.toContain("customer");
	});

	test("confirm makes it visible, found under its other words, with no history text", () => {
		proposeTerm(dir, customer);
		expect(confirmTerm(dir, "customer")).toBe(true);
		expect(fs.existsSync(path.join(dir, "proposed", "customer.md"))).toBe(false);
		const b = meBlockForTurn(ask, on());
		expect(b).toContain("### customer (also: client, buyer)\nSomeone who paid at least once");
		expect(b).toContain("Lives in: Stripe");
		expect(b).toContain("Built from: orders, refunds");
		expect(b).not.toContain("history");
		expect(confirmTerm(dir, "nobody")).toBe(false);
	});

	test("undo restores the previous text, then removes a term that was new", () => {
		proposeTerm(dir, customer);
		confirmTerm(dir, "customer");
		const first = fs.readFileSync(path.join(dir, "customer.md"), "utf8");
		proposeTerm(dir, { ...customer, definition: "Anyone who ever ordered." });
		confirmTerm(dir, "customer");
		expect(meBlockForTurn(ask, on())).toContain("Anyone who ever ordered.");
		expect(undoTerm(dir, "customer")).toBe(true);
		expect(fs.readFileSync(path.join(dir, "customer.md"), "utf8")).toBe(first);
		expect(meBlockForTurn(ask, on())).not.toContain("Anyone who ever ordered.");
		expect(undoTerm(dir, "customer")).toBe(true);
		expect(fs.existsSync(path.join(dir, "customer.md"))).toBe(false);
		expect(undoTerm(dir, "customer")).toBe(false);
	});

	test("the 8gent's write lands only in proposed/; a term name cannot leave the folder", () => {
		const before = fs.readdirSync(dir).sort();
		proposeTerm(dir, customer);
		expect(fs.readdirSync(dir).sort()).toEqual([...before, "proposed"].sort());
		expect(() => proposeTerm(dir, { ...customer, name: "../customer" })).toThrow();
		expect(() => confirmTerm(dir, "../forge")).toThrow();
	});
});
