import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import lockfile from "proper-lockfile";
import { afterEach, describe, expect, it } from "vitest";
import { FileHookStateStorage } from "../../../src/core/extensions/builtin/hooks/trust-storage.ts";

const createdDirs: string[] = [];

afterEach(() => {
	for (const dir of createdDirs.splice(0)) {
		rmSync(dir, { recursive: true, force: true });
	}
});

function observedStorage(agentDir: string, cwd: string) {
	const locked: string[] = [];
	const storage = new FileHookStateStorage({
		agentDir,
		cwd,
		acquireLock: (path) => {
			locked.push(path);
			return lockfile.lockSync(dirname(path), { realpath: false, lockfilePath: `${path}.lock` });
		},
	});
	return { storage, locked };
}

function sessionDirs() {
	const root = mkdtempSync(join(tmpdir(), "senpi-hooks-trust-5096-"));
	createdDirs.push(root);
	const agentDir = join(root, "agent");
	const cwd = join(root, "repo");
	mkdirSync(agentDir, { recursive: true });
	mkdirSync(join(cwd, ".senpi"), { recursive: true });
	return { agentDir, cwd };
}

describe("trust storage read without a state file (senpi#5096)", () => {
	it("takes no lock and writes nothing when the state file is absent but its directory exists", () => {
		// Given: a normal session with no trusted hooks: both state directories exist, neither holds hooks-state.json.
		const { agentDir, cwd } = sessionDirs();
		const beforeAgent = readdirSync(agentDir).sort();
		const beforeProject = readdirSync(join(cwd, ".senpi")).sort();
		const { storage, locked } = observedStorage(agentDir, cwd);

		// When
		const globalState = storage.read("global");
		const projectState = storage.read("project");

		// Then: empty trust, no lock taken, and no new files.
		expect(globalState).toEqual({ version: 1, hooks: {} });
		expect(projectState).toEqual({ version: 1, hooks: {} });
		expect(locked).toEqual([]);
		expect(readdirSync(agentDir).sort()).toEqual(beforeAgent);
		expect(readdirSync(join(cwd, ".senpi")).sort()).toEqual(beforeProject);
	});

	it("still revalidates an unreadable snapshot under the lock when the state file exists", () => {
		// Given: a state file that does not parse as a snapshot.
		const { agentDir, cwd } = sessionDirs();
		const statePath = join(agentDir, "hooks-state.json");
		writeFileSync(statePath, "{ malformed", "utf-8");
		const { storage, locked } = observedStorage(agentDir, cwd);

		// When / Then: the read revalidates under the lock once and authorizes nothing.
		expect(storage.read("global")).toEqual({ version: 1, hooks: {} });
		expect(locked).toEqual([statePath]);
	});
});
