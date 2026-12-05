import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import type { AgentToolResult } from "@code-yeongyu/senpi";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import type { Measured } from "./bench-measure.ts";

type Sdk = typeof import("@code-yeongyu/senpi");
export type NestedExecutor = (tool: string, args: unknown) => Promise<AgentToolResult<unknown>>;

/** Enter the target's real nested-call scope. Setup and the model-free outer call are outside the measured window. */
export async function measureHooked(
	sdk: Sdk,
	cwd: string,
	run: (execute: NestedExecutor) => Promise<Measured>,
): Promise<Measured> {
	const agentDir = join(cwd, "agent");
	await mkdir(agentDir, { recursive: true });
	const settingsManager = sdk.SettingsManager.inMemory();
	const sessionManager = sdk.SessionManager.inMemory(cwd);
	sessionManager.appendMessage(fauxAssistantMessage("benchmark issuer"));
	let measured: Measured | undefined;
	let preToolCalls = 0;
	let postToolCalls = 0;
	const name = "bench_roundtrip_driver";
	const loader = new sdk.DefaultResourceLoader({
		cwd, agentDir, settingsManager, noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
		extensionFactories: [(pi) => {
			pi.on("tool_call", (event) => {
				if (event.toolName === "read" && event.parentToolCallId) preToolCalls++;
			});
			pi.on("tool_result", (event) => {
				if (event.toolName === "read" && event.parentToolCallId) postToolCalls++;
			});
			pi.registerTool({
				name, label: name, description: "Run benchmark", parameters: Type.Object({}),
				execute: async (_id, _args, _signal, _update, ctx) => {
					measured = await run(async (tool, args) => {
						const outcome = await ctx.executeTool(tool, args);
						if (outcome.isError) throw new Error(`Hooked ${tool} failed: ${JSON.stringify(outcome.result.content)}`);
						return outcome.result;
					});
					return { content: [], details: {} };
				},
			});
		}],
	});
	await loader.reload();
	const { session } = await sdk.createAgentSession({
		cwd, agentDir, resourceLoader: loader, sessionManager, settingsManager, authStorage: sdk.AuthStorage.inMemory(),
		tools: ["read", name], autoTitleSessions: false,
	});
	try {
		await session.bindExtensions({ mode: "print" });
		const outer = await session.executeTool(name, {});
		if (!measured || preToolCalls !== 1 || postToolCalls !== 1)
			throw new Error(`Hooked roundtrip did not complete: pre=${preToolCalls} post=${postToolCalls} ${JSON.stringify(outer.content)}`);
		return { ...measured, observations: { ...measured.observations, preToolCalls, postToolCalls } };
	} finally {
		try {
			await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
		} finally {
			session.dispose();
		}
	}
}
