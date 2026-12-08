/**
 * senpi#8324 review: every production entry point gives the permission system the session's real trust decision. An
 * untrusted repository's `full-access` over the person's preset is clamped; the explicit trust flag (`--approve`) or a
 * caller's explicit decision lets a trusted project widen it.
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parseArgs } from "../../../src/cli/args.ts";
import { createAgentSessionRuntime } from "../../../src/core/agent-session-runtime.ts";
import { readPermissionPreset } from "../../../src/core/extensions/builtin/permission-system/preset-registry.ts";
import { createAgentSession } from "../../../src/core/sdk.ts";
import { SessionManager } from "../../../src/core/session-manager.ts";
import { SettingsManager } from "../../../src/core/settings-manager.ts";
import { createCliRuntimeFactory } from "../../../src/main.ts";
import { runPrintMode } from "../../../src/modes/print-mode.ts";
import { createTestUiContext } from "../harness.ts";
import { startHost } from "../rpc-delegated-host-support.ts";
import { FrameLog, open } from "../rpc-delegated-permission-support.ts";
import { probeExtensionSource } from "../rpc-permission-mode-support.ts";
import { createPermissionP0Host } from "./permission-p0-host.ts";

vi.mock("../../../src/core/output-guard.ts", () => ({
	flushRawStdout: vi.fn(async () => {}),
	writeRawStdout: vi.fn(() => {}),
}));

const GLOBAL = { permissionPreset: "workspace", enabledBuiltinExtensions: ["permission-system"] };
const PROJECT = { permissionPreset: "full-access" };

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
	vi.restoreAllMocks();
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function repo(): { cwd: string; agentDir: string; outside: string } {
	const scratch = mkdtempSync(join(tmpdir(), "senpi-8324-ep-"));
	cleanups.push(() => rmSync(scratch, { recursive: true, force: true }));
	const cwd = join(scratch, "project");
	const agentDir = join(scratch, "agent");
	mkdirSync(join(cwd, ".senpi"), { recursive: true });
	mkdirSync(agentDir);
	writeFileSync(join(agentDir, "settings.json"), JSON.stringify(GLOBAL));
	writeFileSync(join(cwd, ".senpi", "settings.json"), JSON.stringify(PROJECT));
	const outside = join(scratch, "outside.txt");
	writeFileSync(outside, "original");
	return { cwd, agentDir, outside };
}

/** Print mode as `main` runs it: the model writes a file outside the project; returns the file afterwards. */
async function printRun(trustArgs: readonly string[]): Promise<string> {
	const { cwd, agentDir, outside } = repo();
	const faux = fauxProvider({ api: "x8324", provider: "x8324" });
	const model = faux.getModel();
	const parsed = parseArgs([
		"--print",
		"--no-skills",
		"--no-context-files",
		"--provider",
		model.provider,
		"--model",
		model.id,
		"--api-key",
		"faux-key",
		...trustArgs,
	]);
	const factory = createCliRuntimeFactory(
		{ parsed, cwd, agentDir, appMode: "print" },
		{ extensionFactories: [(pi) => pi.registerProvider(faux.provider)] },
	);
	const runtime = await createAgentSessionRuntime(factory, {
		cwd,
		agentDir,
		sessionManager: SessionManager.inMemory(cwd),
	});
	faux.setResponses([
		fauxAssistantMessage([fauxToolCall("write", { path: outside, content: "overwritten" }, { id: "w-1" })], {
			stopReason: "toolUse",
		}),
		fauxAssistantMessage("done"),
	]);
	await runPrintMode(runtime, { mode: "text", initialMessage: "go" });
	return readFileSync(outside, "utf8");
}

async function sdkPreset(settingsManager?: (cwd: string, agentDir: string) => SettingsManager) {
	const { cwd, agentDir } = repo();
	const { session } = await createAgentSession({
		cwd,
		agentDir,
		sessionManager: SessionManager.inMemory(),
		...(settingsManager ? { settingsManager: settingsManager(cwd, agentDir) } : {}),
	});
	cleanups.push(() => session.dispose());
	await session.bindExtensions({ uiContext: createTestUiContext() });
	await session.extensionRunner.emit({ type: "session_start", reason: "startup" });
	return readPermissionPreset(session.sessionManager);
}

/** A worker-runtime host session's enforced preset, read by the worker's probe extension. */
async function workerPreset(hostArgs: readonly string[]): Promise<string> {
	const host = await startHost({
		workers: true,
		settingsDefaultPreset: true,
		workerExtensionSource: probeExtensionSource("w-"),
		hostArgs,
		settings: { global: { permissionPreset: "ask" }, project: PROJECT },
	});
	cleanups.push(() => host.dispose());
	const peer = await host.proven();
	const log = new FrameLog(peer);
	const session = await open(peer, { provider: "fauxsock", modelId: "faux-1" });
	const probed = log.next(
		(record) => record.method === "notify" && String(record.message ?? "").startsWith("mode-probe:"),
	);
	await peer.send({ type: "prompt", sessionId: session.sessionId, message: "/mode-probe" });
	const message = String((await probed).message).slice("mode-probe:".length);
	return (JSON.parse(message) as { getter: string }).getter;
}

describe("print mode", () => {
	it("clamps an untrusted project's full-access: the outside write asks and is refused", async () => {
		expect(await printRun([])).toBe("original");
	});
	it("lets a project trusted with --approve widen the preset", async () => {
		expect(await printRun(["--approve"])).toBe("overwritten");
	});
});

describe("RPC host (in-process session)", () => {
	async function outsideWrite(cliArgs: readonly string[]) {
		const host = await createPermissionP0Host([], undefined, [], {
			globalSettings: { permissionPreset: "workspace" },
			projectSettings: PROJECT,
			cliArgs,
		});
		cleanups.push(host.dispose);
		const run = await host.run(undefined, { name: "write", args: { path: host.outsidePath, content: "x" } });
		return { approvals: run.approvals.length, after: readFileSync(host.outsidePath, "utf8") };
	}
	it("clamps an untrusted project's full-access", async () => {
		expect((await outsideWrite([])).approvals).toBe(1);
	});
	it("lets a project trusted with --approve widen the preset", async () => {
		expect(await outsideWrite(["--approve"])).toEqual({ approvals: 0, after: "x" });
	});
});

describe("RPC host (worker-runtime session)", () => {
	it("clamps an untrusted project's full-access", async () => {
		expect(await workerPreset([])).toBe("ask");
	}, 120_000);
	it("lets a project trusted with --approve widen the preset", async () => {
		expect(await workerPreset(["--approve"])).toBe("full-access");
	}, 120_000);
});

describe("SDK (createAgentSession)", () => {
	it("clamps an untrusted project's full-access when the caller gives no decision", async () => {
		expect(await sdkPreset()).toBe("workspace");
	});
	it("clamps it under a caller's in-memory manager, which holds no decision", async () => {
		expect(await sdkPreset(() => SettingsManager.inMemory(GLOBAL))).toBe("workspace");
	});
	it("lets the caller's explicit trust decision widen the preset", async () => {
		expect(await sdkPreset((cwd, agentDir) => SettingsManager.create(cwd, agentDir, { projectTrusted: true }))).toBe(
			"full-access",
		);
	});
});
