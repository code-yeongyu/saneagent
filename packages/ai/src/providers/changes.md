## 2026-12-08 - Custom gateways inherit only model-intrinsic catalog compat (senpi#6286 follow-up to #7215)

### What changed

- `packages/ai/src/providers/all.ts`: `findBuiltinModelCompat` returns another provider's catalog compat only through an allowlist of model-intrinsic boolean fields (`MODEL_INTRINSIC_COMPAT_FIELDS`); several routes keep the fields they agree on by `===`. The same provider's own entry is still returned whole. The lookup uses `Object.hasOwn` and skips `undefined` values.

### Why

- `packages/ai/src/providers/all.ts`: a single route serving an id handed its whole compat to every custom gateway, so vendor body fields (`veniceParameters`), session-affinity headers, anthropic cache-control, Z.AI tool streaming, chat-template args, reasoning wire formats and token-field names reached gateways that reject them and that `models.json` cannot unset.

### Why an extension could not handle it

- `packages/ai/src/providers/all.ts`: the catalog lookup runs inside core model composition for every `models.json` model, before any extension sees the model.

### Expected merge conflict zones

- `packages/ai/src/providers/all.ts` (LOW): `findBuiltinModelCompat` and the allowlist above it.

## 2026-11-02 - Keyless cloud resolutions carry requestTimeAuth (senpi#3840)

### What changed

- `packages/ai/src/providers/amazon-bedrock.ts`: every `{ auth: {} }` resolution (bearer token env, stored profile, and the ambient credential-chain branches) sets `requestTimeAuth: true`; `ambient` is unchanged.
- `packages/ai/src/providers/google-vertex.ts`: both ADC resolutions (stored choice and ambient) set `requestTimeAuth: true`.
- `packages/ai/src/providers/anthropic.ts`: the workload identity federation resolution sets `requestTimeAuth: true`.

### Why

- senpi#3840: these resolutions carry no key or credential header because the SDK authenticates at send time, so compaction refused the stored-profile and bearer-token Bedrock branches although normal turns worked.

### Why an extension could not handle it

- The built-in provider resolvers produce these results; only they know which branch authenticates at request time.

### Expected merge conflict zones

- LOW: the `resolve` return literals in each provider's api-key auth.

## 2026-11-22 - Match custom gateway models to catalog compatibility flags (senpi#6286)

### What changed

- `packages/ai/src/providers/all.ts` looks up compatibility flags by exact model ID and API. A matching provider wins; otherwise, only fields shared by all matching routes are returned.

### Why

- Gateways need known model quirks without inheriting flags specific to another route.

### Why an extension could not handle it

- The built-in catalog owns the route data used to resolve ambiguous matches.

### Expected merge conflict zones

- Built-in model lookup and normalization in `all.ts`.

## 2026-11-22 - Reject blank Vertex login fields (senpi#5145)

### What changed

- `packages/ai/src/providers/google-vertex.ts` rejects a blank project ID or location during ADC and service-account login.

### Why

- Login previously returned a credential containing the blank answer. Existing credentials still use the environment fallback at resolution time.

### Why an extension could not handle it

- The built-in Vertex provider collects these answers and returns the credential for storage.

### Expected merge conflict zones

- The project and location prompts in the Vertex provider.

## 2026-11-22 - Distinguish Kimi K3.1 Pro from its off-capable siblings (#5720)

### What changed

- Both K3.1 Pro rows declare that disabled thinking is unsupported (`supportsDisabledThinking: false`). K3 and K3-256k keep their level maps, which offer low, high and max and veto `off`, so a carried-over `off` is sent at `low` for them too.

### Why

- Only K3.1 Pro's rejection of disabled thinking is measured (a 400 on every attempt). K3's picker (low, high, max, pinned by the catalog test) stays as verified; no measurement shows K3 accepting a disabled turn, so the catalog does not offer it.

### Why an extension could not handle it

- The built-in level map drives the agent's send-time clamp and catalog consumers.

### Expected merge conflict zones

- The K3 and K3.1 Pro rows in `packages/ai/src/providers/kimi-coding.models.ts`.

## 2026-10-30 - Selected SIWC account lifecycle (part of #5003)

