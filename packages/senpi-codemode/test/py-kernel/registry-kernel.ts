import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect } from "vitest";
import { startBridgeServer } from "../../src/bridge/http-server.ts";
import { createInterpreterDetector } from "../../src/interpreters/detect.ts";
import { PythonKernel } from "../../src/kernels/py/kernel.ts";

const python = await createInterpreterDetector().detect("py");
const rule = { permission: "read", pattern: "subject", layer: "user" };

/** The interpreter's real module dict, reached past the guarded `sys.modules` view through a base descriptor. */
export const RAW = "import sys, types\nraw = types.ModuleType.__getattribute__(sys, 'modules')\n";
/** A checked operation the decider allows, so only the registry check can refuse it. */
export const CHECKED = "\nopen('other').read()";

export const tampered = (kind: string, key: string) => ({
	ok: false,
	error: {
		code: "cell_permission_denied",
		name: "ImportRegistryTamperError",
		message: expect.stringContaining(`import registry tampered: ${kind} '${key}'`),
	},
});

export type RegistryBridge = Awaited<ReturnType<typeof startBridgeServer>>;

export function startRegistryBridge(): Promise<RegistryBridge> {
	return startBridgeServer({ onCall: async () => null, onEmit: async () => {}, onCompletion: async () => null });
}

/** A fresh kernel that allows every operation; `state.active` decides whether rules are enforced. */
export async function enforcingKernel(bridge: RegistryBridge | undefined, state = { active: true }) {
	if (!python.ok || bridge === undefined) throw new Error("Python and the bridge are required");
	const cwd = await mkdtemp(join(tmpdir(), "py-registry-"));
	await writeFile(join(cwd, "other"), "other");
	// A module whose top-level code performs a checked operation while its own import is still in flight.
	await writeFile(join(cwd, "reads_on_import.py"), "with open('other') as f:\n    TEXT = f.read()\n");
	await mkdir(join(cwd, "fresh_package"));
	await writeFile(join(cwd, "fresh_package", "__init__.py"), "");
	await writeFile(join(cwd, "fresh_package", "child.py"), "VALUE = 7\n");
	const kernel = await PythonKernel.start({
		interpreterPath: python.path,
		sessionId: crypto.randomUUID(),
		cwd,
		connection: { port: bridge.port, token: bridge.token },
		memory: { gcWatermarkBytes: 0, noticeBytes: 0, ceilingBytes: 0 },
		permissions: {
			state: () => ({ epoch: 1, active: state.active, rules: state.active ? [rule] : [] }),
			decide: () => ({ action: "pass" }),
		},
	});
	return {
		run: (code: string) => kernel.run({ cellId: crypto.randomUUID(), code, timeoutMs: 15_000 }),
		close: async () => {
			await kernel.close();
			await rm(cwd, { recursive: true, force: true });
		},
	};
}
