import { homedir } from "node:os";
import { Type } from "typebox";
import { defineTool, type ExtensionContext } from "../../../types.ts";

import { websearchConfigPaths } from "./config.ts";
import { sharedKeylessAdmission } from "./keyless-admission.ts";
import { attemptRouteLabel } from "./route-attempts.ts";
import { buildNativeEntries, type NativeModelInfo, type NativeModelRegistry } from "./native.ts";
import { renderSearchCall, renderSearchResult } from "./renderers.ts";
import {
	createSearchRoutingState,
	formatSearchText,
	performSearch,
	providerEntryLabel,
	type SearchRoutingState,
} from "./search.ts";
import { resolveNativeSearchModel } from "./search-model.ts";
import { resolveSessionLoginEntries } from "./session-login-entries.ts";
import type {
	ConfigLoadResult,
	SearchDetails,
	SearchErrorDetails,
	SearchProgressDetails,
	SearchRenderDetails,
	WebsearchConfig,
} from "./types.ts";

const Params = Type.Object(
	{
		query: Type.String({ minLength: 2, description: "The search query to use" }),
		allowed_domains: Type.Optional(
			Type.Array(Type.String(), {
				description:
					"Only include search results from these domains. Cannot be combined with a non-empty blocked_domains.",
			}),
		),
		blocked_domains: Type.Optional(
			Type.Array(Type.String(), {
				description:
					"Never include search results from these domains. Cannot be combined with a non-empty allowed_domains.",
			}),
		),
		max_results: Type.Optional(
			Type.Integer({
				description:
					"Maximum number of results to return, 1-50. Outranks a websearch.json entry's maxResults for this call; values outside the range are clamped.",
			}),
		),
	},
	{ additionalProperties: false },
);

const DEFAULT_MAX_RESULTS = 10;
const MIN_MAX_RESULTS = 1;
const MAX_MAX_RESULTS = 50;

/** The count a single call asked for, clamped to the supported range. */
function perCallMaxResults(value: number): number {
	return Math.min(MAX_MAX_RESULTS, Math.max(MIN_MAX_RESULTS, Math.trunc(value)));
}

/** The config a search runs on, asked at each search so the provider can gate it on the context's fresh trust. */
export type ConfigProvider = (ctx: ExtensionContext | undefined) => ConfigLoadResult | Promise<ConfigLoadResult>;
type WebSearchTool = ReturnType<typeof defineTool<typeof Params, SearchRenderDetails>>;

async function configWithNativeRoute(
	config: WebsearchConfig,
	ctx:
		| {
				model: NativeModelInfo | undefined;
				modelRegistry: NativeModelRegistry;
				sessionManager?: { getSessionId(): string };
		  }
		| undefined,
	signal: AbortSignal | undefined,
): Promise<WebsearchConfig> {
	if (!config.auto) return config;
	const choice = resolveNativeSearchModel(ctx?.model, ctx?.modelRegistry, config.nativeModel);
	const searchModel = choice?.fallbackModel
		? { model: choice.model, fallbackModel: choice.fallbackModel }
		: choice && { model: choice.model };
	const nativeEntries = await buildNativeEntries(
		ctx?.model,
		ctx?.modelRegistry,
		signal,
		searchModel,
		ctx?.sessionManager?.getSessionId(),
	);
	return nativeEntries.length > 0 ? { ...config, providers: [...nativeEntries, ...config.providers] } : config;
}

function formatSearchProgressText(details: SearchProgressDetails): string {
	if (details.currentProvider) {
		return `Searching "${details.query}" via ${details.currentProvider}`;
	}
	const route = details.providerLabels.length > 0 ? details.providerLabels.join(" -> ") : "configured providers";
	return `Searching "${details.query}" via ${route}`;
}

function searchErrorDetails(query: string, error: string, reason?: SearchErrorDetails["reason"]): SearchErrorDetails {
	return { phase: "error", query, error, ...(reason ? { reason } : {}) };
}

export interface WebSearchToolOptions {
	onSearchComplete?: (details: SearchDetails) => void;
}

/** The one Tool Guidelines bullet; the server-search `## Web Search` section states it instead (senpi#5335). */
export const WEB_SEARCH_CITE_GUIDELINE = "web_search used -> cite returned URLs in final answer.";

