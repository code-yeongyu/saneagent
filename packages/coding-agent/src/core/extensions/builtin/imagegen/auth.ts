import { type BuiltinProvider, getBuiltinImageModels, getBuiltinProviders } from "@earendil-works/pi-ai/providers/all";
import type {
	CredentialAuthResult,
	CredentialModel,
	CredentialResolver,
	ProviderCredential,
} from "../../../runtime/credential-resolver.ts";
import { credentialParts, isPlaceholderKey, nonEmpty, OPENAI_BASE_URL, sameBaseUrl } from "./credentials.ts";
import { configuredOpenAiTier, resolveConfiguredOpenAi } from "./openai-auth.ts";

export type ImageGenAuthModel = CredentialModel;

export type ImageGenRegistryAuthResult = CredentialAuthResult;

export type ImageGenProviderAuthResult = ProviderCredential;

export type ImageGenAuthRegistry<TModel extends ImageGenAuthModel = ImageGenAuthModel> = Pick<
	CredentialResolver<TModel>,
	| "authStorage"
	| "getAll"
	| "getApiKeyAndHeaders"
	| "getProviderAuth"
	| "getProviderAuthStatus"
	| "providerAuthIsHeaderOnly"
>;

export interface ResolveImageGenAuthDeps<TModel extends ImageGenAuthModel = ImageGenAuthModel> {
	modelRegistry: ImageGenAuthRegistry<TModel>;
	env?: Readonly<Record<string, string | undefined>>;
	/** The calling session, so a gateway's key belongs to the account that session uses. */
	sessionId?: string;
}

export interface ImageGenResolvedAuth {
	kind: "native-openai" | "gateway";
	apiKey: string | undefined;
	baseUrl: string;
	headers?: Record<string, string>;
	provenance: "store" | "env" | "provider-config";
	providerId?: string;
}

export type ImageGenAuthResolution = ImageGenResolvedAuth | { kind: "none"; reason: string };

/**
 * One source the tool may send the request to. `fallthrough` is true only for a gateway found by
 * scanning models.json: when it has no images endpoint (404/405) the tool tries the next candidate.
 * A source the user chose (a stored or overridden `openai`, the PI_IMAGE_GEN_PROVIDER pin, or
 * OPENAI_API_KEY) never falls through, so its failure is reported as is.
 */
export interface ImageGenCandidate extends ImageGenResolvedAuth {
	fallthrough: boolean;
}

export const SETUP_REASON =
	'Image generation is not configured. Store an OpenAI API key for provider "openai", configure an OpenAI-compatible gateway in models.json and optionally pin it with PI_IMAGE_GEN_PROVIDER, or set OPENAI_API_KEY.';

function isGatewayApi(api: string | undefined): boolean {
	return api === "openai-completions" || api === "openai-responses";
}

const BUILTIN_PROVIDERS: ReadonlySet<string> = new Set(getBuiltinProviders());

/**
 * Whether scanning may send OpenAI Images requests to `providerId` (senpi#5674). A built-in provider
 * answers from its generated image catalog: it qualifies only when that catalog lists an
 * `openai-images` model, so a chat-only OpenAI-compatible API such as xAI's is never scanned. A provider
 * the user declared in models.json has no catalog entry, so it is scanned and the 404/405 fall-through
 * probes it.
 */
function servesOpenAiImages(providerId: string): boolean {
	if (!BUILTIN_PROVIDERS.has(providerId)) return true;
	return getBuiltinImageModels(providerId as BuiltinProvider).some((model) => model.api === "openai-images");
}

function compareText(left: string, right: string): number {
	if (left < right) return -1;
	if (left > right) return 1;
	return 0;
}

function compareProviderIds(left: string, right: string): number {
	const leftMatches = /openai/i.test(left);
	const rightMatches = /openai/i.test(right);
	if (leftMatches !== rightMatches) return leftMatches ? -1 : 1;
	return compareText(left, right);
}

