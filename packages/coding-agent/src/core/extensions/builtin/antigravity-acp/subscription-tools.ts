import { Type } from "typebox";
import type { ExtensionAPI } from "../../types.ts";
import { resolveAgyExecutable } from "./executable.ts";
import { loadAntigravityAcpSettingsFromDisk } from "./settings.ts";
import { runSubscriptionSession } from "./subscription-session.ts";
import { loadSubscriptionSettings } from "./subscription-settings.ts";

const taskParameters = Type.Object(
	{
		task: Type.String({
			minLength: 1,
			description: "Complete task and all context to supply to the official AGY agent.",
		}),
		model: Type.String({
			minLength: 1,
			description: "Exact account-eligible model ID returned by antigravity_acp_models.",
		}),
		thought_level: Type.Optional(
			Type.String({
				minLength: 1,
				description:
					"Optional exact thought_level supported by the selected model. Available levels vary by model; omit to keep AGY's default or when no thought control is exposed.",
			}),
		),
	},
	{ additionalProperties: false },
);

export function registerSubscriptionTools(pi: Pick<ExtensionAPI, "registerTool">, agentDir: string): void {
	const settings = loadSubscriptionSettings(agentDir);
	if (settings.enabled !== true) return;
	const sessionInput = (cwd: string, signal?: AbortSignal) => ({
		settings: loadSubscriptionSettings(agentDir),
		executable: resolveAgyExecutable(loadAntigravityAcpSettingsFromDisk(cwd, agentDir)),
		signal,
	});
	pi.registerTool({
		name: "antigravity_acp_models",
		label: "Antigravity account models",
		description:
			"List the existing AGY account's eligible models and the default model's official ACP controls (thought_level options vary by model). Requires global subscription opt-in; never logs in.",
		parameters: Type.Object({}, { additionalProperties: false }),
		async execute(_id, _params, signal, _update, ctx) {
			const details = await runSubscriptionSession(sessionInput(ctx.cwd, signal));
			return { content: [{ type: "text", text: JSON.stringify(details) }], details };
		},
	});
	pi.registerTool({
		name: "antigravity_acp_task",
		label: "Antigravity account task",
		description:
			"Delegate one whole task to the official AGY account agent with verified model and thought_level. Tool-free private session; supply all needed context. No login, filesystem tools, host tools or raw model API.",
		parameters: taskParameters,
		async execute(_id, task, signal, _update, ctx) {
			const details = await runSubscriptionSession({ ...sessionInput(ctx.cwd, signal), task });
			return {
				content: [{ type: "text", text: JSON.stringify(details) }],
				details,
			};
		},
	});
}
