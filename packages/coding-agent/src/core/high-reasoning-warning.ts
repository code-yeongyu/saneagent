import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import type { Api, Model } from "@earendil-works/pi-ai";

// Sol covers GPT-5.x and GPT-6.x. Keep Astra explicit through 6.2 so new versions don't inherit the warning.
// Accept provider prefixes and dotless aliases (gpt-62-astra), but exclude continuations like "astral".
const SENSITIVE_MODEL_ID_PATTERN = /(?:gpt-5(?:\.\d+)?-sol|gpt-6(?:\.\d+|\d)?-sol|gpt-6(?:\.?[0-2])?-astra)(?![a-z])/i;

export function isSensitiveHighReasoningModel(model: Pick<Model<Api>, "id">): boolean {
	return SENSITIVE_MODEL_ID_PATTERN.test(model.id);
}

// One rule for every sensitive model, GPT-6 Astra included: warn only above "high", i.e. at xhigh and max.
export function shouldWarnHighReasoning(model: Pick<Model<Api>, "id">, thinkingLevel: ThinkingLevel): boolean {
	const isWarningLevel = thinkingLevel === "xhigh" || thinkingLevel === "max";
	return isWarningLevel && isSensitiveHighReasoningModel(model);
}

export interface HighReasoningWarningContent {
	readonly title: string;
	readonly body: readonly string[];
}

export function buildHighReasoningWarning(
	model: Pick<Model<Api>, "id" | "provider">,
	thinkingLevel: ThinkingLevel,
): HighReasoningWarningContent {
	const modelId = model.id;
	const title = `⚠ HIGH-REASONING MODEL WARNING - ${model.provider}/${modelId} @ ${thinkingLevel}`;
	const body = [
		`${modelId} is a frontier reasoning model. Running it at "${thinkingLevel}" effort makes it acutely sensitive to prompt quality.`,
		"Driving this model directly from a human prompt is NOT recommended. Risks include:",
		"  • The model may refuse to stop, looping or working far past the stated goal.",
		'  • It may perform unrequested actions in order to "complete" the task.',
		"  • It may take risky, irreversible, or dangerous actions to force completion.",
		"Strongly recommended: use this model ONLY through the ultrabrain subagent.",
		"Human prompts leave gaps; an agent-authored prompt is denser and stricter than a human's: exactly what these high-effort models need to stay bounded.",
		'From the main agent, delegate instead: "query ultrabrain with <task>".',
		`If you drive this model directly at ${thinkingLevel}, YOU assume ALL responsibility for the consequences.`,
	];
	return { title, body };
}
