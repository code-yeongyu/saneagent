import type { Api, Model } from "@earendil-works/pi-ai";
import type { AutocompleteItem } from "@earendil-works/pi-tui";
import { findBaseModel, findFastModel } from "../../fast-model-pair.ts";
import type { ModelRegistry } from "../../model-registry.ts";
import { type ModelServiceTier, SettingsManager } from "../../settings-manager.ts";
import { serviceTierForProvider, ultrafastSelectionWarning } from "../../ultrafast-lanes.ts";
import type { ExtensionAPI, ExtensionCommandContext, ServiceTier } from "../types.ts";

export type { ServiceTier };

type ProviderPayload = Record<string, unknown>;

const OPENAI_CODEX_RESPONSES_API = "openai-codex-responses";
export const CODEX_RESPONSES_API = OPENAI_CODEX_RESPONSES_API;
const PRIORITY_TIER: ServiceTier = "priority";
const SERVICE_TIER_APIS: ReadonlySet<Api> = new Set(["openai-responses", OPENAI_CODEX_RESPONSES_API]);
const FAST_ARGUMENTS = ["on", "off"] as const;
const FAST_USAGE = "Usage: /fast [on|off]";

type FastArgument = (typeof FAST_ARGUMENTS)[number];

function isRecord(value: unknown): value is ProviderPayload {
	return typeof value === "object" && value !== null;
}

/** Whether requests for this API accept the OpenAI `service_tier` field. */
export function supportsServiceTier(api: Api | undefined): boolean {
	return api !== undefined && SERVICE_TIER_APIS.has(api);
}

export function addServiceTierToPayload(api: Api | undefined, payload: unknown, serviceTier?: ServiceTier): unknown {
	if (!supportsServiceTier(api) || !serviceTier) {
		return payload;
	}

	if (!isRecord(payload) || payload.service_tier !== undefined) {
		return payload;
	}

	return {
		...payload,
		service_tier: serviceTier,
	};
}

function removeServiceTierFromPayload(api: Api | undefined, payload: unknown): unknown {
	if (!supportsServiceTier(api) || !isRecord(payload) || payload.service_tier === undefined) return payload;
	const { service_tier: _serviceTier, ...rest } = payload;
	return rest;
}

function getRequestModelId(modelRegistry: ModelRegistry, model: Model<Api>): string {
	return modelRegistry.getUpstreamModelId(model) ?? model.id;
}

/**
 * The model that owns this model's persisted service-tier preference.
 *
 * A `-fast` catalog variant and its base model are one model to the user (`/fast` just swaps
 * between them), so both must read and write ONE key. Anything else can hold contradictory
 * preferences for the same choice.
 */
export function resolveServiceTierMemoryModel(modelRegistry: ModelRegistry, model: Model<Api>): Model<Api> {
	return findBaseModel(modelRegistry, model) ?? model;
}

/** Remembered service tier for this model, normalized onto its base-model key. */
function getRememberedServiceTier(
	settingsManager: SettingsManager,
	modelRegistry: ModelRegistry,
	model: Model<Api>,
): ServiceTier | undefined {
	const memoryModel = resolveServiceTierMemoryModel(modelRegistry, model);
	return settingsManager.getModelServiceTier(memoryModel.provider, memoryModel.id);
}

/** Host capabilities `applyFastMode` needs; satisfied by an extension context plus `pi`. */
export interface FastModeContext {
	cwd: string;
	agentDir: string;
	model: Model<Api> | undefined;
	modelRegistry: ModelRegistry;
	/** Tier the host resolved for the active model (scoped/favorite pin or catalog). */
	serviceTier: ServiceTier | undefined;
	isProjectTrusted(): boolean;
	notify(message: string, level: "info" | "warning" | "error"): void;
	setSessionModel(model: Model<Api>): Promise<boolean>;
	setSessionFastMode(enabled: boolean): void;
}

export interface FastModeResult {
	/** Fast mode state after the call; unchanged when the request was refused. */
	enabled: boolean;
	/** False when the request was refused (non-Codex model, active pin, failed model switch). */
	applied: boolean;
	/** The just-persisted tier (or the unchanged one when refused); `"priority"` on, `"auto"` off. */
	recordedTier: ServiceTier;
	message: string;
}

/**
 * Whether the active model's priority tier is PINNED by the user's model selection (a scoped
 * or favorite `provider/id:priority` pattern) rather than inherited from the catalog.
 *
 * `ctx.serviceTier` merges both sources, so a priority the catalog does not explain must have
 * come from a `:priority` decorator; checking `scopedModels` alone would miss favorite pins,
 * which the session resolves the same way.
 */
