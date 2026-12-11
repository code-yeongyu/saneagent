import { bashSchema } from "../../../tools/bash-schema.ts";
import type { ExtensionAPI, ExtensionContext } from "../../types.ts";
import { isAnthropicBashEnabled } from "../anthropic-bash/index.ts";
import { isEvalOnlyRouting } from "../eval-only-routing.ts";
import { activeSharedSections } from "../prompt-preset/active-preset.ts";
import { resolveForegroundWindowSeconds } from "../terminal/tools/foreground-window.ts";
import {
	applyBashTimeout,
	type BashToolInputLike,
	buildBashTimeoutPrompt,
	resolveBashTimeoutDefaults,
} from "./timeout.ts";

export type { BashTimeoutDefaults, BashToolInputLike } from "./timeout.ts";
export { BASH_DEFAULT_TIMEOUT_SECONDS } from "./timeout.ts";

export default function bashTimeoutExtension(pi: ExtensionAPI): void {
	const env = typeof process !== "undefined" ? process.env : {};
	const defaults = resolveBashTimeoutDefaults(env);

	pi.on(
		"tool_call",
		async (event) => {
			if (event.toolName !== "bash") return;
			const input = event.input as BashToolInputLike;
			const updated = applyBashTimeout(input, defaults);
			if (updated !== input) {
				const timeout = updated.timeout;
				if (timeout !== undefined) input.timeout = timeout;
			}
		},
		{ tools: ["bash"] },
	);

	/**
	 * Native Anthropic bash replaces the PTY `bash` tool and the terminal
	 * extension steps aside with it, so nothing implements the auto-detach the
	 * policy would otherwise advertise.
	 */
	const resolveWindow = (ctx: ExtensionContext | undefined): number | undefined => {
		if (isAnthropicBashEnabled() && ctx?.model?.api === "anthropic-messages") return undefined;
		return resolveForegroundWindowSeconds(env);
	};

	// The diet folds the timeout facts into the terminal section (senpi#5335); only a preset that renders
	// the full shared sections keeps this separate policy (senpi#5665).
	pi.on(
		"before_agent_start",
		async (event, ctx) => {
			const bash = pi.getAllTools?.().find((tool) => tool.name === "bash");
			const coreBash = bash?.parameters === bashSchema;
			if (activeSharedSections(ctx) !== "full") {
				if (!coreBash) return undefined;
				return {
					systemPrompt: `${event.systemPrompt}\nBash commands without an explicit timeout are killed after ${defaults.defaultSeconds}s.`,
				};
			}
			// A session with no `bash` tool has nothing this policy can describe. A host that exposes
			// only the handler surface (no getAllTools) keeps the policy, as the terminal section does.
			if (typeof pi.getAllTools === "function" && !bash) {
				return undefined;
			}
			const foregroundWindowSeconds = coreBash ? undefined : resolveWindow(ctx);
			const prompt = buildBashTimeoutPrompt(defaults, {
				...(foregroundWindowSeconds === undefined ? {} : { foregroundWindowSeconds }),
				evalOnly: isEvalOnlyRouting(pi),
			});
			return { systemPrompt: `${event.systemPrompt}${prompt}` };
		},
		{ previewSafe: true, policySafe: true },
	);
}
