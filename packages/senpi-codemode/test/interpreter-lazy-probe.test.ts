import { chmodSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { defaultCodemodeSettings } from "../src/config/settings.ts";
import { createRuntime } from "../src/extension/runtime-factory.ts";
import { createInterpreterDetector, createInterpreterProbeCache } from "../src/interpreters/detect.ts";
import { formatRuntimeBadge } from "../src/tool/runtime-label.ts";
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
		writeFileSync(join(dir, ".senpi", "codemode.json"), JSON.stringify({ languages: { py: true } }), "utf8");
		let probeCalls = 0;

		const detector = createInterpreterDetector({
			platform: "linux",
			resolveCommandPath: (command) => (command === "python3" ? fakePy : undefined),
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
		const pyRuntime = runtime.runtimes.py;
		expect(pyRuntime).toBeDefined();
		if (pyRuntime === undefined) throw new Error("expected py runtime");
		const coldBadge = formatRuntimeBadge("py", pyRuntime);
		expect(coldBadge.startsWith(",")).toBe(false);
		expect(coldBadge).toContain("python3");
	});

	it("does not cache transient probe failures or rejections and isolates detect() from detectExplicit()", async () => {
		const dir = mkdtempSync(join(tmpdir(), "senpi-l10-neg-"));
		tempDirs.push(dir);
		const fakePy = makeFakeExecutable(dir, "python3");
		const sharedCache = createInterpreterProbeCache();

		// 1. Rejected probe is evicted rather than permanently poisoning the cache.
		let attempts = 0;
		await expect(
			sharedCache.getOrProbe(fakePy, [], async () => {
				attempts += 1;
				throw new Error("boom");
			}),
		).rejects.toThrow("boom");
		const afterReject = await sharedCache.getOrProbe(fakePy, [], async () => {
			attempts += 1;
			return { ok: false, detail: "timed out" };
		});
		expect(afterReject.ok).toBe(false);
		// 2. Transient failure is not permanently cached: next attempt retries and succeeds.
		const recovered = await sharedCache.getOrProbe(fakePy, [], async () => {
			attempts += 1;
			return { ok: true, version: "3.13.5" };
		});
		expect(recovered).toEqual({ ok: true, version: "3.13.5" });
		expect(attempts).toBe(3);

		// 3. detect() and detectExplicit() keep their own path and failure reasons.
		const detector = createInterpreterDetector({
			platform: "linux",
			resolveCommandPath: (command) => (command === "python3" || command === fakePy ? fakePy : undefined),
			execFile: async () => ({ stdout: "Python 3.13.5\n", stderr: "" }),
			sharedCache,
		});
		const fromPath = await detector.detect("py");
		const fromExplicit = await detector.detectExplicit(fakePy);
		expect(fromPath).toEqual({ ok: true, path: "python3", version: "3.13.5", resolvedPath: fakePy });
		expect(fromExplicit).toEqual({ ok: true, path: fakePy, version: "3.13.5", resolvedPath: fakePy });

		const failingDetector = createInterpreterDetector({
			platform: "linux",
			resolveCommandPath: (command) => (command === "python3" || command === fakePy ? fakePy : undefined),
			execFile: async () => {
				throw new Error("ETIMEDOUT");
			},
			sharedCache: createInterpreterProbeCache(),
		});
		const failedPath = await failingDetector.detect("py");
		const failedExplicit = await failingDetector.detectExplicit(fakePy);
		expect(failedPath).toEqual({ ok: false });
		expect(failedExplicit.ok).toBe(false);
		if (!failedExplicit.ok) expect(failedExplicit.reason).toContain(`languages.pyInterpreter "${fakePy}"`);
	});

	it("refreshes runtime.runtimes.py and resolves PythonEnvironments lazily past failing stubs", async () => {
		const dir = mkdtempSync(join(tmpdir(), "senpi-l10-refresh-"));
		tempDirs.push(dir);
		const stubPy = makeFakeExecutable(dir, "python.exe");
		const realPy = makeFakeExecutable(dir, "py.exe");
		mkdirSync(join(dir, ".senpi"), { recursive: true });
		writeFileSync(join(dir, ".senpi", "codemode.json"), JSON.stringify({ languages: { py: true } }), "utf8");
		let capturedOnResolved:
			| ((lang: "py" | "rb" | "jl", det: { ok: true; path: string; version: string; resolvedPath?: string }) => void)
			| undefined;

		const detector = createInterpreterDetector({
			platform: "win32",
			resolveCommandPath: (command) => (command === "python" ? stubPy : command === "py" ? realPy : undefined),
			execFile: async (command) => {
				if (command === "python") throw new Error("Microsoft Store stub");
				return { stdout: "Python 3.13.4\n", stderr: "" };
			},
			sharedCache: createInterpreterProbeCache(),
		});

		const ctx = {
			...fakeExtensionContext(),
			cwd: dir,
			agentDir: dir,
			sessionManager: {
				...fakeExtensionContext().sessionManager,
				getSessionId: () => "l10-win",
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
			{ sessionId: "l10-win" },
			async () => {
				throw new Error("unused");
			},
			{
				detector,
				createSessionManager: (opts) => {
					capturedOnResolved = opts.onInterpreterResolved;
					return {
						getKernel: async () => {
							throw new Error("unused");
						},
						dispose: async () => {},
						complete: async () => {
							throw new Error("unused");
						},
					};
				},
			},
		);

		// Cold peek has empty version and renders without leading comma.
		const coldPy = runtime.runtimes.py;
		expect(coldPy?.version).toBe("");
		if (coldPy === undefined) throw new Error("expected py runtime");
		expect(formatRuntimeBadge("py", coldPy).startsWith(",")).toBe(false);

		// Lazy detection falls through the failing stub to py -3 and updates runtime.runtimes.py.
		const detected = await detector.detect("py");
		expect(detected).toEqual({ ok: true, path: "py -3", version: "3.13.4", resolvedPath: realPy });
		if (detected.ok) capturedOnResolved?.("py", detected);
		const warmPy = runtime.runtimes.py;
		expect(warmPy?.version).toBe("3.13.4");
		if (warmPy === undefined) throw new Error("expected refreshed py runtime");
		expect(formatRuntimeBadge("py", warmPy)).toContain("3.13.4");
		expect(runtime.pythonEnvironments).toBeDefined();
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
