import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	cachedExtensionFactory,
	clearExtensionCache,
	type ExtensionModuleImporter,
	extensionModuleGenerationCount,
	extensionModuleImporter,
	rememberExtensionFactory,
} from "../../src/core/extensions/extension-module-cache.ts";
import { attributesReflectWrites } from "../../src/core/extensions/extension-source-identity.ts";

const fsSpies = vi.hoisted(() => ({ readFileSync: undefined as undefined | { mock: { calls: unknown[][] } } }));
import { pinMtime, untilFilesystemClockPasses } from "./source-clock.ts";
const remoteSource = vi.hoisted(() => ({ path: "", replacement: "", type: 0 }));
vi.mock("node:fs", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:fs")>();
	const readFileSync = vi
		.fn(actual.readFileSync)
		.mockImplementation((file, options) =>
			file === remoteSource.path && remoteSource.replacement
				? remoteSource.replacement
				: actual.readFileSync(file, options),
		);
	fsSpies.readFileSync = readFileSync;
	return {
		...actual,
		readFileSync,
		// Fixtures report a local ext4 mount, so the trusted fast path is exercised on any host's temp directory.
		statfsSync: (file: string) => ({ type: file === remoteSource.path ? remoteSource.type : 0xef53 }),
	};
});

function readsOf(files: readonly string[]): number {
	return (fsSpies.readFileSync?.mock.calls ?? []).filter((call) => files.includes(String(call[0]))).length;
}

const roots: string[] = [];

function fixtureRoot(): string {
	const root = mkdtempSync(join(tmpdir(), "senpi-extension-module-cache-"));
	roots.push(root);
	return root;
}

function writeSource(path: string, body: string): string {
	writeFileSync(path, body, "utf-8");
	return path;
}

/** A rewrite inside the same filesystem timestamp tick must still read as changed. */
function touchForward(path: string): void {
	const future = new Date(Date.now() + 2_000);
	utimesSync(path, future, future);
}

function fakeImporter(files: string[], options: { reportsFiles?: boolean } = {}) {
	const state = { imports: 0, disposed: 0 };
	const importer: ExtensionModuleImporter = {
		async import() {
			state.imports++;
			return () => undefined;
		},
		dispose() {
			state.disposed++;
		},
	};
	if (options.reportsFiles !== false) {
		const fingerprints = new Map(
			files.map((file) => [file, createHash("sha256").update(readFileSync(file, "utf8")).digest("hex")]),
		);
		importer.compiledSources = () => fingerprints;
	}
	return { importer, state };
}

beforeEach(() => {
	clearExtensionCache();
});

