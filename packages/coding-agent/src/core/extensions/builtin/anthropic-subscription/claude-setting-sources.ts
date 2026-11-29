import type { InstructionScope } from "../../../instruction-scope.ts";
import type { AnthropicSubscriptionAuthLane } from "./options.ts";
import type { SettingSource } from "./sdk-boundary.ts";
import type { AnthropicSubscriptionProviderSettings, AnthropicSubscriptionSystemPromptMode } from "./settings.ts";

/**
 * Which of Claude Code's own settings files a query loads. An explicit list wins; otherwise only a preset-append
 * attempt on the ambient lane loads the user's and the project's. Under `agentDirOnly` (omo#15455) the `user`
 * source is never loaded: it is the owner's own Claude config directory (its CLAUDE.md, skills and settings),
 * which an engine confined to its agent directory must not read, whoever asked for it.
 */
export function claudeSettingSources(
	providerSettings: AnthropicSubscriptionProviderSettings,
	query: {
		readonly mode: AnthropicSubscriptionSystemPromptMode;
		readonly authLane?: AnthropicSubscriptionAuthLane;
		readonly scope: InstructionScope;
	},
): SettingSource[] {
	const sources: SettingSource[] =
		providerSettings.settingSources !== undefined
			? [...providerSettings.settingSources]
			: query.mode === "preset-append" && (query.authLane === undefined || query.authLane === "ambient")
				? ["user", "project"]
				: [];
	return query.scope.agentDirOnly ? sources.filter((source) => source !== "user") : sources;
}
