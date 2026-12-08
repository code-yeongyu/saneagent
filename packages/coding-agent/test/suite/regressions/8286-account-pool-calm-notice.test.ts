// senpi#8286: the TUI shows an all-blocked pool's turn as a calm notice built from the typed diagnostic fields, never
// in error styling.
import { fauxAssistantMessage, type ProviderDiagnostic } from "@earendil-works/pi-ai";
import { expect, it } from "vitest";
import { createAssistantRenderDescriptors } from "../../../src/modes/interactive/components/assistant-render-descriptors.ts";
import { initTheme, theme } from "../../../src/modes/interactive/theme/theme.ts";

const LIMITED_UNTIL = Date.parse("2026-12-08T13:00:00.000Z");

const diagnostic: ProviderDiagnostic = {
	category: "rate_limit",
	code: "account_pool_blocked",
	evidence: "structured_code",
	resetsAt: LIMITED_UNTIL,
	accountPool: {
		accounts: [
			{ name: "work", reason: "rate_limit", blockedUntil: LIMITED_UNTIL },
			{ name: "home", reason: "auth_error" },
		],
		nextStep: { kind: "wait", resetsAt: LIMITED_UNTIL },
	},
};

it("renders an all-blocked pool as a muted notice naming each account and the soonest return", () => {
	initTheme("dark");
	const message = {
		...fauxAssistantMessage("", {
			stopReason: "error",
			errorMessage: "All Anthropic Subscription accounts are blocked.",
		}),
		providerDiagnostic: diagnostic,
	};
	const descriptors = createAssistantRenderDescriptors(message, {
		expanded: false,
		hiddenThinkingLabel: "",
		hideThinkingBlock: false,
		hasToolCalls: false,
	});
	expect(descriptors.some((descriptor) => descriptor.kind === "error-text")).toBe(false);
	const notice = descriptors.find((descriptor) => descriptor.kind === "notice-text");
	expect(notice?.text).toBe(
		theme.fg(
			"muted",
			[
				"Every account for this provider is paused right now.",
				"  work: rate limit, available again at 2026-12-08T13:00:00.000Z",
				"  home: auth error, until someone acts",
				"The soonest account is available again at 2026-12-08T13:00:00.000Z.",
			].join("\n"),
		),
	);
	const errorOpen = theme.fg("error", "\u0000").split("\u0000")[0] ?? "";
	expect(errorOpen).not.toBe("");
	expect(notice?.text.includes(errorOpen)).toBe(false);
});
