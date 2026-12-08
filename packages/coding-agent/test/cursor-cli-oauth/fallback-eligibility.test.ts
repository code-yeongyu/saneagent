import { InMemoryCredentialStore } from "@earendil-works/pi-ai";
import { describe, expect, it } from "vitest";
import { registerCursorCliOauthExtension } from "../../src/core/extensions/builtin/cursor-cli-oauth/index.ts";
import type { CursorCliOauthProviderSettings } from "../../src/core/extensions/builtin/cursor-cli-oauth/settings.ts";
import type { ExtensionAPI } from "../../src/core/extensions/types.ts";
import type { ProviderConfigInput } from "../../src/core/provider-composer.ts";

function settings(overrides: Partial<CursorCliOauthProviderSettings> = {}): CursorCliOauthProviderSettings {
	return {
		enabled: true,
		explicitlyDisabled: false,
		executablePath: undefined,
		forceExecution: true,
		noApprovalAcknowledgedAt: undefined,
		executionMode: "agent",
		resumeMode: "auto",
		pinnedAccount: undefined,
		contextRecapOnModelSwitch: true,
		modelCatalogTtlHours: 24,
		sandboxMode: undefined,
		...overrides,
	};
}

function registeredEligibility(current: CursorCliOauthProviderSettings): boolean | undefined {
	let captured: ProviderConfigInput | undefined;
	const pi = {
		registerProvider: (_name: string, config: ProviderConfigInput) => {
			captured = config;
		},
		registerCommand: () => {},
		on: () => {},
	} as unknown as ExtensionAPI;
	registerCursorCliOauthExtension(pi, {
		cwd: "/tmp",
		agentDir: "/tmp",
		store: new InMemoryCredentialStore(),
		loadSettings: () => current,
		resolveExecutable: () => "/usr/bin/false",
	});
	if (!captured) throw new Error("extension did not register a provider");
	return captured.fallbackEligible?.();
}

describe("cursor-cli-oauth fallback eligibility", () => {
	const ACKNOWLEDGED = "2026-08-19T00:00:00.000Z";
	it.each<[string, Partial<CursorCliOauthProviderSettings>, boolean]>([
		["ineligible while the unacknowledged --force gate guarantees a refusal", {}, false],
		["eligible once the acknowledgement is persisted", { noApprovalAcknowledgedAt: ACKNOWLEDGED }, true],
		["eligible in plan mode, which never forces", { executionMode: "plan" }, true],
		["eligible when force execution is disabled", { forceExecution: false }, true],
		[
			"ineligible under the verbatim enabled:false kill switch",
			{ enabled: false, explicitlyDisabled: true, noApprovalAcknowledgedAt: ACKNOWLEDGED },
			false,
		],
		[
			"eligible when merely flagless - an explicit login is the opt-in",
			{ enabled: false, noApprovalAcknowledgedAt: ACKNOWLEDGED },
			true,
		],
	])("declares the lane %s", (_name, overrides, eligible) => {
		expect(registeredEligibility(settings(overrides))).toBe(eligible);
	});
});