### What changed

- `packages/ai/src/providers/chatgpt-subscription.ts` routes reauthorization directly by the selected credential and dispatches revocation to the matching OAuth flow.

### Why

- Returning SIWC accounts must reuse their issued registration and cannot switch to legacy during reauthorization. Sign-out must reach the SIWC revocation hook.

### Why an extension could not handle it

- Provider composition owns credential-route dispatch before terminal or RPC interaction.

### Expected merge conflict zones

- The ChatGPT subscription OAuth login, refresh and revoke object.

## 2026-10-30 - Shared ChatGPT sign-in route choice (part of senpi#5003)

### What changed

- `packages/ai/src/providers/chatgpt-subscription.ts`: offers Continue with ChatGPT first and preserves a legacy sign-in choice through the existing OAuth interaction.

### Why

- Terminal and RPC login clients need the same SIWC-first route selection without removing sign-in for existing users.

### Why an extension could not handle it

- The existing provider owns the OAuth login implementation shared by those clients.

### Expected merge conflict zones

- The ChatGPT Subscription OAuth login function, alongside W3 reauthorization integration.

## 2026-10-30 - Register SIWC on the existing ChatGPT provider (part of senpi#5003)

### What changed

- `packages/ai/src/providers/chatgpt-subscription.ts`: new sign-ins use the validated SIWC flow, receive a saved SIWC route and expose the Continue with ChatGPT label.

### Why

- `packages/ai/src/providers/chatgpt-subscription.ts`: option A keeps new and legacy ChatGPT accounts in one provider and one pool.

### Why an extension could not handle it

- `packages/ai/src/providers/chatgpt-subscription.ts`: CLI/TUI auth enumeration uses this builtin provider.

### Expected merge conflict zones

- `packages/ai/src/providers/chatgpt-subscription.ts`: OAuth login registration.

## 2026-10-30 - Dispatch ChatGPT slots by their saved route (part of senpi#5003)

### What changed

- `packages/ai/src/providers/chatgpt-subscription.ts`: derive SIWC public Responses auth and dispatch with `compat.siwc`, preserving exact upstream model aliases and the unchanged legacy adapter. Select the permitted `web_search` tool type so the default search extension does not inject the unsupported preview variant.

### Why

- `packages/ai/src/providers/chatgpt-subscription.ts`: one provider must serve both existing Codex sessions and new public-API sessions.

### Why an extension could not handle it

- `packages/ai/src/providers/chatgpt-subscription.ts`: the builtin provider owns OAuth derivation and adapter selection.

### Expected merge conflict zones

- `packages/ai/src/providers/chatgpt-subscription.ts`: OAuth registration and API map.

## 2026-10-31 - Fall back to env when stored google-vertex location is empty (senpi#5135)

### What changed

- `packages/ai/src/providers/google-vertex.ts`: use `||` instead of `??` when reading `credential?.env?.GOOGLE_CLOUD_LOCATION`, `GOOGLE_CLOUD_PROJECT`, and `GOOGLE_APPLICATION_CREDENTIALS` so an empty stored string falls back to ambient environment variables.

### Why

- senpi#2961: an empty stored location or project in user settings blocked env fallback, causing Vertex authentication to fail.

### Why an extension could not handle it

- Vertex provider authentication resolution is built into the core AI provider factory.

### Expected merge conflict zones

- LOW: `vertexAuth.resolve` in `packages/ai/src/providers/google-vertex.ts`.

## 2026-10-30 - ChatGPT Subscription reports the signed-in account (senpi#5009)

### What changed

- `packages/ai/src/providers/chatgpt-subscription.ts`: the provider's lazy OAuth declares `accountIdentity` from the access token.

### Why

- oh-my-openagent#9633: login dedupe needs the identity without loading the Node-only flow module.

### Why an extension could not handle it

- The builtin provider definition owns its OAuth surface.

### Expected merge conflict zones

- LOW: the `lazyOAuth({...})` call in `chatgptSubscriptionProvider`.

## 2026-10-27 - The Anthropic provider comment names the CLI sign-in (senpi#4436, S7)

### What changed