function hasPriorityPin(ctx: FastModeContext, model: Model<Api>): boolean {
	if (ctx.serviceTier !== PRIORITY_TIER) return false;
	return ctx.modelRegistry.getServiceTier(model) !== PRIORITY_TIER;
}

/**
 * Single entry point for turning fast mode on/off: the `/fast` command and any other surface
 * (RPC) must go through this so persistence and `-fast` key normalization exist exactly once.
 *
 * `off` persists an explicit `"auto"` rather than deleting the key: deletion re-inherits the
 * catalog/global tier, which is what the user just asked to turn off.
 */
export async function applyFastMode(ctx: FastModeContext, enabled: boolean): Promise<FastModeResult> {
	const model = ctx.model;
	if (model?.api !== OPENAI_CODEX_RESPONSES_API) {
		const message = "Fast mode is only available for ChatGPT Subscription models.";
		ctx.notify(message, "warning");
		return { enabled: false, applied: false, recordedTier: "auto", message };
	}

	if (ctx.serviceTier === "ultrafast") {
		const message = "Service tier is fixed to ultrafast by the active model selection.";
		ctx.notify(message, "info");
		return { enabled: false, applied: false, recordedTier: "ultrafast", message };
	}

	if (!enabled && hasPriorityPin(ctx, model)) {
		// The pin outranks the memory, so writing "auto" here would be a silent no-op on the wire.
		const message = "Fast mode is fixed by the active model selection's priority tier.";
		ctx.notify(message, "info");
		// The pin keeps the model on priority no matter what the memory says, so that is the honest
		// tier to report; nothing was written, and no caller reads this field when `applied` is false.
		return { enabled: true, applied: false, recordedTier: PRIORITY_TIER, message };
	}

	const settingsManager = SettingsManager.create(ctx.cwd, ctx.agentDir, { projectTrusted: ctx.isProjectTrusted() });
	const memoryModel = resolveServiceTierMemoryModel(ctx.modelRegistry, model);
	const tier: ModelServiceTier = enabled ? "priority" : "auto";
	settingsManager.setModelServiceTier(memoryModel.provider, memoryModel.id, tier);
	await settingsManager.flush();

	const baseModel = findBaseModel(ctx.modelRegistry, model);
	const targetModel = enabled ? findFastModel(ctx.modelRegistry, model) : baseModel;
	if (targetModel) {
		if (!(await ctx.setSessionModel(targetModel))) {
			const message = `Could not switch to ${targetModel.provider}/${targetModel.id}.`;
			ctx.notify(message, "error");
			return { enabled: baseModel === undefined, applied: false, recordedTier: "auto", message };
		}
	}

	ctx.setSessionFastMode(enabled);
	const labelModel = targetModel ?? model;
	const message = `Fast mode ${enabled ? "enabled" : "disabled"}: ${labelModel.id}`;
	ctx.notify(message, "info");
	return { enabled, applied: true, recordedTier: tier, message };
}

function toCompletions(values: readonly string[], prefix: string): AutocompleteItem[] | null {
	const matches = values.filter((value) => value.startsWith(prefix.trim()));
	return matches.length > 0 ? matches.map((value) => ({ value, label: value })) : null;
}

function toFastModeContext(pi: ExtensionAPI, ctx: ExtensionCommandContext): FastModeContext {
	return {
		cwd: ctx.cwd,
		agentDir: ctx.agentDir,
		model: ctx.model,
		modelRegistry: ctx.modelRegistry,
		serviceTier: ctx.serviceTier,
		isProjectTrusted: () => ctx.isProjectTrusted(),
		notify: (message, level) => ctx.ui.notify(message, level),
		setSessionModel: (model) => pi.setSessionModel(model),
		setSessionFastMode: (enabled) => pi.setSessionFastMode(enabled),
	};
}

