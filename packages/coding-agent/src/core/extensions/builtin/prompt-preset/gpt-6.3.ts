// GPT-6.3 Astra preset (senpi#8563): the gpt-6.2 core's shape with its own rule table (`GPT63_RULES` in
// gpt-6.3-rules.ts), rendered by the shared rule-table renderer once per rule under its section.
//
// What differs from gpt-6.2, rule by rule (each change measured in o200k tokens on every surface):
// - The opening drops the "You are" form: "This is <app>, a coding agent session in the user's workspace".
// - The Code section is dissolved. `follow-code` (Understand first) takes the one `follow-codebase`
//   sentence that still changed behavior, `test-decision` moves to Done means verified with its text
//   unchanged, and the first `follow-codebase` sentence and `small-change` are deleted.
// - `subagents` is removed, so no rule is bound to the `task` tool and the terminal core is the same with
//   or without it.
// - New: `own-judgment` (Intent Gate) and `writing-for-others` (Reporting). `reader-first` loses a clause
//   and a sentence and gets a chat wording of its own (`reader-first-in-chat`).
// - Changed: `read-the-request` (one word), `edit-condition` (restating clause removed), `no-early-stop`
//   (a keep-going check; the duplicate disclosure clause removed), `obstacles` (approach change merged
//   into its second sentence), `refusal-is-final` (closing clause), `user-stops` (one more case and a
//   partial-blocker sentence), `proactive-updates`.
// Every other rule keeps the gpt-6.2 text. Like gpt-6.2, the core owns the goal and todo rules, defines no
// handoff block and no stop-condition template, and spends no bold or capitalized emphasis.

import { APP_NAME } from "../../../../config.ts";
import type { BuildDynamicSystemPromptOptions } from "../../../dynamic-prompt/build.ts";
import { GPT63_RULES, GPT63_SECTIONS } from "./gpt-6.3-rules.ts";
import { buildRuleTablePrompt, type RuleTable, type RuleTablePrompt } from "./rule-table.ts";

const GPT63_TABLE: RuleTable<(typeof GPT63_SECTIONS)[number]> = {
	rules: GPT63_RULES,
	sections: GPT63_SECTIONS,
	listSections: ["Limits"],
	opening: (appName) =>
		`This is ${appName}, a coding agent session in the user's workspace. You carry the user's goal to a finished, verified result: they hand you a problem and come back to find it solved.`,
};

export function buildGpt63Prompt(options: BuildDynamicSystemPromptOptions): RuleTablePrompt {
	return buildRuleTablePrompt(options, GPT63_TABLE, APP_NAME);
}
