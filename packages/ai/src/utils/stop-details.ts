import type { AssistantMessage } from "../types.ts";

/**
 * Provider wording for a content-policy block that arrives without typed stop details: Anthropic's
 * Usage-Policy sentence, the safeguards notice Claude Code reports as an API-error frame
 * ("<model>'s safeguards flagged this message", "Cyber safeguards flagged this session"), and
 * OpenAI's cyber flag (senpi#3898).
 */
const POLICY_REFUSAL_PATTERNS: readonly RegExp[] = [
	/This request triggered restrictions on [\s\S]+? and was blocked under Anthropic's Usage Policy\b/i,
	/\bsafeguards flagged this (?:message|session)\b/i,
	/\bflagged for possible cybersecurity risk\b/i,
];

/**
 * Returns true when an assistant response is a provider policy refusal: the model declined the
 * content, which no retry or other model recovers (senpi#7989). Typed stop details decide first;
 * the provider's wording is read only when a lane delivered the block as plain error text.
 */
export function isClassifierRefusal(message: AssistantMessage): boolean {
	if (message.stopReason !== "error" && message.stopReason !== "toolUse") return false;
	if (message.stopDetails?.type === "refusal" || message.stopDetails?.type === "sensitive") return true;
	const text = message.errorMessage;
	return text ? POLICY_REFUSAL_PATTERNS.some((pattern) => pattern.test(text)) : false;
}
