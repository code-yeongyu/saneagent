import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { readByProviderId } from "@earendil-works/pi-ai";
import { getModels } from "@earendil-works/pi-ai/compat";
import { listedAnthropicModels } from "@earendil-works/pi-ai/providers/anthropic-listed-models";
import { getAgentDir } from "../../../../config.ts";
import type { ExtensionAPI, ProviderConfig } from "../../types.ts";
import { toBuiltinProviderContext } from "../provider-context.ts";
import { registerClaudeAccountCommand } from "./account-command.ts";
import { ANTHROPIC_SUBSCRIPTION_PROVIDER_ID } from "./account-management.ts";
import type { AnthropicSubscriptionCredential } from "./accounts.ts";
import { CLAUDE_SDK_OAUTH_API_ID } from "./api-id.ts";
import { plannedContextWindow } from "./context-window.ts";
import { claudeCliDefaultModel } from "./claude-cli-account-test.ts";
import { longContextAvailable, onLongContextAvailabilityChange } from "./long-context.ts";
import { registerLimitRecheck } from "./limit-recheck.ts";
import { listAccountModelIds } from "./listed-models.ts";
import { createOAuthConfig } from "./oauth-login.ts";
import { registerSessionRegistry } from "./session-registry-wiring.ts";
import { requireAnthropicSubscriptionCwd } from "./session-cwd.ts";
import {
	type AnthropicSubscriptionProviderSettings,
	loadAnthropicSubscriptionProviderSettingsFromDisk,
} from "./settings.ts";
import { streamAnthropicSubscription } from "./stream.ts";
import { projectTrustFor } from "../../../session-project-trust.ts";

export { ANTHROPIC_SUBSCRIPTION_PROVIDER_ID } from "./account-management.ts";
export type AnthropicSubscriptionExtensionDeps = {
	readAmbientAuthStatus?: () => Promise<boolean>;
	/** Overrides the on-disk provider settings the auth predicate consults. */
	readSettings?: () => AnthropicSubscriptionProviderSettings;
};

/**
 * The lane's models carry the window their requests actually get, which is what compaction plans
 * against: the catalog window, except a legacy long-context id at Claude Code's 200k default after the
 * account refused its 1M opt-in (senpi#3408, senpi#3801). `listedIds` are the ids the accounts' own `/v1/models`
 * returned; a gated release among them (Claude Mythos for verified organizations) joins the catalog.
 */
export const anthropicSubscriptionModels = (
	longContext = longContextAvailable(),
	listedIds: readonly string[] = [],
) => {
	const catalog = getModels("anthropic");
	const byId = new Map(catalog.map((model) => [model.id, model]));
	for (const model of listedAnthropicModels(catalog, listedIds)) byId.set(model.id, model);
	return [...byId.values()].map((model) => ({
		id: model.id,
		name: model.name,
		reasoning: model.reasoning,
		input: model.input,
		cost: model.cost,
		contextWindow: plannedContextWindow(model, longContext),
		maxTokens: model.maxTokens,
		thinkingLevelMap: {
			...model.thinkingLevelMap,
			minimal: null,
		},
	}));
};

function readStoredCredential(providerId: string): AnthropicSubscriptionCredential | undefined {
	const authPath = join(getAgentDir(), "auth.json");
	if (!existsSync(authPath)) return undefined;
	try {
		const data = JSON.parse(readFileSync(authPath, "utf8")) as Record<string, AnthropicSubscriptionCredential>;
		// Read boundary (senpi#1989): this raw read bypasses AuthStorage, so it
		// never sees the auth.json key migration. An auth.json still keyed by the
		// legacy provider id would report the lane logged out with no error at
		// all, so try the canonical key first and then the legacy spelling.
		// `anthropic` is untouched by the rename and still resolves exactly.
		return readByProviderId(data, providerId);
	} catch {
		return undefined;
	}
}