afterEach(() => {
	remoteSource.path = "";
	remoteSource.replacement = "";
	vi.useRealTimers();
	clearExtensionCache();
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("extension module cache", () => {
	it.each([
		["NFS", 0x6969],
		["FUSE", 0x65735546],
		["an unavailable (zeroed) type", 0],
		["an unknown type", 2],
	] as const)(
		"invalidates on the next lookup when %s returns stale attributes but fresh bytes (#6261)",
		async (_name, type) => {
			const root = fixtureRoot();
			const entry = writeSource(join(root, "extension.ts"), "export default 1;\n");
			Object.assign(remoteSource, { path: entry, type });
			const { importer } = fakeImporter([entry]);
			await extensionModuleImporter(async () => importer);
			const factory = () => undefined;
			rememberExtensionFactory(entry, factory, importer);
			vi.useFakeTimers({ toFake: ["Date"] });
			vi.setSystemTime(Date.now() + 60_000);
			expect(cachedExtensionFactory(entry)).toBe(factory);
			// A second client wrote the new bytes. The first client's stat still describes the original.
			remoteSource.replacement = "export default 2;\n";
			expect(cachedExtensionFactory(entry)).toBeUndefined();
		},
	);

	it("keeps one generation while the compiled sources are unchanged", async () => {
		// Given: a generation compiled from two source files.
		const root = fixtureRoot();
		const entry = writeSource(join(root, "extension.ts"), "export default () => {};\n");
		const dependency = writeSource(join(root, "dependency.ts"), "export const value = 1;\n");
		const { importer } = fakeImporter([entry, dependency]);
		const before = extensionModuleGenerationCount();
		const factory = () => undefined;
		await extensionModuleImporter(async () => importer);
		rememberExtensionFactory(entry, factory, importer);

		// When: the same source is requested again.
		const reused = cachedExtensionFactory(entry);
		await extensionModuleImporter(async () => {
			throw new Error("must not compile a second generation");
		});

		// Then
		expect(reused).toBe(factory);
		expect(extensionModuleGenerationCount() - before).toBe(1);
	});

	// senpi#6256: every cached lookup (one per extension per session open) re-hashed the whole compiled graph.
	it("re-reads no compiled source on a warm lookup, and still drops the generation on a later edit", async () => {
		// Given: a generation whose two sources settled long before the clock reads them.
		const root = fixtureRoot();
		const entry = writeSource(join(root, "extension.ts"), "export default () => {};\n");
		const dependency = writeSource(join(root, "dependency.ts"), "export const value = 1;\n");
		const { importer } = fakeImporter([entry, dependency]);
		const factory = () => undefined;
		await extensionModuleImporter(async () => importer);
		rememberExtensionFactory(entry, factory, importer);
		vi.useFakeTimers({ toFake: ["Date"] });
		vi.setSystemTime(Date.now() + 60_000);
		expect(cachedExtensionFactory(entry)).toBe(factory);
		const readsBefore = readsOf([entry, dependency]);

		// When: the next session opens.
		const warm = cachedExtensionFactory(entry);

		// Then: served from the proven sources without reading either one again.
		expect(warm).toBe(factory);
		expect(readsOf([entry, dependency]) - readsBefore).toBe(0);

		// When: the dependency is edited after it was proven.
		writeSource(dependency, "export const value = 22;\n");

		// Then
		expect(cachedExtensionFactory(entry)).toBeUndefined();
	});

	// senpi#6256 review: the 2 s racy-timestamp rule. A source modified that recently may still take a same-tick write
	// that leaves every timestamp unchanged, so it is re-hashed on every lookup until it settles.
	it("never remembers a source modified within the last 2 s, so every lookup re-reads it", async () => {
		// Given: a generation whose sources were written just now.
		const root = fixtureRoot();
		const entry = writeSource(join(root, "extension.ts"), "export default () => {};\n");
		const dependency = writeSource(join(root, "dependency.ts"), "export const value = 1;\n");
		pinMtime(entry);
		pinMtime(dependency);
		const { importer } = fakeImporter([entry, dependency]);
		const factory = () => undefined;
		await extensionModuleImporter(async () => importer);
		rememberExtensionFactory(entry, factory, importer);
		const newestCtimeMs = Math.max(statSync(entry).ctimeMs, statSync(dependency).ctimeMs);
		vi.useFakeTimers({ toFake: ["Date"] });
		vi.setSystemTime(newestCtimeMs + 500);
		expect(cachedExtensionFactory(entry)).toBe(factory);
		const readsBefore = readsOf([entry, dependency]);

		// When
		const again = cachedExtensionFactory(entry);

		// Then: both sources were hashed again, not served from a remembered identity.
		expect(again).toBe(factory);
		expect(readsOf([entry, dependency]) - readsBefore).toBe(2);

		// When: a same-size edit that puts the mtime back.
		writeSource(dependency, "export const value = 2;\n");
		pinMtime(dependency);

		// Then
		expect(cachedExtensionFactory(entry)).toBeUndefined();
	});

	// senpi#6256 review: ctime is part of the remembered identity because userland cannot set it back.
	it("drops a remembered generation on a same-size edit whose mtime was restored", async () => {
		// Given: sources proven and remembered (their timestamps are long settled by the clock below).
		const root = fixtureRoot();
		const entry = writeSource(join(root, "extension.ts"), "export default () => {};\n");
		const dependency = writeSource(join(root, "dependency.ts"), "export const value = 1;\n");
		pinMtime(entry);
		pinMtime(dependency);
		const { importer } = fakeImporter([entry, dependency]);
		const factory = () => undefined;
		await extensionModuleImporter(async () => importer);
		rememberExtensionFactory(entry, factory, importer);
		vi.useFakeTimers({ toFake: ["Date"] });
		vi.setSystemTime(Date.now() + 60_000);
		expect(cachedExtensionFactory(entry)).toBe(factory);
		const readsBefore = readsOf([entry, dependency]);
		expect(cachedExtensionFactory(entry)).toBe(factory);
		expect(readsOf([entry, dependency]) - readsBefore).toBe(0);
		const proven = statSync(dependency, { bigint: true });
		untilFilesystemClockPasses(root, proven.ctimeNs);

		// When: same size, same inode, mtime restored to the exact nanosecond - only ctime moves.
		writeSource(dependency, "export const value = 2;\n");
		pinMtime(dependency);
		const edited = statSync(dependency, { bigint: true });
		expect([edited.size, edited.ino, edited.mtimeNs]).toEqual([proven.size, proven.ino, proven.mtimeNs]);
		expect(edited.ctimeNs).not.toBe(proven.ctimeNs);

		// Then
		expect(cachedExtensionFactory(entry)).toBeUndefined();
	});

	it("drops the generation when the entry source changes", async () => {
		// Given
		const root = fixtureRoot();
		const entry = writeSource(join(root, "extension.ts"), "export default () => {};\n");
		const { importer, state } = fakeImporter([entry]);
		await extensionModuleImporter(async () => importer);
		rememberExtensionFactory(entry, () => undefined, importer);

		// When
		writeSource(entry, "export default () => 1;\n");
		touchForward(entry);

		// Then: the stale generation is no longer served, and its graph is left runnable for the
		// sessions still holding factories from it.
		expect(cachedExtensionFactory(entry)).toBeUndefined();
		expect(state.disposed).toBe(0);
	});

	it("drops the generation when a compiled dependency changes", async () => {
		// Given
		const root = fixtureRoot();
		const entry = writeSource(join(root, "extension.ts"), "export default () => {};\n");
		const dependency = writeSource(join(root, "dependency.ts"), "export const value = 1;\n");
		const { importer } = fakeImporter([entry, dependency]);
		await extensionModuleImporter(async () => importer);
		rememberExtensionFactory(entry, () => undefined, importer);

		// When: only the dependency is edited.
		writeSource(dependency, "export const value = 2;\n");
		touchForward(dependency);

		// Then
		expect(cachedExtensionFactory(entry)).toBeUndefined();
	});

	it("drops the generation when a compiled source disappears", async () => {
		// Given
		const root = fixtureRoot();
		const entry = writeSource(join(root, "extension.ts"), "export default () => {};\n");
		const dependency = writeSource(join(root, "dependency.ts"), "export const value = 1;\n");
		const { importer } = fakeImporter([entry, dependency]);
		await extensionModuleImporter(async () => importer);
		rememberExtensionFactory(entry, () => undefined, importer);

		// When
		rmSync(dependency);

		// Then
		expect(cachedExtensionFactory(entry)).toBeUndefined();
	});

	it("ignores a factory compiled by a generation that was already dropped", async () => {
		// Given: a load in flight under one importer while a source change drops that generation.
		const root = fixtureRoot();
		const entry = writeSource(join(root, "extension.ts"), "export default () => {};\n");
		const inFlight = fakeImporter([entry]);
		await extensionModuleImporter(async () => inFlight.importer);
		rememberExtensionFactory(entry, () => undefined, inFlight.importer);
		writeSource(entry, "export default () => 1;\n");
		touchForward(entry);
		expect(cachedExtensionFactory(entry)).toBeUndefined();
		const successor = fakeImporter([entry]);
		await extensionModuleImporter(async () => successor.importer);

		// When: the in-flight load files its result after the swap.
		const staleFactory = () => undefined;
		rememberExtensionFactory(entry, staleFactory, inFlight.importer);

		// Then: the successor generation never serves bytes it did not compile.
		expect(cachedExtensionFactory(entry)).toBeUndefined();
	});

	it("never caches an importer that cannot report its compiled sources", async () => {
		// Given: the jiti path, whose graph cannot be checked for staleness.
		const root = fixtureRoot();
		const entry = writeSource(join(root, "extension.ts"), "export default () => {};\n");
		const { importer } = fakeImporter([entry], { reportsFiles: false });
		await extensionModuleImporter(async () => importer);

		// When
		rememberExtensionFactory(entry, () => undefined, importer);

		// Then
		expect(cachedExtensionFactory(entry)).toBeUndefined();
	});
});

describe("mount classification for stat-identity trust (#6261)", () => {
	it("trusts only known local Linux filesystems", () => {
		for (const local of [0xef53, 0x58465342, 0x9123683e, 0x01021994, 0x794c7630]) {
			expect(attributesReflectWrites("linux", local)).toBe(true);
		}
		for (const untrusted of [0x6969, 0x65735546, 0xff534d42, 0, 2]) {
			expect(attributesReflectWrites("linux", untrusted)).toBe(false);
		}
	});

	it("trusts no statfs type off Linux, where it names no stable filesystem kind", () => {
		for (const platform of ["darwin", "win32", "freebsd"] as const) {
			for (const type of [0, 2, 0x1a, 0xef53]) expect(attributesReflectWrites(platform, type)).toBe(false);
		}
	});
});