- `packages/ai/src/providers/anthropic.ts`: the comment on the absent subscription OAuth says the `anthropic-subscription` lane signs in through the bundled Claude Code CLI, not a shared OAuth flow.

### Why

- senpi#4436 (R7): the PKCE flow the comment pointed at is removed.

### Why an extension could not handle it

- Comment-only change in the builtin provider factory.

### Expected merge conflict zones

- LOW: the `auth` comment in `anthropicProvider`.

## 2026-10-26 - The faux provider captures block seeds at emission (senpi#4285, part of #4272)

### What changed

- `packages/ai/src/providers/faux.ts`: both the streamed and the deferred-fetch stream enable capture; each tool
  argument delta carries `parsedThrough: 0`, because faux never parses its generated chunks and only the end installs
  the arguments.

### Why

- Faux backs the unit tests and real-CLI QA; its streams must carry the same capture facts as provider streams so
  later stages can be exercised end to end (R3.C6.2).

### Why an extension could not handle it

- Capture has to run inside the stream's `push`, which only the provider controls.

### Expected merge conflict zones

- LOW: the two `createAssistantMessageEventStream()` sites in `createFauxCore` and the tool delta push in
  `streamWithDeltas`.

## 2026-10-24 - Kimi K3.1 Pro rows in the kimi-coding shard (senpi#4183)

### What changed

- `packages/ai/src/providers/kimi-coding.models.ts`: adds `chat:k3.1-pro` and `chat:k3.1-pro-highspeed` with the `k3` compat flags and image resize profile, the K3 thinking map, context 1048576, maxTokens 131072, text + image + video input, and the Moonshot API rates as implied cost (2 / 10 / 0.2 / 2 and 4 / 20 / 0.2 / 4 per MTok), like `k3`.

### Why

- Moonshot shipped K3.1 Pro on Kimi Code on 2026-10-23 under the ids `k3.1-pro` / `k3.1-pro-highspeed` (kimi.com/code/docs models page, checked 2026-10-24). Without a row the model could not be selected, and a mistyped id silently falls back to K2.8 Preview without thinking.

### Why an extension could not handle it

- The `kimi-coding` catalog is a hand-owned builtin shard; the builtin provider reads only this file.

### Expected merge conflict zones

- LOW: the `anthropic-messages` block of `packages/ai/src/providers/kimi-coding.models.ts`, between `chat:k3` and `chat:k3-256k`.

## 2026-10-16 - Xiaomi MiMo compat covers mimo-v2.6-pro (senpi v2026.10.16 release)

### What changed

- `packages/ai/src/providers/all.ts`: the Xiaomi MiMo compat normalization (reasoning content on assistant messages, DeepSeek thinking format, thinking cannot be disabled) applies to `mimo-v2.6-pro` as well as `mimo-v2.5-pro`.

### Why

- `packages/ai/src/providers/all.ts`: models.dev marked `mimo-v2.5-pro` deprecated, so a regenerated catalog drops it and `mimo-v2.6-pro` becomes the xiaomi default. Its generated entry already carries the same compat; the normalization keeps that guaranteed if a future regeneration loses it.

### Why an extension could not handle it

- `packages/ai/src/providers/all.ts`: built-in model normalization runs when the bundled catalog is loaded, before any extension.

### Expected merge conflict zones

- `packages/ai/src/providers/all.ts`: `normalizeBuiltinModel` and the Xiaomi provider/id sets above it.

## 2026-10-15 - Faux provider reports configurable response headers (senpi#3370)

### What changed

`RegisterFauxProviderOptions.responseHeaders` sets the headers every scripted response reports through `onResponse` (default none, unchanged behaviour).

- `packages/ai/src/providers/faux.ts`

### Why

Tests of code that reads provider response headers (subscription limit windows) need a provider that sends them, without a network call.

### Why an extension could not handle it

The faux provider is the in-tree test transport; an extension cannot change what it passes to `onResponse`.

### Expected merge conflict zones

The `onResponse` calls in the faux core and the options interface.

## 2026-10-14 - OpenCode Go registers the Google Generative AI transport (senpi#3342)

### What changed