export default function serviceTierExtension(pi: ExtensionAPI): void {
	let settingsServiceTier: ServiceTier | undefined;
	/**
	 * Session-level fast mode for Codex models that have no `-fast` catalog sibling.
	 *
	 * The catalog generator emits `-fast` priority variants only for the direct
	 * `openai` provider, so `chatgpt-subscription` models never have a switch target. The
	 * ChatGPT backend still offers the tier to subscriptions:
	 * `chatgpt.com/backend-api/codex/models` advertises a `priority` service tier
	 * labelled "Fast" ("1.5x speed, increased usage")
	 * for gpt-5.4/5.5/5.6-*, and the first-party Codex CLI sends
	 * `service_tier: "priority"` on subscription OAuth. The response echo is not a
	 * confirmation channel — it reads `auto`/`default` whether or not a tier was
	 * sent — so this toggle drives the request field directly. See issue #545.
	 */
	let sessionFastMode = false;
	/**
	 * The per-model memory tier `/fast` last wrote or read for the active base model this
	 * session. Lives only to suppress an inherited priority when the user turns fast off in
	 * the SAME session: the host's resolved `ctx.serviceTier` is recomputed on model switch,
	 * not on a memory write, so without this an in-session `/fast off` (no model swap) would
	 * keep sending `priority` until a restart. Scoped to the active base key (re-derived on
	 * model_select for the incoming model) so it never leaks across models.
	 */
	let liveMemoryTier: ServiceTier | undefined;
	let liveMemoryKey: string | undefined;
	let lastUltrafastWarningKey: string | undefined;

	pi.on("session_start", async (_event, ctx) => {
		const settingsManager = SettingsManager.create(ctx.cwd, ctx.agentDir, { projectTrusted: ctx.isProjectTrusted() });
		settingsServiceTier = settingsManager.getOpenAIServiceTier();

		const model = ctx.model;
		if (model?.api !== OPENAI_CODEX_RESPONSES_API) {
			sessionFastMode = false;
			pi.setSessionFastMode(false);
			return;
		}

		// Fast mode is remembered per model, so a new session inherits the user's last choice for
		// THIS model instead of silently starting off. A model whose catalog/scoped tier is already
		// `priority` (a models.json priority entry, or a `-fast`-less codex model) is treated as
		// fast-active when nothing is remembered; an explicit remembered `"auto"` (`/fast off`)
		// wins over that inheritance. Malformed values read back as undefined.
		//
		// The flag is derived from the POST-swap model for ordinary starts, but an explicit `-fast`
		// selection is an explicit fast-mode request even though its catalog tier disappears with the
		// swap to the base model. Preserve the requested level across that swap as well; the session
		// setter clamps it against the base model's thinkingLevelMap without changing global defaults.
		const remembered = getRememberedServiceTier(settingsManager, ctx.modelRegistry, model);
		const requestedThinkingLevel = pi.getThinkingLevel();

		const baseModel = findBaseModel(ctx.modelRegistry, model);
		if (baseModel) {
			await pi.setSessionModel(baseModel);
			if (requestedThinkingLevel !== undefined) {
				pi.setSessionThinkingLevel(requestedThinkingLevel);
			}
		}

		sessionFastMode =
			ctx.serviceTier !== "ultrafast" &&
			(baseModel !== undefined ||
				remembered === PRIORITY_TIER ||
				(remembered === undefined && ctx.serviceTier === PRIORITY_TIER));
		pi.setSessionFastMode(sessionFastMode);
		const memoryModel = resolveServiceTierMemoryModel(ctx.modelRegistry, model);
		liveMemoryKey = `${memoryModel.provider}/${memoryModel.id}`;
		liveMemoryTier = remembered;
	});

	pi.on("model_select", (event, ctx) => {
		// A model switch changes the base key the memory lives under, so the live tier is RE-DERIVED
		// for the incoming model instead of merely dropped: dropping it would leave a remembered
		// "auto" unable to suppress a catalog-inherited priority after switching away and back in one
		// session, silently re-sending the tier `/fast off` turned off. Per-key scoping is preserved —
		// each model reads ITS OWN memory, never the previous model's.
		const settingsManager = SettingsManager.create(ctx.cwd, ctx.agentDir, { projectTrusted: ctx.isProjectTrusted() });
		const memoryModel = resolveServiceTierMemoryModel(ctx.modelRegistry, event.model);
		liveMemoryKey = `${memoryModel.provider}/${memoryModel.id}`;
		liveMemoryTier = getRememberedServiceTier(settingsManager, ctx.modelRegistry, event.model);

		// `service_tier` is an OpenAI-family request field, so hopping to a non-Codex model leaves the
		// intent with nothing to act on: `before_provider_request` already refuses to emit the tier
		// there, but the session flag kept `isFastModeActive()` (and with it the RPC `fastMode` and the
		// lightning indicator) claiming fast for a model that can never be served at that tier.
		//
		// Except for an explicit Ultrafast selection, Codex -> Codex keeps the SESSION intent across a
		// mid-session Codex switch (see service-tier-extension.test.ts "keeps session fast mode on
		// across a mid-session switch to another Codex model"), and an incoming model's remembered
		// "auto" is honored on the wire by `liveMemoryTier` below, not by clearing the flag here.
		if (sessionFastMode && (event.model.api !== OPENAI_CODEX_RESPONSES_API || ctx.serviceTier === "ultrafast")) {
			sessionFastMode = false;
			pi.setSessionFastMode(false);
			return;
		}

		// The session's own request path now carries `effectiveServiceTier` (sdk streamFn), which the
		// switch just re-resolved from the incoming model's catalog. A remembered "auto" for a Codex
		// model whose catalog says priority therefore has to reach SESSION state, not only this
		// extension's payload hook: `setSessionFastMode(false)` clears exactly a catalog-inherited
		// Codex priority (never a scoped/favorite `:priority` pin), so both writers agree.
		if (
			!sessionFastMode &&
			liveMemoryTier === "auto" &&
			event.model.api === OPENAI_CODEX_RESPONSES_API &&
			ctx.modelRegistry.getServiceTier(event.model) === PRIORITY_TIER
		) {
			pi.setSessionFastMode(false);
		}
	});

	pi.registerCommand("fast", {
		description: "Turn ChatGPT Subscription fast mode on or off for the current model",
		argumentHint: "[on|off]",
		requiresArguments: false,
		getArgumentCompletions: (prefix) => toCompletions(FAST_ARGUMENTS, prefix),
		handler: async (args, ctx) => {
			const argument = args.trim().toLowerCase();
			if (argument !== "" && !FAST_ARGUMENTS.includes(argument as FastArgument)) {
				ctx.ui.notify(FAST_USAGE, "error");
				return;
			}

			// No argument keeps the established toggle UX.
			const active = sessionFastMode || ctx.serviceTier === PRIORITY_TIER;
			const enabled = argument === "" ? !active : argument === "on";
			const result = await applyFastMode(toFastModeContext(pi, ctx), enabled);
			sessionFastMode = result.enabled;
			// Track this session's own write AFTER applyFastMode's internal model switch (which fires
			// model_select and clears the live tier). Keyed to the active base model so a later switch
			// cannot carry it across models.
			if (result.applied && ctx.model) {
				const memoryModel = resolveServiceTierMemoryModel(ctx.modelRegistry, ctx.model);
				liveMemoryKey = `${memoryModel.provider}/${memoryModel.id}`;
				liveMemoryTier = result.recordedTier;
			}
		},
	});

	pi.on("before_provider_request", (event, ctx) => {
		let effectiveServiceTier: ServiceTier | undefined;
		if (ctx.serviceTier === "ultrafast") {
			effectiveServiceTier = ctx.serviceTier;
		} else if (ctx.model?.api === OPENAI_CODEX_RESPONSES_API) {
			if (sessionFastMode) {
				effectiveServiceTier = PRIORITY_TIER;
			} else {
				const memoryModel = ctx.model ? resolveServiceTierMemoryModel(ctx.modelRegistry, ctx.model) : undefined;
				const activeBaseKey = memoryModel ? `${memoryModel.provider}/${memoryModel.id}` : undefined;
				// Same-session /fast off: the host's resolved ctx.serviceTier is only recomputed on a
				// model switch, so an inherited priority would otherwise keep emitting until a restart.
				// Only a CATALOG-explained priority may be suppressed: a priority the catalog does not
				// explain is an explicit scoped/favorite `:priority` pin, which outranks the memory
				// (same discriminator `applyFastMode` uses to refuse `/fast off` under a pin).
				const catalogExplainsPriority =
					ctx.model !== undefined && ctx.modelRegistry.getServiceTier(ctx.model) === PRIORITY_TIER;
				if (
					liveMemoryTier === "auto" &&
					activeBaseKey === liveMemoryKey &&
					ctx.serviceTier === PRIORITY_TIER &&
					catalogExplainsPriority
				) {
					effectiveServiceTier = undefined;
				} else {
					effectiveServiceTier = ctx.serviceTier;
				}
			}
		} else {
			effectiveServiceTier = ctx.serviceTier ?? settingsServiceTier;
		}
		const requestModel = ctx.model
			? { provider: ctx.model.provider, id: getRequestModelId(ctx.modelRegistry, ctx.model) }
			: undefined;
		const warning = requestModel ? ultrafastSelectionWarning(requestModel, effectiveServiceTier) : undefined;
		const warningKey = warning ? `${requestModel?.provider}/${requestModel?.id}:${warning}` : undefined;
		if (warning && warningKey !== lastUltrafastWarningKey) ctx.ui.notify(warning, "warning");
		lastUltrafastWarningKey = warningKey;

		const providerServiceTier = serviceTierForProvider(ctx.model?.provider, effectiveServiceTier);
		if (effectiveServiceTier === "ultrafast" && providerServiceTier === undefined) {
			return removeServiceTierFromPayload(ctx.model?.api, event.payload);
		}
		return addServiceTierToPayload(ctx.model?.api, event.payload, providerServiceTier);
	});
}
