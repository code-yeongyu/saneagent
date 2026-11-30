import { mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { readHelpFlagsCache, type StatInput, writeHelpFlagsCache } from "../../../src/cli/help-flags-cache.ts";

// senpi#4561: on a filesystem whose clock is coarser than the write (FAT, HFS+), a change made in the
// same tick as the cache write leaves mtime, ctime and size unchanged. The stat below reports the
// timestamps the coarse clock would, frozen at the tick of the write.
function coarseClockStat(frozenAt: number): StatInput {
	return (path) => {
		const stats = statSync(path);
		return Object.assign(Object.create(Object.getPrototypeOf(stats)), stats, {
			mtimeMs: frozenAt,
			ctimeMs: frozenAt,
		});
	};
}

let hostDir: string;

beforeEach(() => {
	hostDir = mkdtempSync(join(tmpdir(), "senpi-4561-"));
});

afterEach(() => {
	rmSync(hostDir, { recursive: true, force: true });
});

it("rejects a same-tick same-size edit and a same-tick new extension on a coarse clock", () => {
	const agentDir = join(hostDir, "agent");
	const projectDir = join(hostDir, "project");
	const extensionsDir = join(agentDir, "extensions");
	const extensionPath = join(extensionsDir, "probe.js");
	mkdirSync(extensionsDir, { recursive: true });
	mkdirSync(projectDir, { recursive: true });
	writeFileSync(extensionPath, "export default function alpha() {}\n");
	const scope = { cwd: projectDir, agentDir, cliExtensionPaths: [], noExtensions: false, projectTrusted: true };
	const flags = [{ name: "probe", type: "boolean" as const, default: false, extensionPath }];
	const stat = coarseClockStat(Date.now());

	writeHelpFlagsCache({ scope, flags, extensionPaths: [extensionPath], stat });
	expect(readHelpFlagsCache(scope, stat)).toEqual(flags);

	writeFileSync(extensionPath, "export default function omega() {}\n");
	expect(readHelpFlagsCache(scope, stat)).toBeUndefined();

	writeHelpFlagsCache({ scope, flags, extensionPaths: [extensionPath], stat });
	writeFileSync(join(extensionsDir, "probe-2.js"), "export default function beta() {}\n");
	expect(readHelpFlagsCache(scope, stat)).toBeUndefined();
});
