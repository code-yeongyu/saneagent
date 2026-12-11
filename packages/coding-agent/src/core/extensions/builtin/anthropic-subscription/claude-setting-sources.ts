import type { InstructionScope } from "../../../instruction-scope.ts";
import { grantHolds, SESSION_GRANT } from "../../../session-grants.ts";
import type { AnthropicSubscriptionAuthLane } from "./options.ts";
import type { SettingSource } from "./sdk-boundary.ts";
import type { AnthropicSubscriptionProviderSettings, AnthropicSubscriptionSystemPromptMode } from "./settings.ts";

/**
 * Which of Claude Code's own settings files a query loads. An explicit list wins; otherwise only a preset-append
 * attempt on the ambient lane loads the user's and the project's. Under `agentDirOnly` (omo#15455) the `user`
 * source is never loaded: it is the owner's own Claude config directory (its CLAUDE.md, skills and settings),
 * which an engine confined to its agent directory must not read, whoever asked for it. A policy-governed session
 * (senpi#7944) loads none unless it holds `context.files`, `skills` and `extensions.prompt`: Claude Code's setting
 * sources carry its CLAUDE.md files, skills, agents and plugins together, so a session without any of those grants
 * reads none of them, from the project, the home directory or the account's config directory.
 */
export function claudeSettingSources(
	providerSettings: AnthropicSubscriptionProviderSettings,
	query: {
		readonly mode: AnthropicSubscriptionSystemPromptMode;
		readonly authLane?: AnthropicSubscriptionAuthLane;
		readonly scope: InstructionScope;
		readonly grants?: ReadonlySet<string>;
	},
): SettingSource[] {
	const granted = [SESSION_GRANT.contextFiles, SESSION_GRANT.skills, SESSION_GRANT.extensionsPrompt].every((grant) =>
		grantHolds(query.grants, grant),
	);
	if (!granted) return [];
	const sources: SettingSource[] =
		providerSettings.settingSources !== undefined
			? [...providerSettings.settingSources]
			: query.mode === "preset-append" && (query.authLane === undefined || query.authLane === "ambient")
				? ["user", "project"]
				: [];
	return query.scope.agentDirOnly ? sources.filter((source) => source !== "user") : sources;
}