- `packages/ai/src/providers/opencode-go.ts`: `opencodeGoProvider()` registers `google-generative-ai` (`withOpenCodeSessionHeader(googleGenerativeAIApi())`) beside its Anthropic Messages and OpenAI Completions/Responses transports, the same registration the OpenCode Zen provider (`opencode.ts`) already has. The provider's API union gains `google-generative-ai`.

### Why

- The refreshed models.dev catalog lists an OpenCode Go model in a `google-generative-ai` API group. Without a transport for it the typed catalog no longer fit the provider (TS2322), main stopped type-checking, and the v2026.10.14 release could not be cut. Registering the transport gives that model a working route instead of filtering it out.

### Why an extension could not handle it

- The builtin provider factory owns its transport map; an extension can register a separate provider but cannot add a transport to a builtin provider's catalog models.

### Expected merge conflict zones

- LOW: the import block, the API type union, and the `api` map of `opencodeGoProvider()`.

## 2026-10-14 - The direct anthropic provider offers no Claude subscription OAuth (senpi#3259)

### What changed

- `packages/ai/src/providers/anthropic.ts`: `anthropicProvider()` no longer registers the "Anthropic (Claude Pro/Max)" OAuth method; it keeps API-key, `ANTHROPIC_AUTH_TOKEN`, env and workload-identity auth. Claude subscriptions sign in through the coding-agent `anthropic-subscription` lane, which runs the same OAuth flow (`loadAnthropicOAuth`) behind the Claude Agent SDK.

### Why

