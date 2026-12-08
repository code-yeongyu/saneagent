import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import {
	createPreparedSourceCache,
	type PreparedSource,
} from "../../src/core/extensions/bun-extension-prepared-cache.ts";

const roots: string[] = [];
afterEach(() => {
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const prepared: PreparedSource = { token: "t", contents: "export {};", commonJs: false, esmByType: false, edges: [] };

// senpi#3726 review: a cached entry handed back to write() carries its old identity as an own field. A rewrite under a
// racy (unstable) identity must clear it, not persist the identity of the stat the entry was first prepared under.
it("clears a recorded identity when an entry read back from disk is rewritten under a racy identity", () => {
	// Given: an entry recorded under a settled identity, read back as the importer reads it
	const root = mkdtempSync(join(tmpdir(), "senpi-prepared-cache-"));
	roots.push(root);
	const cache = createPreparedSourceCache(join(root, "cache"), ["test"]);
	const settled = { key: "1:2:3:4:5", stable: true };
	cache.write("/x/extension.ts", "f1", prepared, settled);
	const cached = cache.read("/x/extension.ts", "f1");
	expect(cached?.identity).toBe(settled.key);
	if (cached === undefined) throw new Error("entry not written");

	// When: the same entry is written back with an identity still inside the racy window
	cache.write("/x/extension.ts", "f1", cached, { key: "1:2:3:6:7", stable: false });

	// Then: no identity is recorded any more, so the old stat can never vouch for the source
	expect(cache.read("/x/extension.ts", "f1")?.identity).toBeUndefined();
	expect(cache.unchanged("/x/extension.ts", settled)).toBeUndefined();
});