export function createWebSearchTool(getConfig: ConfigProvider, options: WebSearchToolOptions = {}): WebSearchTool {
	const admission = sharedKeylessAdmission();
	let routingState: SearchRoutingState | undefined;
	let routingKey = "";

	return defineTool<typeof Params, SearchRenderDetails>({
		name: "web_search",
		runs: "brain",
		workspaceEffect: "read",
		label: "Web Search",
		description: "Search the web for current information and return source URLs for citation.",
		promptSnippet: "Search the web for current information, documentation, news, or external facts.",
		promptGuidelines: [WEB_SEARCH_CITE_GUIDELINE],
		fullPromptGuidelines: ["After using web_search, cite relevant returned URLs in the final answer."],
		parameters: Params,
		async execute(_toolCallId, params, signal, onUpdate, ctx: ExtensionContext) {
			if (params.allowed_domains?.length && params.blocked_domains?.length) {
				const message = "Error: Cannot specify both allowed_domains and blocked_domains in the same request";
				const details = searchErrorDetails(params.query, message);
				return { content: [{ type: "text", text: message }], details };
			}

			const loaded = await getConfig(ctx);
			if (!loaded.ok) {
				const details = searchErrorDetails(params.query, loaded.message, loaded.reason);
				return { content: [{ type: "text", text: loaded.message }], details };
			}

			const configuredMaxResults = loaded.config.providers[0]?.maxResults ?? DEFAULT_MAX_RESULTS;
			const callMaxResults = params.max_results === undefined ? undefined : perCallMaxResults(params.max_results);
			const maxResults = callMaxResults ?? configuredMaxResults;
			const listed = await resolveSessionLoginEntries(loaded.config, ctx, signal);
			const config = await configWithNativeRoute(listed, ctx, signal);
			if (config.providers.length === 0 && loaded.config.providers.length > 0) {
				const message =
					"No web search provider is usable: the websearch.json entries that rely on a senpi login have no matching login.";
				return { content: [{ type: "text", text: message }], details: searchErrorDetails(params.query, message) };
			}
			const progressDetails: SearchProgressDetails = {
				phase: "searching",
				query: params.query,
				providerLabels: config.providers.map(providerEntryLabel),
				maxResults,
				strategy: config.strategy,
				...(params.allowed_domains ? { allowedDomains: params.allowed_domains } : {}),
				...(params.blocked_domains ? { blockedDomains: params.blocked_domains } : {}),
			};
			onUpdate?.({
				content: [{ type: "text", text: formatSearchProgressText(progressDetails) }],
				details: progressDetails,
			});

			const nextRoutingKey = `${config.strategy}:${config.providers.map((provider) => provider.id ?? provider.provider).join("|")}`;
			if (
				!routingState ||
				routingKey !== nextRoutingKey ||
				routingState.successCounts.length !== config.providers.length
			) {
				routingState = createSearchRoutingState(config.providers.length, admission);
				routingKey = nextRoutingKey;
			}
			const request = {
				query: params.query,
				maxResults,
				...(callMaxResults === undefined ? {} : { maxResultsFromCall: true }),
				...(params.allowed_domains === undefined ? {} : { allowedDomains: params.allowed_domains }),
				...(params.blocked_domains === undefined ? {} : { blockedDomains: params.blocked_domains }),
			};
			const details = await performSearch(
				config,
				request,
				signal,
				routingState,
				(providerLabel, attempts, routeLabels) => {
					const attemptProgress: SearchProgressDetails = {
						...progressDetails,
						currentProvider: providerLabel,
						attempts: [...attempts],
						routeLabels: [...routeLabels],
					};
					onUpdate?.({
						content: [{ type: "text", text: formatSearchProgressText(attemptProgress) }],
						details: attemptProgress,
					});
				},
			);
			options.onSearchComplete?.(details);
			const text = details.error
				? withFreeChainGuidance(formatSearchText(details), details, ctx)
				: formatSearchText(details);
			return { content: [{ type: "text", text }], details };
		},
		renderCall: (args, theme) => renderSearchCall(args, theme),
		renderResult: (result, options, theme) => renderSearchResult(result, options, theme),
	});
}

function withFreeChainGuidance(text: string, details: SearchDetails, ctx: ExtensionContext): string {
	const blocked = (details.attempts ?? []).filter((attempt) => attempt.blocked || attempt.skipped);
	if (blocked.length === 0 || !details.error) return text;
	const paths = websearchConfigPaths(ctx.cwd ?? process.cwd(), homedir(), ctx.isProjectTrusted());
	return [
		text,
		"",
		`Free search routes are blocked or rate-limited right now (${blocked
			.map((attempt) => attemptRouteLabel(attempt))
			.join(
				", ",
			)}). Configure a keyed provider (exa, brave, kagi, ...) or a self-hosted SearXNG in websearch.json: ${paths.join(
			", ",
		)}.`,
	].join("\n");
}
