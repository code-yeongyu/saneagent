import type { AgentLoopConfig } from "../../types.ts";
import { resolveToolNameAlias } from "../../tool-name-alias.ts";
import type { PreparationPipeline } from "./executor-types.ts";

/** What preparation reads from an agent or a loop config, at call time. */
export type PreparationSource = Pick<
	AgentLoopConfig,
	"resolveUnknownToolCall" | "beforeToolCall" | "afterToolCall" | "removedToolHints" | "unknownToolHint"
> &
	// Required, never defaulted here: a source that runs the prepared executor must say what follows a call from its
	// preflight object to the frozen copy that executes (senpi#5795).
	Required<Pick<AgentLoopConfig, "afterToolFreeze">>;

/**
 * The preparation steps an agent's loop runs today, read from the agent at call time: its resolver (lazy activation),
 * its `beforeToolCall` / `afterToolCall` (the session's `tool_call` and `tool_result` chains), its removed-tool
 * hints and, for a name no hint covers, its unknown-tool hint. Building this pipeline installs nothing on the agent.
 */
export function agentPreparationPipeline(agent: PreparationSource): PreparationPipeline {
	return {
		resolve: async (call, context) => {
			const tools = context.tools ?? [];
			const exact = tools.find((tool) => tool.name === call.name);
			if (exact) return exact;
			const resolved = await agent.resolveUnknownToolCall?.(call.name, context);
			if (resolved) return resolved;
			const aliased = resolveToolNameAlias(
				call.name,
				tools.map((tool) => tool.name),
			);
			return tools.find((tool) => tool.name === aliased);
		},
		beforeToolCall: async (context, signal) => agent.beforeToolCall?.(context, signal),
		afterToolCall: async (context, signal) => agent.afterToolCall?.(context, signal),
		removedToolHint: (name) => agent.removedToolHints?.[name] ?? agent.unknownToolHint?.(name),
		afterFreeze: (prepared, frozen) => agent.afterToolFreeze(prepared, frozen),
	};
}