- Anthropic bills a Claude subscription token sent straight to the Messages API as a third-party app: every request is refused with "Third-party apps now draw from your extra usage, not your plan limits", so a user who signed in this way could never use their plan (senpi#3259). The Agent SDK lane runs requests through Claude Code, the path that draws from plan limits.

### Why an extension could not handle it

- Login surfaces (TUI `/login`, RPC `get_auth_providers`, `AuthStorage.getOAuthProviders()`) enumerate `builtinProviders()` auth methods directly; an extension can add a provider but cannot remove a builtin provider's OAuth method.

### Expected merge conflict zones

- LOW: the `auth` block of `anthropicProvider()` and its two OAuth imports.

## 2026-10-11 - Keep unverified xAI search opt-in (senpi#3122 review)

### What changed

- `xai.ts` selects `web_search` as the Responses tool shape without enabling server search in the catalog. Users opt in with `supportsWebSearchPreview: true`.

### Why

- The held live probe returned HTTP 403; official documentation alone must not enable a route by default.

### Why an extension could not handle it

- The capability default is owned by the provider factory.

### Expected merge conflict zones

- The xAI model mapping.

## 2026-10-11 - xAI in-turn Responses search (senpi#3122)

### What changed

- `packages/ai/src/providers/xai.ts`: explicitly marks built-in Responses models with `supportsWebSearchPreview: true` and `webSearchToolType: "web_search"`, matching https://docs.x.ai/developers/tools/web-search.
- No model/API or credential migration is performed. Custom compatible routes declare their exact tool type separately.

### Why

xAI's built-in Responses route supports in-turn search and must not default to an auxiliary model.

### Why an extension could not handle it

Provider catalogue flags belong to the provider factory.

### Expected merge conflict zones

The mapped xAI model catalogue.

## 2026-10-09 - Restore providers-tracker coverage for upstream-modified paths (senpi#3006)

### What changed

- `packages/ai/src/providers/all.ts`: builtin provider set and fork-owned provider registration surviving catalog regeneration.
- `packages/ai/src/providers/amazon-bedrock.ts`: ambient shared-cloud credential chains (senpi#2327).
- `packages/ai/src/providers/anthropic.ts`: eagerly built and exported `streamAnthropic` / `streamSimpleAnthropic` (`anthropicMessagesApi()` evaluated at module load).
- `packages/ai/src/providers/cloudflare-ai-gateway.ts`: preserved provider adapter behavior re-diverged from upstream.
- `packages/ai/src/providers/faux.ts`: faux provider test surface with bounded retry jitter and abort metadata.
- `packages/ai/src/providers/github-copilot.ts`: account-own API host, account model limits, and refused-token re-exchange (senpi#2297/#2299/#2309).
- `packages/ai/src/providers/google.ts`: eagerly built and exported `streamGoogle` / `streamSimpleGoogle` (`googleGenerativeAIApi()` evaluated at module load).
- `packages/ai/src/providers/google-vertex.ts`: eagerly built and exported `streamGoogleVertex` / `streamSimpleGoogleVertex` (`googleVertexApi()` evaluated at module load), plus Vertex ambient-ADC marking (`ambient: true`) when only gcloud application default credentials are present.
- `packages/ai/src/providers/images/register-builtins.ts`: canonical images builtin registration on the v6 model surface.
- `packages/ai/src/providers/kimi-coding.ts`: regional Kimi Code login and provider-declared retry policy profiles.
- `packages/ai/src/providers/openai-codex.ts` and `packages/ai/src/providers/openai-codex.models.ts`: DELETED in the fork — renamed to `packages/ai/src/providers/chatgpt-subscription.ts` / `.models.ts` (senpi#1989, fork rename `3c816ead49`) and kept deleted through the v0.99.1 sync. Upstream edits to these paths must stay unadopted; port applicable deltas into the `chatgpt-subscription` counterparts instead of resurrecting the files.
- `packages/ai/src/providers/openai.ts`: [OI] provider family on the v0.99.1 sync.
- `packages/ai/src/providers/openrouter.ts`: OpenRouter images on the v6 model surface.

These files were covered by the parent tracker until senpi#2895 added this nearer tracker without listing them, hiding them from the audit's exact-nearest-tracker rule.

### Why

The repository audit requires every upstream-modified production path to be named by an entry in its exact nearest changes.md tracker. senpi#2895 introduced this tracker and named only the single file it touched, so the 14 pre-existing upstream-modified files beneath it lost the coverage the parent tracker had provided and were reported uncovered.

### Why an extension could not handle it

changes.md coverage is fork-owned documentation metadata; no extension or runtime hook can supply it.

### Expected merge conflict zones

- The module-load `stream*` / `streamSimple*` const-and-export blocks in `packages/ai/src/providers/anthropic.ts`, `packages/ai/src/providers/google.ts`, and `packages/ai/src/providers/google-vertex.ts`, against upstream edits to the same files; and the `vertexAuth` ambient-ADC return in `packages/ai/src/providers/google-vertex.ts`.
- HIGH: `packages/ai/src/providers/openai-codex.ts` and `packages/ai/src/providers/openai-codex.models.ts` are deleted in the fork but still edited upstream — a sync must not resurrect them; port applicable deltas into the `chatgpt-subscription` counterparts and keep these paths deleted.
- The provider registration and import lists in `packages/ai/src/providers/all.ts` and the images builtin registration in `packages/ai/src/providers/images/register-builtins.ts`, against provider additions or regeneration.

## 2026-10-07 - OpenGateway HTTP refresh failures retain status (senpi#2893)

### What changed

- `packages/ai/src/providers/opengateway-refresh.ts`: use the shared status-bearing HTTP error for catalog refresh failures without changing the message or last-good-catalog policy.

### Why

Refresh failure consumers need the original HTTP fact rather than message parsing.

### Why an extension could not handle it

The catalog's private fetch helper creates the failure.

### Expected merge conflict zones

- `fetchJson` in `opengateway-refresh.ts`.


## 2026-10-08 - Official Kimi K3 cache-write price

### What changed

- `packages/ai/src/providers/kimi-coding.models.ts`: the hand-kept Kimi Coding `k3` row's API-equivalent `cost.cacheWrite` 0 -> 3, matching the official K3 price it estimates from.

### Why

- The official Kimi API price list (https://platform.kimi.ai/docs/pricing/chat) bills Kimi K3 cache writes at $3 per 1M tokens for the default 5-minute TTL ($6 for 1 hour); the catalog still had them at $0, which undercounted cost on requests that write the cache and failed the 2026.10.10-8 release regeneration once upstream data caught up.

### Why an extension could not handle it

- Built-in model prices are catalog data generated or kept in this package; nothing at runtime can correct them.

### Expected merge conflict zones

- LOW: the Kimi K3 cost constants when upstream reprices Kimi models.
