import { chmodSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { defaultCodemodeSettings } from "../src/config/settings.ts";
import { createRuntime } from "../src/extension/runtime-factory.ts";
import { createInterpreterDetector, createInterpreterProbeCache } from "../src/interpreters/detect.ts";
import { fakeExtensionContext } from "./eval/fakes.ts";

const tempDirs: string[] = [];

afterEach(() => {
	for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeFakeExecutable(dir: string, name: string): string {
	const file = join(dir, name);
	writeFileSync(file, "#!/bin/sh\necho 'Python 3.13.2'\n", "utf8");
	chmodSync(file, 0o755);
	return file;
}

describe("L10 lazy and (path, mtime)-cached interpreter detection (senpi#8072)", () => {
	it("spawns zero interpreter probe processes during createRuntime / session_start", async () => {
		const dir = mkdtempSync(join(tmpdir(), "senpi-l10-start-"));
		tempDirs.push(dir);
		const fakePy = makeFakeExecutable(dir, "python3");
		mkdirSync(join(dir, ".senpi"), { recursive: true });
		writeFileSync(
			join(dir, ".senpi", "codemode.json"),
			JSON.stringify({ languages: { py: true, pyInterpreter: fakePy } }),
			"utf8",
		);
		let probeCalls = 0;

		const detector = createInterpreterDetector({
			platform: "linux",
			resolveCommandPath: (command) => (command === "python3" || command === fakePy ? fakePy : undefined),
			execFile: async () => {
				probeCalls += 1;
				return { stdout: "Python 3.13.2\n", stderr: "" };
			},
		});

		const ctx = {
			...fakeExtensionContext(),
			cwd: dir,
			agentDir: dir,
			sessionManager: {
				...fakeExtensionContext().sessionManager,
				getSessionId: () => "l10-start",
				getSessionFile: () => undefined,
			},
		};
		const runtime = await createRuntime(
			{
				executeTool: async () => ({ content: [{ type: "text", text: "ok" }], details: {} }),
				getActiveTools: () => ["read"],
				getAllTools: () => [],
			},
			ctx,
			{ sessionId: "l10-start" },
			async () => {
				throw new Error("unused");
			},
			{
				detector,
				createSessionManager: () => ({
					getKernel: async () => {
						throw new Error("unused");
					},
					dispose: async () => {},
					complete: async () => {
						throw new Error("unused");
					},
				}),
			},
		);

		expect(probeCalls).toBe(0);
		expect(runtime.enabledLanguages.py).toBe(true);
		expect(runtime.enabledLanguages.js).toBe(true);
	});

	it("probes at most once per (path, mtime) across sessions and child sessions, and re-probes on mtime change", async () => {
		const dir = mkdtempSync(join(tmpdir(), "senpi-l10-cache-"));
		tempDirs.push(dir);
		const fakePy = makeFakeExecutable(dir, "python3");
		let probeCalls = 0;
		const sharedCache = createInterpreterProbeCache();

		const makeDetector = () =>
			createInterpreterDetector({
				platform: "linux",
				resolveCommandPath: (command) => (command === "python3" ? fakePy : undefined),
				execFile: async () => {
					probeCalls += 1;
					return { stdout: `Python 3.13.${probeCalls}\n`, stderr: "" };
				},
				sharedCache,
			});

		const parent = makeDetector();
		const first = await parent.detect("py");
		expect(first.ok).toBe(true);
		expect(probeCalls).toBe(1);

		const child = makeDetector();
		const second = await child.detect("py");
		expect(second).toEqual(first);
		expect(probeCalls).toBe(1);

		const bumped = new Date(Date.now() + 60_000);
		utimesSync(fakePy, bumped, bumped);
		const afterBump = makeDetector();
		const third = await afterBump.detect("py");
		expect(third.ok).toBe(true);
		expect(probeCalls).toBe(2);

		expect(defaultCodemodeSettings.languages.py).toBe(true);
	});
});
