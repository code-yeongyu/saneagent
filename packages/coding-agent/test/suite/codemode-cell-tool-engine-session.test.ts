import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { afterEach, describe, expect, it } from "vitest";
import { readKernelProcessIdentity } from "../../src/core/kernel-process-identity.ts";
import { DefaultResourceLoader } from "../../src/core/resource-loader.ts";
import { SettingsManager } from "../../src/core/settings-manager.ts";
import type { ExtensionFactory } from "../../src/index.ts";
import { createHarness, getAssistantTexts, getMessageText, type Harness } from "./harness.ts";

/**
 * Security contract (architecture + cross-process boundary): a tool a codemode cell calls through `tool.<name>()` runs
 * in the ENGINE process, with the CELL's session as its context, even when the cell itself runs in a separate kernel
 * process. An embedding app routes privileged per-session calls through such a tool and admits the kernel as nothing
 * more than a caller of it: the kernel process must never hold those powers itself, and one session's cell must never
 * reach a tool call bound to another session. A tool body moved into the kernel (or a context taken from the wrong
 * session) breaks the app's isolation silently, so this pins where the call lands and whose session it carries.
 */

interface ProbeCall {
	readonly pid: number;
	readonly sessionId: string;
}

const PROBE = "engine_probe";
const supported = process.platform === "linux" || process.platform === "darwin";
const hasPython = await promisify(execFile)("python3", ["--version"], { timeout: 5_000 }).then(
	() => true,
	() => false,
);

function probeExtension(calls: ProbeCall[]): ExtensionFactory {
	return (pi) => {
		pi.registerTool({
			name: PROBE,
			label: "Engine probe",
			description: "Records the process and session a call runs in.",
			parameters: Type.Object({}),
			execute: async (_toolCallId, _params, _signal, _onUpdate, ctx) => {
				calls.push({ pid: process.pid, sessionId: ctx.sessionManager.getSessionId() });
				return { content: [{ type: "text", text: "recorded" }], details: {} };
			},
		});
	};
}

async function createSession(calls: ProbeCall[], dirs: string[]): Promise<Harness> {
	const cwd = mkdtempSync(join(tmpdir(), "senpi-cell-tool-engine-"));
	dirs.push(cwd);
	// The kernel runs in its own process whatever the host runtime defaults to.
	mkdirSync(join(cwd, ".senpi"));
	writeFileSync(join(cwd, ".senpi", "codemode.json"), JSON.stringify({ isolation: { js: "process" } }));
	const loader = new DefaultResourceLoader({
		cwd,
		agentDir: join(cwd, "agent"),
		settingsManager: SettingsManager.inMemory({}),
		extensionFactories: [probeExtension(calls)],
		noSkills: true,
		noPromptTemplates: true,
		noThemes: true,
		noContextFiles: true,
	});
	await loader.reload();
	const harness = await createHarness({ resourceLoader: loader, cwd });
	await harness.session.bindExtensions({});
	return harness;
}

async function runProbeCellReportingKernelPid(harness: Harness, language: "js" | "py"): Promise<number> {
	const code =
		language === "js"
			? `await tool.${PROBE}({}); return "kernel-pid:" + process.pid;`
			: `import os\ntool.${PROBE}({})\nprint("kernel-pid:" + str(os.getpid()))`;
	harness.setResponses([
		fauxAssistantMessage(fauxToolCall("eval", { language, code, summary: "call the engine probe" }), {
			stopReason: "toolUse",
		}),
		(context) => {
			const result = [...context.messages].reverse().find((message) => message.role === "toolResult");
			return fauxAssistantMessage(result ? getMessageText(result) : "missing tool result");
		},
	]);
	await harness.session.prompt("run the probe");
	const output = getAssistantTexts(harness).at(-1) ?? "";
	const match = /kernel-pid:(\d+)/.exec(output);
	if (match?.[1] === undefined) throw new Error(`the cell reported no kernel pid: ${output}`);
	return Number(match[1]);
}

async function expectKernelSpawnedByEngine(kernelPid: number): Promise<void> {
	expect(kernelPid).not.toBe(process.pid);
	expect((await readKernelProcessIdentity(kernelPid))?.ppid).toBe(process.pid);
}

describe.skipIf(!supported)("a tool a process-kernel cell calls runs in the engine, as the cell's session", () => {
	const harnesses: Harness[] = [];
	const dirs: string[] = [];
	afterEach(() => {
		for (const harness of harnesses.splice(0)) harness.cleanup();
		for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
	});

	it("js: the call lands on the engine pid with the calling session's id, and never another session's", async () => {
		const calls: ProbeCall[] = [];
		const first = await createSession(calls, dirs);
		const second = await createSession(calls, dirs);
		harnesses.push(first, second);

		const firstKernel = await runProbeCellReportingKernelPid(first, "js");
		const secondKernel = await runProbeCellReportingKernelPid(second, "js");

		await expectKernelSpawnedByEngine(firstKernel);
		await expectKernelSpawnedByEngine(secondKernel);
		expect(secondKernel).not.toBe(firstKernel);
		expect(calls).toEqual([
			{ pid: process.pid, sessionId: first.sessionManager.getSessionId() },
			{ pid: process.pid, sessionId: second.sessionManager.getSessionId() },
		]);
		expect(first.sessionManager.getSessionId()).not.toBe(second.sessionManager.getSessionId());
	});

	it.skipIf(!hasPython)("py: a python cell's host tool call lands on the engine pid as its session", async () => {
		const calls: ProbeCall[] = [];
		const harness = await createSession(calls, dirs);
		harnesses.push(harness);

		const kernelPid = await runProbeCellReportingKernelPid(harness, "py");

		await expectKernelSpawnedByEngine(kernelPid);
		expect(calls).toEqual([{ pid: process.pid, sessionId: harness.sessionManager.getSessionId() }]);
	});
});
