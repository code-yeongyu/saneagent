import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { createEventBus } from "../src/core/event-bus.ts";
import { builtinExtensions, globalDefaultExtensionFactories } from "../src/core/extensions/builtin/index.ts";
import { BUILTIN_EXTENSION_COMMAND_NAMES } from "../src/core/extensions/builtin/command-names.ts";
import { createExtensionRuntime, loadExtensionFromFactory } from "../src/core/extensions/loader.ts";

const cwd = mkdtempSync(join(tmpdir(), "builtin-command-names-"));
afterAll(() => rmSync(cwd, { recursive: true, force: true }));

describe("builtin extension command names (senpi#7691)", () => {
	it("#given every builtin factory loaded as the engine loads it #then the exported list names exactly their commands", async () => {
		const factories = [
			...builtinExtensions.map((entry) => entry.factory),
			...Object.values(globalDefaultExtensionFactories),
		];
		const registered = new Set<string>();
		for (const factory of factories) {
			const extension = await loadExtensionFromFactory(factory, cwd, createEventBus(), createExtensionRuntime());
			for (const name of extension.commands.keys()) registered.add(name);
		}
		expect([...registered].sort()).toEqual([...BUILTIN_EXTENSION_COMMAND_NAMES].sort());
	});
});