function groupGatewayModels<TModel extends ImageGenAuthModel>(models: readonly TModel[]): Map<string, TModel> {
	const groups = new Map<string, TModel>();
	const ordered = [...models].sort(
		(left, right) => compareText(left.provider, right.provider) || compareText(left.id, right.id),
	);
	for (const model of ordered) {
		if (model.provider === "openai" || !isGatewayApi(model.api) || !nonEmpty(model.baseUrl)) continue;
		if (!groups.has(model.provider)) groups.set(model.provider, model);
	}
	return groups;
}

async function resolveGateway<TModel extends ImageGenAuthModel>(
	providerId: string,
	model: TModel,
	registry: ImageGenAuthRegistry<TModel>,
	sessionId: string | undefined,
): Promise<ImageGenResolvedAuth | undefined> {
	const baseUrl = nonEmpty(model.baseUrl);
	if (!baseUrl) return undefined;
	let resolved: ImageGenRegistryAuthResult;
	try {
		resolved =
			sessionId === undefined
				? await registry.getApiKeyAndHeaders(model)
				: await registry.getApiKeyAndHeaders(model, { sessionId });
	} catch {
		return undefined;
	}
	if (!resolved.ok) return undefined;
	const credentials = credentialParts(resolved);
	if (!credentials) return undefined;
	return {
		kind: "gateway",
		...credentials,
		baseUrl,
		provenance: "provider-config",
		providerId,
	};
}

/**
 * Yields the image sources in precedence order, resolving each one's credentials only when the
 * previous candidate fell through: a stored `openai` key, the PI_IMAGE_GEN_PROVIDER pin, a
 * models.json `openai` override, scanned gateways, then OPENAI_API_KEY.
 */
export async function* imageGenCandidates<TModel extends ImageGenAuthModel>(
	deps: ResolveImageGenAuthDeps<TModel>,
): AsyncGenerator<ImageGenCandidate> {
	const registry = deps.modelRegistry;
	const env = deps.env ?? process.env;
	const openai = await resolveConfiguredOpenAi(registry, deps.sessionId);
	if (openai?.tier === "store") {
		yield { ...openai.resolution, fallthrough: false };
		return;
	}

	const groups = groupGatewayModels(registry.getAll());
	const pinnedProvider = nonEmpty(env.PI_IMAGE_GEN_PROVIDER);
	const pinnedModel = pinnedProvider === undefined ? undefined : groups.get(pinnedProvider);
	if (pinnedProvider !== undefined && pinnedModel !== undefined) {
		const pinned = await resolveGateway(pinnedProvider, pinnedModel, registry, deps.sessionId);
		if (pinned) {
			yield { ...pinned, fallthrough: false };
			return;
		}
	}

	if (openai) {
		yield { ...openai.resolution, fallthrough: false };
		return;
	}

	const providerIds = [...groups.keys()]
		.filter((providerId) => providerId !== pinnedProvider && servesOpenAiImages(providerId))
		.sort(compareProviderIds);
	for (const providerId of providerIds) {
		const model = groups.get(providerId);
		if (!model) continue;
		const gateway = await resolveGateway(providerId, model, registry, deps.sessionId);
		if (gateway) yield { ...gateway, fallthrough: true };
	}

	const envApiKey = nonEmpty(env.OPENAI_API_KEY);
	if (envApiKey && !isPlaceholderKey(envApiKey)) {
		yield {
			kind: "native-openai",
			apiKey: envApiKey,
			baseUrl: OPENAI_BASE_URL,
			provenance: "env",
			fallthrough: false,
		};
	}
}

export type ImageGenAvailability =
	| Pick<ImageGenResolvedAuth, "kind" | "provenance" | "providerId">
	| { kind: "none"; reason: string };

function storedPlaceholderKey(stored: unknown): boolean {
	return (
		typeof stored === "object" &&
		stored !== null &&
		"type" in stored &&
		stored.type === "api_key" &&
		"key" in stored &&
		typeof stored.key === "string" &&
		isPlaceholderKey(stored.key)
	);
}

/**
 * Whether image generation has a source, in the precedence `imageGenCandidates` uses, read from
 * configuration only (senpi#5707). Session open and every request ask this, so it never resolves a
 * key: a `!command` key helper, an OAuth refresh or a token mint runs when the tool actually sends
 * a request, where `imageGenCandidates` still falls through a source that fails and a configured
 * source that resolves to nothing is reported as `credential_unavailable`. Without resolving,
 * placeholder keys are recognized only where their value is readable here (a stored credential,
 * OPENAI_API_KEY); one inside a models.json key or a provider env var counts as configured and
 * fails at use. A registry that cannot report provider auth status statically is resolved as before.
 */
