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

/** A host start an hour after the files were written: long past any filesystem's timestamp granularity. */
const anHourLater = () => Date.now() + 3_600_000;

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
		const first = await openRuntimeDigestCache(cache, anHourLater);
		expect(await first.digest(file)).toBe(sha("build one"));
		await first.save();

		poisoned(cache);
		expect(await (await openRuntimeDigestCache(cache, anHourLater)).digest(file)).toBe("f".repeat(64));
		expect(statSync(cache).mode & 0o777).toBe(0o600);
	});

	it("digests again after a replace in place with the same size", async () => {
		const { file, cache } = scratch();
		writeFileSync(file, "build one");
		const first = await openRuntimeDigestCache(cache, anHourLater);
		await first.digest(file);
		await first.save();
		poisoned(cache);

		writeFileSync(file, "build two");
		const later = new Date(Date.now() + 5_000);
		utimesSync(file, later, later);
		expect(await (await openRuntimeDigestCache(cache, anHourLater)).digest(file)).toBe(sha("build two"));
	});

	it("digests again after a same-size rewrite within one timestamp tick, which keeps every identity field", async () => {
		// A coarse-clock filesystem stamps both writes with the same mtime; writeFile truncates in place, so
		// path, size, device and inode match too. Pinning the mtime reproduces that tick on any filesystem
		// (senpi#7961); the ctime cannot be pinned, so this holds by the racy window, not by the ctime key.
		const { file, cache } = scratch();
		const tick = new Date();
		writeFileSync(file, "build one");
		utimesSync(file, tick, tick);
		const running = await openRuntimeDigestCache(cache);
		expect(await running.digest(file)).toBe(sha("build one"));
		await running.save();
		const before = statSync(file, { bigint: true });

		writeFileSync(file, "build two");
		utimesSync(file, tick, tick);
		const after = statSync(file, { bigint: true });
		expect([after.ino, after.size, after.mtimeNs]).toEqual([before.ino, before.size, before.mtimeNs]);

		expect(await running.digest(file)).toBe(sha("build two"));
		expect(await (await openRuntimeDigestCache(cache)).digest(file)).toBe(sha("build two"));
	});

	it("ignores a corrupt or foreign cache file and digests the file itself", async () => {
		const { file, cache } = scratch();
		writeFileSync(file, "build one");
		const seed = await openRuntimeDigestCache(cache, anHourLater);
		await seed.digest(file);
		await seed.save();

		for (const content of ["not json", JSON.stringify({ schema: 99, entries: [] }), JSON.stringify([1, 2])]) {
			writeFileSync(cache, content);
			expect(await (await openRuntimeDigestCache(cache)).digest(file)).toBe(sha("build one"));
		}
	});
});
