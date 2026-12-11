import { execFileSync } from "node:child_process";
import {
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	statfsSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { attributesReflectWrites } from "../../src/core/extensions/extension-source-identity.ts";
import { pinMtime, untilFilesystemClockPasses } from "./source-clock.ts";

const importerPath = fileURLToPath(new URL("../../src/core/extensions/bun-extension-importer.ts", import.meta.url));
const roots: string[] = [];

// Windows forbids '?' in file names; spaces, '#' and '%' still exercise URL escaping.
function fixture(source: string, prefix = `senpi-extension # % ${process.platform === "win32" ? "" : "? "}`): string {
	const root = mkdtempSync(join(tmpdir(), prefix));
	roots.push(root);
	writeFileSync(join(root, "extension.ts"), source);
	return root;
}

function packageFixture(root: string, name: string, source: string): void {
	const directory = join(root, "node_modules", name);
	mkdirSync(directory, { recursive: true });
	writeFileSync(join(directory, "package.json"), JSON.stringify({ type: "module", exports: "./index.js" }));
	writeFileSync(join(directory, "index.js"), source);
}

function run(root: string, scenario: string): void {
	execFileSync(
		"bun",
		[
			"--eval",
			`
import assert from "node:assert/strict";
import { realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createBunExtensionImporter } from ${JSON.stringify(importerPath)};
const root = ${JSON.stringify(root)};
const entry = join(root, "extension.ts");
${scenario}
`,
		],
		{ cwd: root, encoding: "utf8", timeout: 15_000 },
	);
}

afterEach(() => {
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("native Bun extension importer", () => {
	it("preserves host object identity when virtual exports round-trip through an extension", () => {
		// Given: a shadow package whose exports must lose to the host namespace.
		const root = fixture(
			'import { token, identity } from "extension-host"; export default () => identity(token);',
			"senpi-host-identity-",
		);
		packageFixture(root, "extension-host", "export const token = {}; export const identity = value => value;");
		// When: import and invoke a real TypeScript extension through Bun.
		run(
			root,
			`
const token = {};
const importer = await createBunExtensionImporter({ "extension-host": { token, identity: value => value } });
const factory = await importer.import(entry, { default: true });
// Then: no serialization or duplicate host namespace.
assert.equal(factory(), token, "host-identity-mismatch");
`,
		);
	});

	it("isolates the full local graph when two importer batches load the same root", () => {
		// Given: a local TypeScript dependency with an identity-bearing export.
		const root = fixture('import { token } from "./helper.ts"; export default () => token;');
		writeFileSync(join(root, "helper.ts"), "export const token: object = {};\n");
		// When: create independent batches, including overlapping imports.
		run(
			root,
			`
const first = await createBunExtensionImporter({});
const second = await createBunExtensionImporter({});
const [a, b] = await Promise.all([first.import(entry, { default: true }), second.import(entry, { default: true })]);
// Then: cache-busting only the root cannot satisfy this assertion.
assert.notEqual(a(), b());
`,
		);
	});

	it("observes helper edits when a fresh generation reloads unchanged extension source", () => {
		// Given: the root remains unchanged across reload.
		const root = fixture('import { value } from "./helper.ts"; export default () => value;');
		writeFileSync(join(root, "helper.ts"), 'export const value: string = "before";\n');
		// When: change only the dependency between importer batches.
		run(
			root,
			`
const first = await createBunExtensionImporter({});
const before = await first.import(entry, { default: true });
writeFileSync(join(root, "helper.ts"), 'export const value: string = "after";');
const second = await createBunExtensionImporter({});
const after = await second.import(entry, { default: true });
// Then: fresh dependency evaluation, with the old generation intact.
assert.equal(before(), "before");
assert.equal(after(), "after");
`,
		);
	});

	// senpi#3716 host-start latency: a fresh host must reuse the prepared source a previous process wrote, without
	// transpiling, and must still honour per-generation isolation and today's module resolution.
	it("serves unchanged sources from the prepared-source cache across processes and revalidates resolution", () => {
		// Given: an extension with a local helper and a package dependency, and a cache directory.
		const root = fixture(
			'import { value } from "./helper.ts"; import { dep } from "dep"; export default () => [value, dep];',
		);
		writeFileSync(join(root, "helper.ts"), 'export const value: string = "helper";\n');
		packageFixture(root, "dep", 'export const dep = "first";');
		writeFileSync(join(root, "node_modules", "dep", "second.js"), 'export const dep = "second";');
		const cache = (session: string) => `
const cacheDir = join(root, "prepared-cache");
${session}`;
		// When: one process fills the cache, and later processes load with transpiling disabled.
		run(
			root,
			cache(`
const importer = await createBunExtensionImporter({}, {}, { preparedCache: { dir: cacheDir, release: "test" } });
assert.deepEqual((await importer.import(entry, { default: true }))(), ["helper", "first"]);
`),
		);
		run(
			root,
			cache(`
Bun.Transpiler = class { constructor() { throw new Error("transpiled despite a valid cache entry"); } };
const first = await createBunExtensionImporter({}, {}, { preparedCache: { dir: cacheDir, release: "test" } });
const second = await createBunExtensionImporter({}, {}, { preparedCache: { dir: cacheDir, release: "test" } });
const one = await first.import(entry, { default: true });
const two = await second.import(entry, { default: true });
// Then: both generations load from the cache, each with its own module graph.
assert.deepEqual(one(), ["helper", "first"]);
assert.deepEqual(two(), ["helper", "first"]);
assert.notEqual(one, two);
`),
		);
		// When: the package now resolves elsewhere while the extension source stays byte-identical.
		writeFileSync(
			join(root, "node_modules", "dep", "package.json"),
			JSON.stringify({ type: "module", exports: "./second.js" }),
		);
		run(
			root,
			cache(`
const importer = await createBunExtensionImporter({}, {}, { preparedCache: { dir: cacheDir, release: "test" } });
// Then: the stale entry is not trusted; the edge resolves to the new target.
assert.deepEqual((await importer.import(entry, { default: true }))(), ["helper", "second"]);
`),
		);
	});

	// senpi#3726: a warm host start re-hashed every extension source to find its prepared entry. A source whose stat
	// identity is the one the entry recorded is served without hashing it; any edit still misses. The fast path holds
	// only where stat attributes reflect every write (senpi#6261); elsewhere (Windows, macOS, network mounts) the
	// warm start re-hashes, so the entry whose digest no longer matches is prepared again.
	it("recognises an unchanged source by its stat identity on a warm start where stat is trusted, and re-hashes it elsewhere", () => {
		// Given: an extension whose cache entry was written a minute after its last edit (past the racy window).
		const root = fixture('export default () => "first";');
		const entry = join(root, "extension.ts");
		// A whole-second mtime, so restoring it after the edit below leaves `mtimeNs` byte-identical.
		pinMtime(entry);
		const cacheDir = join(root, "prepared-cache");
		const later = `const realNow = Date.now;
Date.now = () => realNow() + 60_000;
const importer = await createBunExtensionImporter({}, {}, { preparedCache: { dir: ${JSON.stringify(cacheDir)}, release: "test" } });`;
		run(root, `${later}\nassert.equal((await importer.import(entry, { default: true }))(), "first");`);
		// No content digest matches the entries now, so only the stat identity can say the source is unchanged.
		for (const name of readdirSync(cacheDir)) {
			const path = join(cacheDir, name);
			writeFileSync(
				path,
				JSON.stringify({ ...JSON.parse(readFileSync(path, "utf8")), fingerprint: "0".repeat(64) }),
			);
		}

		// When / Then: a warm start serves the entry without preparing the source again on a trusted filesystem, and
		// hashes (so misses the zeroed digest and prepares again) on any other.
		const statTrusted = attributesReflectWrites(process.platform, statfsSync(root).type);
		run(
			root,
			`let prepared = 0;
const RealTranspiler = Bun.Transpiler;
Bun.Transpiler = new Proxy(RealTranspiler, { construct(target, args) { prepared++; return Reflect.construct(target, args); } });
${later}
assert.equal((await importer.import(entry, { default: true }))(), "first");
assert.equal(prepared > 0, ${!statTrusted}, ${JSON.stringify(statTrusted ? "re-prepared an unchanged source" : "served a mismatched entry without hashing the source")});`,
		);

		// When: a same-size edit restores the old mtime, once the filesystem clock has passed the recorded ctime.
		const before = statSync(entry, { bigint: true });
		untilFilesystemClockPasses(root, before.ctimeNs);
		writeFileSync(entry, 'export default () => "other";');
		pinMtime(entry);
		const after = statSync(entry, { bigint: true });
		expect([after.size, after.ino, after.mtimeNs]).toEqual([before.size, before.ino, before.mtimeNs]);
		expect(after.ctimeNs).not.toBe(before.ctimeNs);

		// Then: only the moved ctime tells the edit apart; it misses the fast path and the new source loads.
		run(root, `${later}\nassert.equal((await importer.import(entry, { default: true }))(), "other");`);
	});

	it("shares static and computed dynamic relative imports within a generation", () => {
		// Given: the dynamic specifier cannot be statically rewritten by a bundler.
		const root = fixture(`import * as helper from "./helper.ts";
export default async (name: string) => [helper, await import(name)];`);
		writeFileSync(join(root, "helper.ts"), "export const token = {};\n");
		// When: invoke after both generations have registered their hooks.
		run(
			root,
			`
const first = await createBunExtensionImporter({});
const factory = await first.import(entry, { default: true });
await createBunExtensionImporter({});
const [staticModule, dynamicModule] = await factory("./helper.ts");
// Then: dynamic resolution retains its importing generation, not the latest one.
assert.equal(staticModule, dynamicModule);
`,
		);
	});

	it("preserves real import metadata when paths contain URL-special characters", () => {
		// Given: metadata appears both as direct properties and as the complete object.
		const root = fixture(
			"export default () => [import.meta.url, import.meta.path, import.meta.dir, import.meta, import.meta.filename, import.meta.dirname];",
		);
		// When
		run(
			root,
			`
const importer = await createBunExtensionImporter({});
const factory = await importer.import(entry, { default: true });
const [url, path, dir, meta, filename, dirname] = factory();
// Then
assert.equal(url, pathToFileURL(realpathSync(entry)).href);
assert.equal(path, realpathSync(entry));
assert.equal(dir, realpathSync(root));
assert.equal(meta.url, url);
assert.equal(meta.path, path);
// Node >= 20.11 and Bun: filename/dirname are the decoded file path of url and its directory (#4766).
assert.equal(filename, fileURLToPath(url));
assert.equal(dirname, realpathSync(root));
assert.equal(meta.filename, filename);
assert.equal(meta.dirname, dirname);
`,
		);
	});

	it("resolves packages from the importing directory while leaving builtins native", () => {
		// Given: an external package reachable only from the fixture's node_modules.
		const root = fixture(
			'import { value } from "local-package"; import { readFileSync } from "node:fs"; export default () => ({ value, readFileSync });',
		);
		packageFixture(root, "local-package", 'export { value } from "./nested.js";');
		writeFileSync(join(root, "node_modules/local-package/nested.js"), "export const value = 73;");
		// When / Then
		run(
			root,
			`
const { readFileSync } = await import("node:fs");
const importer = await createBunExtensionImporter({});
const factory = await importer.import(entry, { default: true });
assert.equal(factory().value, 73);
assert.equal(factory().readFileSync, readFileSync);
`,
		);
	});

	it("shares root identity when a JavaScript helper imports the TypeScript entry back", () => {
		// Given: a cycle through realpath resolution (including a symlinked temp directory).
		const root = fixture(
			'import { getToken } from "./helper.js"; export const token = {}; export default () => [token, getToken()];',
		);
		writeFileSync(
			join(root, "helper.js"),
			'import { token } from "./extension.ts"; export const getToken = () => token;',
		);
		// When / Then
		run(
			root,
			`
const importer = await createBunExtensionImporter({});
const factory = await importer.import(entry, { default: true });
const [rootToken, helperToken] = factory();
assert.equal(rootToken, helperToken);
`,
		);
	});

	it("loads synchronous CommonJS dependency chains without changing require ordering", () => {
		// Given: native require cannot wait for an asynchronous runtime onLoad hook.
		const root = fixture('const helper = require("./helper.cjs"); export default () => helper();');
		writeFileSync(join(root, "helper.cjs"), 'const { value } = require("./leaf.cjs"); module.exports = () => value;');
		writeFileSync(join(root, "leaf.cjs"), "exports.value = 83;");
		// When / Then
		run(
			root,
			`
const importer = await createBunExtensionImporter({});
const factory = await importer.import(entry, { default: true });
assert.equal(factory(), 83);
`,
		);
	});

	it("accepts a shebang when transpiling a TypeScript extension", () => {
		// Given
		const root = fixture("#!/usr/bin/env bun\nexport default () => 91;");
		// When / Then
		run(
			root,
			`
const importer = await createBunExtensionImporter({});
const factory = await importer.import(entry, { default: true });
assert.equal(factory(), 91);
`,
		);
	});

	it("defers optional dynamic dependency resolution until the import is executed", () => {
		// Given: an unavailable optional dependency behind a runtime condition.
		const root = fixture('export default (enabled: boolean) => enabled ? import("./optional-missing.ts") : 97;');
		// When / Then: transforming the entry must not resolve a disabled import.
		run(
			root,
			`
const importer = await createBunExtensionImporter({});
const factory = await importer.import(entry, { default: true });
assert.equal(factory(false), 97);
`,
		);
	});

	it("binds named, aliased, namespace, and default imports from a CommonJS package (#1807)", () => {
		// Given: a CommonJS dependency, as @mozilla/readability and jsdom ship, imported four ways.
		const root = fixture(`import { Thing, Other as Renamed } from "cjs-lib";
import * as ns from "cjs-lib";
import whole from "cjs-lib";
export default () => [Thing(), Renamed, ns.Other, whole.deflt];`);
		const directory = join(root, "node_modules", "cjs-lib");
		mkdirSync(directory, { recursive: true });
		writeFileSync(join(directory, "package.json"), JSON.stringify({ name: "cjs-lib", main: "index.js" }));
		writeFileSync(
			join(directory, "index.js"),
			'exports.Thing = function Thing() { return "thing"; };\nexports.Other = "other";\nmodule.exports.deflt = "d";\n',
		);
		// When / Then: every binding resolves through module.exports, as Node and plain Bun do.
		run(
			root,
			`
const importer = await createBunExtensionImporter({});
const factory = await importer.import(entry, { default: true });
assert.deepEqual(factory(), ["thing", "other", "other", "d"]);
`,
		);
	});

	it("loads a CommonJS package that reassigns exports and keeps exports aliased to module.exports (#1838)", () => {
		// Given: a dependency that reassigns exports, as whatwg-url and jsdom's generated IDL utils do.
		const root = fixture(`import lib from "cjs-lib";
import { thing } from "cjs-lib";
export default () => [lib.thing, thing, lib.selfIsExports, lib.later];`);
		const directory = join(root, "node_modules", "cjs-lib");
		mkdirSync(directory, { recursive: true });
		writeFileSync(join(directory, "package.json"), JSON.stringify({ name: "cjs-lib", main: "index.js" }));
		writeFileSync(
			join(directory, "index.js"),
			'module.exports = exports = { thing: "reassigned", selfIsExports: this === module.exports };\nexports.later = "late";\n',
		);
		// When / Then: the reassignment reaches every binding and `exports` starts as module.exports, as in Node.
		run(
			root,
			`
const importer = await createBunExtensionImporter({});
const factory = await importer.import(entry, { default: true });
assert.deepEqual(factory(), ["reassigned", "reassigned", true, "late"]);
`,
		);
	});

	it("propagates transform and resolution errors when extension input is malformed", () => {
		// Given
		const root = fixture("export const broken: = ;");
		// When / Then: actual parse rejection, not an apparent successful default export.
		run(
			root,
			`
const importer = await createBunExtensionImporter({});
await assert.rejects(importer.import(entry, { default: true }));
writeFileSync(entry, 'import "./missing.ts"; export default () => {};');
const fresh = await createBunExtensionImporter({});
await assert.rejects(fresh.import(entry, { default: true }));
`,
		);
	});
});