export async function imageGenAvailability<TModel extends ImageGenAuthModel>(
	deps: ResolveImageGenAuthDeps<TModel>,
): Promise<ImageGenAvailability> {
	const registry = deps.modelRegistry;
	const authStatus = registry.getProviderAuthStatus;
	if (authStatus === undefined) {
		const auth = await resolveImageGenAuth(deps);
		return auth.kind === "none"
			? auth
			: { kind: auth.kind, provenance: auth.provenance, providerId: auth.providerId };
	}
	const keyed = (providerId: string): boolean => {
		const status = authStatus.call(registry, providerId);
		if (!status.configured || status.ambient === true) return false;
		if (status.source === "runtime") return true;
		if (status.source === "stored") return !storedPlaceholderKey(registry.authStorage.get(providerId));
		// Resolution needs an API key; a provider configured with credential headers alone never yields one.
		return registry.providerAuthIsHeaderOnly?.(providerId) !== true;
	};
	const openAiKind = (baseUrl: string) => (sameBaseUrl(baseUrl, OPENAI_BASE_URL) ? "native-openai" : "gateway");
	const env = deps.env ?? process.env;
	const openai = configuredOpenAiTier(registry);
	if (openai?.tier === "store" && keyed("openai")) {
		return { kind: openAiKind(openai.baseUrl), provenance: "store", providerId: "openai" };
	}
	const groups = groupGatewayModels(registry.getAll());
	const pinnedProvider = nonEmpty(env.PI_IMAGE_GEN_PROVIDER);
	if (pinnedProvider !== undefined && groups.has(pinnedProvider) && keyed(pinnedProvider)) {
		return { kind: "gateway", provenance: "provider-config", providerId: pinnedProvider };
	}
	if (openai !== undefined && keyed("openai")) {
		return { kind: openAiKind(openai.baseUrl), provenance: openai.tier, providerId: "openai" };
	}
	const gateway = [...groups.keys()]
		.filter((providerId) => providerId !== pinnedProvider && servesOpenAiImages(providerId))
		.sort(compareProviderIds)
		.find(keyed);
	if (gateway !== undefined) return { kind: "gateway", provenance: "provider-config", providerId: gateway };
	const envApiKey = nonEmpty(env.OPENAI_API_KEY);
	if (envApiKey && !isPlaceholderKey(envApiKey)) return { kind: "native-openai", provenance: "env" };
	return { kind: "none", reason: SETUP_REASON };
}

/**
 * The logged-in built-in providers that scanning passed over because their API serves no OpenAI Images
 * endpoint, so a setup failure can say why they were not used. Only called once no candidate remains.
 */
export async function unsupportedImageGateways<TModel extends ImageGenAuthModel>(
	deps: ResolveImageGenAuthDeps<TModel>,
): Promise<string[]> {
	const unsupported: string[] = [];
	for (const [providerId, model] of groupGatewayModels(deps.modelRegistry.getAll())) {
		if (servesOpenAiImages(providerId)) continue;
		if (await resolveGateway(providerId, model, deps.modelRegistry, deps.sessionId)) unsupported.push(providerId);
	}
	return unsupported;
}

/** The setup guidance, naming any logged-in providers that were not used because they cannot generate images. */
export function setupReason(unsupported: readonly string[]): string {
	if (unsupported.length === 0) return SETUP_REASON;
	const names = unsupported.join(", ");
	return `${SETUP_REASON} Not used: ${names} (no OpenAI Images endpoint; pin one with PI_IMAGE_GEN_PROVIDER to try it anyway).`;
}

export async function resolveImageGenAuth<TModel extends ImageGenAuthModel>(
	deps: ResolveImageGenAuthDeps<TModel>,
): Promise<ImageGenAuthResolution> {
	const first = await imageGenCandidates(deps).next();
	if (first.done) return { kind: "none", reason: SETUP_REASON };
	const { fallthrough: _fallthrough, ...resolution } = first.value;
	return resolution;
}