export function registerAnthropicSubscriptionExtension(
	pi: ExtensionAPI,
	deps: AnthropicSubscriptionExtensionDeps = {},
): void {
	const cwd = requireAnthropicSubscriptionCwd(pi.cwd);
	// The bound session's decided trust, looked up by its id (never through a context a disposed session leaves behind);
	// before a session binds, or after it is gone, the launch flag or the saved decision.
	let sessionId: string | undefined;
	pi.on("session_start", (_event, ctx) => {
		sessionId = ctx.sessionManager.getSessionId();
	});
	const projectTrusted = (): boolean => projectTrustFor({ sessionId, cwd });
	registerClaudeAccountCommand(pi);
	registerSessionRegistry(pi);
	const limitRecheck = registerLimitRecheck(pi);
	let listedModelIds: readonly string[] = [];
	// The lane re-registers whenever the 1M window is refused or offered again, so the session's current
	// model, and compaction with it, plans against the window the requests get. Each registration is the
	// whole config: the runtime validates a registration on its own, not merged with the previous one.
	const providerConfig = (longContext: boolean): ProviderConfig => ({
		baseUrl: CLAUDE_SDK_OAUTH_API_ID,
		api: CLAUDE_SDK_OAUTH_API_ID,
		models: anthropicSubscriptionModels(longContext, listedModelIds),
		// The stored entry holds the gated rows the last listing added, so they resolve before the network answers.
		refreshModels: async (context) => {
			if (!context.allowNetwork) {
				if (context.stored) listedModelIds = context.stored.models.map((model) => model.id);
			} else {
				const listed = await listAccountModelIds(context.credential, context.signal);
				if (listed !== undefined && !context.signal.aborted) {
					listedModelIds = listed;
					const catalog = getModels("anthropic");
					const catalogIds = new Set(catalog.map((model) => model.id));
					const gated = listedAnthropicModels(catalog, listed)
						.filter((model) => !catalogIds.has(model.id))
						.map((model) => ({ ...model, provider: ANTHROPIC_SUBSCRIPTION_PROVIDER_ID }));
					await context.publish({ persist: { models: gated, checkedAt: Date.now() } });
				}
			}
			return anthropicSubscriptionModels(longContext, listedModelIds);
		},
		streamSimple: (model, context, options) =>
			streamAnthropicSubscription(
				model,
				toBuiltinProviderContext(context),
				options,
				options?.streamKind === "main" ? limitRecheck.accounts() : undefined,
			),
		// A verbatim `enabled: false` is the kill switch: the lane cannot serve, so
		// it must not consume an implicit fallback-expansion slot. An absent flag
		// stays eligible - an explicit senpi-side login keeps the lane usable.
		fallbackEligible: () => {
			try {
				const settings = deps.readSettings
					? deps.readSettings()
					: loadAnthropicSubscriptionProviderSettingsFromDisk(cwd, projectTrusted());
				return settings.enabled !== false;
			} catch {
				return true;
			}
		},
		// The lane selects among its accounts itself (pin, resident account, order, per-account and
		// per-model limits), so the generic credential pool must not choose a second time (senpi#2081).
		ownsAccountSelection: true,
		// Requests run Claude Code through @anthropic-ai/claude-agent-sdk as a subprocess, under Claude logins on this machine.
		localOnly: true,
		oauth: createOAuthConfig({
			readCurrent: async () => readStoredCredential(ANTHROPIC_SUBSCRIPTION_PROVIDER_ID),
			readAmbientAuthStatus: deps.readAmbientAuthStatus,
			readSettings: () => {
				try {
					const settings = deps.readSettings
						? deps.readSettings()
						: loadAnthropicSubscriptionProviderSettingsFromDisk(cwd, projectTrusted());
					return { tokenInjection: settings.tokenInjection, enabled: settings.enabled };
				} catch {
					return undefined;
				}
			},
			claudeCli: {
				cwd: () => cwd,
				providerSettings: () =>
					deps.readSettings
						? deps.readSettings()
						: loadAnthropicSubscriptionProviderSettingsFromDisk(cwd, projectTrusted()),
				defaultModel: () => claudeCliDefaultModel(cwd, projectTrusted()),
			},
		}),
	});
	pi.registerProvider(ANTHROPIC_SUBSCRIPTION_PROVIDER_ID, providerConfig(longContextAvailable()));
	const stopFollowingLongContext = onLongContextAvailabilityChange((available) => {
		pi.registerProvider(ANTHROPIC_SUBSCRIPTION_PROVIDER_ID, providerConfig(available));
	});
	pi.on("session_shutdown", () => {
		stopFollowingLongContext();
		limitRecheck.reset();
	});
}

export default function anthropicSubscriptionExtension(pi: ExtensionAPI): void {
	registerAnthropicSubscriptionExtension(pi);
}
