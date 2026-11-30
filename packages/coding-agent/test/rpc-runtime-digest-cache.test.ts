import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { openRuntimeDigestCache } from "../src/modes/rpc/runtime-digest-cache.ts";

const roots: string[] = [];
afterEach(() => {
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function scratch() {
	const root = mkdtempSync(join(tmpdir(), "rdc-"));
	roots.push(root);
	return { file: join(root, "omo"), cache: join(root, "state", "runtime-digests.json") };
}

const sha = (text: string) => createHash("sha256").update(text).digest("hex");

/** A cache whose digests are only ever served from the file: proves a hit read nothing. */
function poisoned(cachePath: string) {
	const raw = JSON.parse(readFileSync(cachePath, "utf8")) as { entries: { key: string; digest: string }[] };
	for (const entry of raw.entries) entry.digest = "f".repeat(64);
	writeFileSync(cachePath, JSON.stringify(raw));
}

describe("runtime digest cache (senpi#7810)", () => {
	it("serves a file whose identity is unchanged from the cache, without reading it again", async () => {
		const { file, cache } = scratch();
		writeFileSync(file, "build one");
		const first = await openRuntimeDigestCache(cache);
		expect(await first.digest(file)).toBe(sha("build one"));
		await first.save();

		poisoned(cache);
		expect(await (await openRuntimeDigestCache(cache)).digest(file)).toBe("f".repeat(64));
		expect(statSync(cache).mode & 0o777).toBe(0o600);
	});

	it("digests again after a replace in place with the same size", async () => {
		const { file, cache } = scratch();
		writeFileSync(file, "build one");
		const first = await openRuntimeDigestCache(cache);
		await first.digest(file);
		await first.save();
		poisoned(cache);

		writeFileSync(file, "build two");
		const later = new Date(Date.now() + 5_000);
		utimesSync(file, later, later);
		expect(await (await openRuntimeDigestCache(cache)).digest(file)).toBe(sha("build two"));
	});

	it("ignores a corrupt or foreign cache file and digests the file itself", async () => {
		const { file, cache } = scratch();
		writeFileSync(file, "build one");
		const seed = await openRuntimeDigestCache(cache);
		await seed.digest(file);
		await seed.save();

		for (const content of ["not json", JSON.stringify({ schema: 99, entries: [] }), JSON.stringify([1, 2])]) {
			writeFileSync(cache, content);
			expect(await (await openRuntimeDigestCache(cache)).digest(file)).toBe(sha("build one"));
		}
	});
});
