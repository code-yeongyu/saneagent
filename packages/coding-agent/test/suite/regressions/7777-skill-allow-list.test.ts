// senpi#7777: an allow-list returned from resources_discover is the single gate for the listed skills, whatever their
// source, an extension-contributed skill included; several lists narrow, and a reload starts from none.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { AuthStorage } from "../../../src/core/auth-storage.ts";
import { type ExtensionAPI, ExtensionRunner } from "../../../src/core/extensions/index.ts";
import { DefaultResourceLoader } from "../../../src/core/resource-loader.ts";
import { createInMemoryModelRegistry } from "../../model-runtime-test-utils.ts";
import { createTestExtensionsResult } from "../../utilities.ts";

const directories: string[] = [];
afterEach(() => {
	for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

function skill(root: string, name: string): string {
	const dir = join(root, name);
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, "SKILL.md"), `---\nname: ${name}\ndescription: ${name} skill\n---\n${name}\n`);
	return dir;
}

function workspace() {
	const root = mkdtempSync(join(tmpdir(), "senpi-7777-"));
	directories.push(root);
	const agentDir = join(root, "agent");
	const cwd = join(root, "project");
	mkdirSync(cwd, { recursive: true });
	for (const name of ["own-a", "own-b", "bundled-dev"]) skill(join(agentDir, "skills"), name);
	return { agentDir, cwd, contributed: skill(join(root, "extension"), "contributed-later") };
}

const metadata = (path: string) => ({
	source: "extension:test",
	scope: "temporary" as const,
	origin: "top-level" as const,
	baseDir: path,
});
const names = (loader: DefaultResourceLoader) =>
	loader
		.getSkills()
		.skills.map((entry) => entry.name)
		.toSorted();

describe("the skill allow-list (senpi#7777)", () => {
	it("lists exactly the named skills, an extension-contributed one outside the list hidden", async () => {
		const { agentDir, cwd, contributed } = workspace();
		const loader = new DefaultResourceLoader({ cwd, agentDir });
		await loader.reload();
		loader.extendResources({ skillPaths: [{ path: contributed, metadata: metadata(contributed) }] });
		expect(names(loader)).toEqual(expect.arrayContaining(["bundled-dev", "contributed-later", "own-a", "own-b"]));

		// A name no root, package or extension contributed is not conjured: the list only narrows.
		loader.extendResources({ skillAllowList: ["own-a", "own-b", "never-contributed"] });
		expect(names(loader)).toEqual(["own-a", "own-b"]);
		loader.extendResources({ skillAllowList: ["own-b", "contributed-later"] });
		expect(names(loader)).toEqual(["own-b"]);

		await loader.reload();
		expect(names(loader)).toEqual(expect.arrayContaining(["bundled-dev", "own-a", "own-b"]));
	});

	it("the runner returns the intersection of every list, and nothing when no handler sets one", async () => {
		const { cwd } = workspace();
		const allow = (list: readonly string[]) => (pi: ExtensionAPI) => {
			pi.on("resources_discover", () => ({ skillAllowList: list }));
		};
		const runnerOf = async (factories: Array<(pi: ExtensionAPI) => void>) => {
			const loaded = await createTestExtensionsResult(factories, cwd);
			return new ExtensionRunner(
				loaded.extensions,
				loaded.runtime,
				cwd,
				undefined,
				await createInMemoryModelRegistry(AuthStorage.inMemory()),
			);
		};
		const both = await (
			await runnerOf([allow(["own-a", "own-b"]), allow(["own-b", "x"])])
		).emitResourcesDiscover(cwd, "startup");
		expect(both.skillAllowList).toEqual(["own-b"]);
		const none = await (
			await runnerOf([(pi) => pi.on("resources_discover", () => ({ skillPaths: [] }))])
		).emitResourcesDiscover(cwd, "startup");
		expect(none.skillAllowList).toBeUndefined();
	});
});
