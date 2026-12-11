## 2026-12-10 - Google per-user quota terminal errors (senpi#8487)

### What changed

- `packages/ai/src/utils/retry.ts`: "Monthly Google AI Ultra plan allowance reached" joins `QUOTA_EXHAUSTION_PATTERNS`, and "is not supported/available on the Google AI Ultra plan" joins `NON_QUOTA_NON_RETRYABLE_PATTERNS`. The new exported `GOOGLE_PLAN_RATE_LIMIT_MARKER` ("Per-minute limit on the Google AI Ultra plan") outranks both: `classifyErrorMessage` returns `retryable` and `isQuotaExhaustionMessage` returns false for a message that carries it.

### Why

- senpi#8485: the plan's monthly allowance is shared by all plan models and lasts until it resets, and a model or feature outside the plan is refused on every attempt, so retrying or falling back within the plan only burns the turn. Google words a per-minute burst limit as "Quota exceeded for quota metric ...PerMinute", which the generic `quota exceeded` pattern would treat as a spent account; the route's classifier marks that 429 so it stays retryable.

### Why an extension could not handle it

- The terminal-error classifier is the single shared retry authority in `packages/ai`.

### Expected merge conflict zones

- LOW: the ends of `QUOTA_EXHAUSTION_PATTERNS` and `NON_QUOTA_NON_RETRYABLE_PATTERNS` in `packages/ai/src/utils/retry.ts`.

## 2026-12-08 - Typed refresh errors keep the endpoint response (senpi#8386)

### What changed

- `packages/ai/src/utils/oauth-refresh-error.ts`: `OAuthTokenEndpointError` accepts a `cause`; `OAuthReauthorizationRequiredError` and `OAuthClientConfigurationError` pass theirs.

### Why

- `packages/ai/src/utils/oauth-refresh-error.ts`: the endpoint's diagnostic text was lost from typed errors (senpi#5107, from #5033).

### Why an extension could not handle it

- `packages/ai/src/utils/oauth-refresh-error.ts` holds the shared refresh error types.

### Expected merge conflict zones

- LOW: the three constructors in `packages/ai/src/utils/oauth-refresh-error.ts`.

## 2026-12-07 - Record each event's usage at push time (senpi#4054)

### What changed

- `packages/ai/src/utils/event-stream.ts`: `AssistantMessageEventStream.push` stores a clone of `partial.usage` per event (first push wins, so a wrapper that re-pushes an event cannot move it forward), read through the new `usageAtPush(event)`.

### Why

Providers mutate one shared partial and push events that reference it. A consumer that reads `event.partial.usage` after awaiting anything can see a later chunk's usage. The fused-equivalence goldens had recorded exactly that race (usage 2 on content events pushed before the usage chunk) and #4080's timing change surfaced it (senpi#8230).

### Why an extension could not handle it

The value has to be captured at the moment of the push, inside the stream primitive every provider uses.

### Expected merge conflict zones

`AssistantMessageEventStream.push` in `event-stream.ts`.

## 2026-12-06 - Transport-silence stall wording (senpi#4608)

### What changed

- `packages/ai/src/utils/retry.ts`: `PROVIDER_STREAM_STALL_ERROR_PATTERN` and `PROVIDER_STALL_PHASES` recognise "Provider transport went silent and timed out after Nms", so the attempt is a retryable provider stall and `describeProviderStallForUser` words it ("sent no bytes at all (not even keep-alives)", setting `retry.provider.transportSilenceTimeoutMs`).
- `packages/ai/src/utils/transport-keep-alive-routes.ts` (new): `sendsTransportKeepAlives(model)`: Anthropic Messages and OpenAI Codex Responses always; OpenAI Responses and Completions only on `api.openai.com` hosts.

### Why

- The new bound must go through the existing provider-timeout retry, which keeps queued steering deferred, and must be explained like the other stall bounds.

### Why an extension could not handle it

- Stall classification is the shared retry classifier every provider and the session retry use.

### Expected merge conflict zones

- LOW: the stall pattern alternation and the phase table in `retry.ts`.

## 2026-11-19 - Root-combinator normalizer renamed for its second wire (senpi#7092)

### What changed

- `packages/ai/src/utils/tool-schema-compat.ts`: `normalizeToolParametersForBedrock` is now `normalizeToolParametersForObjectRoot`, and the doc names every wire that needs it (Bedrock #1947, Devin, OpenAI Responses #7092). Two root-branch rules change: a `true` branch becomes the empty object schema instead of being dropped, so it no longer turns the other branches' fields required, and a branch whose `type` list includes `"object"` (for example `["object", "null"]`) is kept instead of dropped as non-object.

### Why

- The OpenAI Responses path needs the same root-union merge, including the #5150 branch-required hints, and a Bedrock-named helper on the OpenAI path would mislead readers.
- `true` accepts every input, so dropping it narrowed the merged schema (`anyOf: [{ required: ["code"] }, true]` made `code` required), and a type list that admits an object can match a tool call.

### Why an extension could not handle it

- This is the shared wire normalizer used by provider builders inside `packages/ai`.

### Expected merge conflict zones

- LOW: open branches that import `normalizeToolParametersForBedrock` (for example #5539) need the new name.

## 2026-12-05 - Bedrock/Devin tool schemas drop non-object root branches (senpi#8104)

### What changed

- `packages/ai/src/utils/tool-schema-compat.ts`: `normalizeToolParametersForBedrock` drops root `anyOf`/`oneOf`/`allOf` branches that cannot describe a JSON object (non-object `type`, boolean schemas) before merging the root union, and removes a root combinator left with no branch (including an empty array). The OpenAI-compatible `ensureRootObjectSchema` path is unchanged.

### Why

- senpi#8103: Bedrock Converse (#1947) and Devin's Cascade (#3119) reject any root combinator. `mergeRootObjectUnion` refuses a union with a non-object branch or no branch, so a nullable root schema still reached the wire with its root `anyOf` and broke every request. Tool arguments are always a JSON object, so those branches never match a call.

### Why an extension could not handle it

- The normalizer runs inside the Bedrock and Devin request builders in `@earendil-works/pi-ai`, after extensions supply their tool definitions.

### Expected merge conflict zones

- LOW: the body of `normalizeToolParametersForBedrock` in `packages/ai/src/utils/tool-schema-compat.ts`.

## 2026-12-05 - Non-recoverable fixed-overhead overflow guard, tool schema estimation, and Prompt is too long description (senpi#8093)

### What changed

- `packages/ai/src/utils/overflow.ts`: added `isNonRecoverableFixedOverheadOverflow` so callers can distinguish fixed-overhead overflows that compaction cannot shrink from recoverable conversation-history overflows.
- `packages/ai/src/utils/estimate.ts`: `estimateContextTokens` includes `context.tools` and `context.systemPrompt` when estimating context without prior billed assistant usage and without explicit system-message tool declarations.
- `packages/ai/src/utils/provider-failure-description.ts`: `describeProviderFailureForUser` surfaces fixed-overhead overflow messages verbatim and classifies `Prompt is too long` as a context-window overflow instead of falling back to generic unknown-reason copy.

### Why

- senpi#8071 / senpi#8072 (C9): prevents generic "returned an error without saying why" copy on `Prompt is too long`, counts tool schema tokens in pre-usage context estimates, and lets session orchestration avoid futile compaction retries when fixed request overhead alone exceeds the model context window.

### Why an extension could not handle it

- Overflow detection, context token estimation, and user-facing failure descriptions live in `@earendil-works/pi-ai` utilities shared across all providers and UI surfaces.

### Expected merge conflict zones

- LOW: additive helpers and regex branches in `packages/ai/src/utils/overflow.ts`, `packages/ai/src/utils/estimate.ts`, and `packages/ai/src/utils/provider-failure-description.ts`.

## 2026-11-30 - ModelsErrorCode linked_signin (senpi#7815)

### What changed

- `packages/ai/src/utils/models-error.ts`: `ModelsErrorCode` gains `linked_signin`.

### Why

- The engine's refused sign-out of a linked store needs its own code.

### Why an extension could not handle it

- The code union is pi-ai's.

### Expected merge conflict zones

- LOW: the `ModelsErrorCode` union.

## 2026-11-24 - ModelsError code stale_login (senpi#7406)

### What changed

- `packages/ai/src/utils/models-error.ts`: adds `stale_login` to `ModelsErrorCode`.

### Why

- A conditional logout refused because the stored sign-in is no longer the confirmed one needs a typed outcome.

### Why an extension could not handle it

- The error code union is core.

### Expected merge conflict zones

- LOW: the `ModelsErrorCode` union.

## 2026-11-22 - Report transport activity before SDK parsing (senpi#4608)

### What changed

- `packages/ai/src/utils/transport-activity-fetch.ts` wraps the streaming SDK fetch and reports each non-empty successful response body chunk before forwarding it.

### Why

- The OpenAI SDK discards SSE comments before the adapters receive parsed events.

### Why an extension could not handle it

- The SDK clients set their fetch functions inside the adapters.

### Expected merge conflict zones

- LOW: new utility shared by the OpenAI SDK adapters.

## 2026-11-22 - A 408 or a reset connection retries on the same model (senpi#3251)

### What changed

- `packages/ai/src/utils/retry.ts` and `packages/ai/src/utils/retry-profile/classifiers.ts`: retry classification prefers the structured HTTP status for 408. For legacy Mistral errors, it reads only the anchored `Mistral API error (NNN):` prefix for the 408 signal. Other legacy errors retain their existing status and reason-phrase rules. `ECONNRESET` remains retryable.

### Why

- An empty-body gateway 408 and a reset socket can recover on the same model. An HTTP 400 that merely mentions 408 should still take the hard-error fallback path without spending a same-model retry.

### Why an extension could not handle it

- Retry classification lives in pi-ai.

### Expected merge conflict zones

- LOW: provider error classification in `retry.ts` and the default retry profile's call to it.

## 2026-11-04 - A disabled-thinking rejection is terminal (senpi#5720)

### What changed

- `packages/ai/src/utils/retry.ts`: `NON_QUOTA_NON_RETRYABLE_PATTERNS` gains the Kimi (`does not support disabled thinking`) and Anthropic (`"thinking.type.disabled" is not supported`) rejections.

### Why

- The same payload fails every time; a gateway wrapping the Kimi 400 in a 500 classified it retryable (code-yeongyu/oh-my-openagent#12316).

### Why an extension could not handle it

- Retry classification is shared by every retry caller in this package.

### Expected merge conflict zones

- LOW: the request-shape block of the pattern list.

## 2026-11-14 - Tracker move for senpi#6663's missing-scope pattern entry

### What changed

- `packages/ai/src/utils/siwc-errors.ts`: records here (its nearest tracker) the change senpi#6663 made, which its fragment filed under `packages/ai/src/api/changes.md`: `isSiwcMissingResponsesScope` matches `api.responses.write` anywhere in the rest of the `Missing scopes:` line.

### Why

- senpi#6663 review: the tracker entry belongs in the file's nearest `changes.md`.

### Why an extension could not handle it

- Tracker bookkeeping only; no behavior change.

### Expected merge conflict zones

- None.

## 2026-11-09 - OpenAI prompt-cache lanes: ChatGPT subscription is best-effort, long retention is 12 hours (senpi#6292, closes #6290)

### What changed

- `packages/ai/src/utils/prompt-cache-ttl.ts`: the OpenAI Responses branch of `resolvePromptCacheLifetime()` maps `classifyOpenAIPromptCacheLane()` through a lane table: the ChatGPT subscription lane is `best-effort` (no TTL), GPT-5.6+ with `long` retention on a request that sends `prompt_cache_options.ttl: "12h"` is 43200 s (`PROMPT_CACHE_TTL_OPENAI_LONG_SECONDS`, new export), other GPT-5.6+ OpenAI-operated rows stay 1800 s, the rest 300 s. The GPT-5.6+ id regex and the extended-cache predicate moved to `packages/ai/src/utils/openai-prompt-cache-lane.ts` (new), which detects the subscription by host: any `openai-codex-responses` model on `chatgpt.com` (whatever its provider id, closes #6296), and an `openai-responses` model on `api.openai.com` only with `compat.siwc`.

### Why

- OpenAI's 2026-10-20 change: the Responses API sells a 12-hour minimum lifetime (https://developers.openai.com/api/docs/guides/prompt-caching), and signed-in Codex / ChatGPT Work usage keeps its cache with no expiry. A fixed 30-minute TTL on the subscription lane made the handoff hint tell users their cache had expired and kept cache-keepalive pinging on plan usage.

### Why an extension could not handle it

- The lifetime resolver is the single source every cache consumer (handoff hint, keepalive, goal backstop, cache-aware timeouts) reads; an extension cannot change it.

### Expected merge conflict zones

- MEDIUM: the `openai-responses` / `openai-codex-responses` / `azure-openai-responses` case of `resolvePromptCacheLifetime()` and the constants at the top of `prompt-cache-ttl.ts`.

## 2026-11-09 - Tool arguments decode JSON-encoded arrays and objects before conversion (senpi#6265)

### What changed

- `packages/ai/src/utils/validation.ts`: `validateToolArguments()` runs a schema-directed `decodeJsonEncodedStructures()` pass before `Value.Convert`. Where a property's schema declares an array or object and does not accept a string, a string value whose JSON text parses to that declared array or object is replaced by the parsed value, recursing through object properties, `additionalProperties` and array items. Strings the schema accepts, unions with an untyped member, and text that does not parse to the declared structure are left as they were, so a bare single value still takes the existing `Value.Convert` wrap.

### Why

- In a turn of parallel `generate_image` calls, the later calls carried `reference_image_paths` as the array's JSON text. `Value.Convert` wrapped that text into a one-element array, which passed validation, so the tool resolved the JSON text as a path and failed with ENOENT before any request (senpi#6265). The same path decoded every array- or object-typed tool parameter the same way.

### Why an extension could not handle it

- Argument validation and conversion run in the shared core before any tool's `execute` sees the parameters; per-tool `prepareArguments` shims would have to repeat the fix for every array-typed parameter, including MCP tools whose schemas no extension owns.

### Expected merge conflict zones

- LOW: the new helpers inserted above `getValidator`, and the one added call between `normalizeOptionalNulls` and `Value.Convert` in `validateToolArguments`.

## 2026-11-02 - Shared tri-state Anthropic long-cache retention decision (senpi#1248)

### What changed

- `packages/ai/src/utils/prompt-cache-ttl.ts`: adds the exported `allowsAnthropicLongCacheRetention(model)` helper. An explicit `compat.supportsLongCacheRetention` of `true` or `false` wins on any host; only an unset flag falls back to `isAnthropicApiBaseUrl(model.baseUrl) && getAnthropicCompat(model).supportsLongCacheRetention` (which keeps the Fireworks carve-out). The `anthropic-messages` branch of `resolvePromptCacheLifetime()` uses it to pick the 3600 s vs 300 s TTL. `getAnthropicCompat` is unchanged.

### Why

- `compat.supportsLongCacheRetention` is a documented models.json field, but for `anthropic-messages` the one-hour TTL was additionally gated on the native hostname, so an explicit proxy opt-in did nothing. Only the `foreign host + true` case changes behavior.

### Why an extension could not handle it

- Extensions sit above the provider request and cache-accounting boundary; they cannot change the wire `cache_control.ttl` and the core `resolvePromptCacheLifetime()` result together.

### Expected merge conflict zones

- MEDIUM: the `anthropic-messages` branch of `resolvePromptCacheLifetime()`, now a helper call instead of an inline conjunction.
- LOW: the helper inserted just above `getAnthropicCompat`.

## 2026-11-06 - Shared tri-state warming eligibility for Anthropic hosts (senpi#1248)

### What changed

- `packages/ai/src/utils/prompt-cache-ttl.ts`: adds `supportsAnthropicCacheWarming(model)`. The native host always qualifies; a proxy qualifies only when its model entry asserts `compat.supportsLongCacheRetention: true`. It sits beside `allowsAnthropicLongCacheRetention` and neither reads the other's state.

### Why

- Warming a host that ignores `cache_control` sends a request for no benefit, while refusing a host that honours it leaves a real prompt cache cold (senpi#1248). An unset flag cannot tell a host that caches for five minutes without the one-hour option apart from one that ignores `cache_control`, so only an explicit assertion widens eligibility.

### Why an extension could not handle it

- Provider-host cache capability belongs to the shared cache matrix; extensions consume it.

### Expected merge conflict zones

- LOW: a helper inserted below `allowsAnthropicLongCacheRetention`.

## 2026-10-30 - Typed OAuth reauthorization and client configuration errors (senpi#5003)

### What changed

- `packages/ai/src/utils/oauth-refresh-error.ts` adds `OAuthReauthorizationRequiredError` with a closed refresh-code union and `OAuthClientConfigurationError`. Both extend the existing status-bearing token endpoint error and set its facts: the reauthorization error carries its code as `oauthError` with `credentialRefused: true`, and the configuration error carries `oauthError: "invalid_client"` (not a refused credential, so the credential pool never blocks the account for it).

### Why

- `packages/ai/src/utils/oauth-refresh-error.ts` must preserve HTTP status and existing transient/permanent behavior while letting callers distinguish terminal recovery actions.

### Why an extension could not handle it

- `packages/ai/src/utils/oauth-refresh-error.ts` defines the shared refresh error contract below provider extensions.

### Expected merge conflict zones

- `packages/ai/src/utils/oauth-refresh-error.ts`: declarations beside `OAuthTokenEndpointError`.

## 2026-10-30 - Credential-pool-blocked diagnostic token (senpi#3975)

### What changed

- `packages/ai/src/utils/provider-diagnostic-vocabulary.ts`: `CREDENTIAL_POOL_BLOCKED_CODE` (`credential_pool_blocked`, category `rate_limit`) and `credentialPoolBlockedDiagnostic(resetsAt)`.

### Why

- senpi#3975: a pool whose every account is limited needs a structured rate limit with its reset, not an unclassified failure.

### Why an extension could not handle it

- The diagnostic vocabulary is a closed allowlist validated by `sanitizeProviderDiagnostic`.

### Expected merge conflict zones

- LOW: the head of the file and the `rate_limit` cases of `categoryForProviderCode` / `isProviderCodeStatusCompatible`.

## 2026-10-28 - Account-pool refusal tokens in the provider diagnostic vocabulary (#4676)

### What changed

- `packages/ai/src/utils/provider-diagnostic-vocabulary.ts`: `categoryForProviderCode` accepts `account_pool_auth_blocked` (`auth`) and `account_pool_blocked` (`rate_limit`). Neither is compatible with any HTTP status, since the refusal is local.

### Why

- A subscription extension that refuses a request from its own account pool needs a code that survives `sanitizeProviderDiagnostic`; an opaque code may only name an `unknown` failure, and one code maps to one category, hence two tokens (#4676).

### Why an extension could not handle it

- The vocabulary is the closed allowlist every diagnostic is revalidated against.

### Expected merge conflict zones

- LOW: the `auth` and `rate_limit` arms of `categoryForProviderCode`.

## 2026-10-27 - OAuth result pages show the host's brand, not the pi logo (senpi#4434, closes #4432)

### What changed

- `packages/ai/src/utils/oauth-page.ts`: the hard-coded upstream pi `LOGO_SVG` is gone. `setOAuthPageBrand({ name, logo? })` sets the product shown on the sign-in success and error pages; it is kept in a `processSingleton` slot. The page renders the name as text and the logo as an `<img src>` only when it is a base64 image data URI (svg+xml, png, webp, jpeg); any other logo is dropped. Without a brand the page carries no product mark. `oauthBrandName()` returns the brand name for sign-in surfaces outside our pages (consent screens), or `senpi` when no brand is set.

### Why

- A desktop beta user saw the inherited pi mark on OmO's sign-in page (#4432). The page has to show the product that runs the engine.

### Why an extension could not handle it

- The callback servers render these pages inside the `ai` package's OAuth flows; no extension hook reaches them.

### Expected merge conflict zones

- MEDIUM: the top of `oauth-page.ts` and the logo markup in `renderPage`, if upstream restyles its OAuth page.

## 2026-10-31 - TLS chain-verification codes are structured transport codes (senpi#5253, closes #5244)

### What changed

- `packages/ai/src/utils/provider-diagnostic-vocabulary.ts` (fork-only): `UNABLE_TO_GET_ISSUER_CERT_LOCALLY`, `UNABLE_TO_GET_ISSUER_CERT`, `UNABLE_TO_VERIFY_LEAF_SIGNATURE`, `SELF_SIGNED_CERT_IN_CHAIN`, `DEPTH_ZERO_SELF_SIGNED_CERT` and `CERT_UNTRUSTED` join the closed transport allowlist as `network`; `isTlsChainVerificationCode` names them.
- `packages/ai/src/provider-diagnostic.ts` (fork-only): re-exports `isTlsChainVerificationCode` from the package root.

### Why

- omo#10762, design r13 6.6: the native handshake code must reach the provider failure so coding-agent can recognise a verification failure without reading message text. Hostname mismatch and expiry stay unclassified.

### Why an extension could not handle it

- The transport classifier runs inside the provider adapters' catch paths, below any extension surface.

### Expected merge conflict zones

- LOW: the `default` branch of `categoryForTransportCode`.

## 2026-11-01 - A 503 whose body says "Billing Scope" is not a quota exhaustion (senpi#4632)

### What changed

- `packages/ai/src/utils/retry.ts`: `isQuotaExhaustionMessage()` and `classifyErrorMessage()` split the quota patterns into a strong set (explicit codes such as `insufficient_quota`, `usage_limit_reached`, `credits_required`) and the bare `billing` word. Bare billing prose is ignored only when a transient server signal is present (a 5xx status token or the OpenAI-envelope `server_error` type) and no strong marker is present, so the 503/timeout in the same message can classify as retryable.

### Why

- A gateway 503 whose body merely mentions a billing lookup ("resolve Billing Scope: ... dial tcp: i/o timeout") was classified as a spent account, so the turn never retried even though the account served neighbouring requests. The status, not the prose, should gate a bare billing mention.

### Why an extension could not handle it

- Retry classification is a core choke point in `packages/ai/src/utils/retry.ts`; no extension hook reorders the non-retryable-before-retryable pattern test.

### Expected merge conflict zones

- LOW: the quota-pattern lists are edited by neighbouring billing/quota work (e.g. senpi#4097, #5040), but those touch different markers; the new gating helpers are additive.

## 2026-10-30 - Share exact SIWC recovery decisions (part of #5003)

### What changed

- `packages/ai/src/utils/provider-diagnostic-carrier.ts` owns the shared exact-code recovery table and direct-admission status policy; `packages/ai/src/utils/siwc-errors.ts` re-exports them.
- `packages/ai/src/utils/empty-response-errors.ts` re-exports the forwarded-empty terminal texts from their classifier in `packages/ai/src/utils/retry.ts`.
- `packages/ai/src/utils/provider-diagnostic-vocabulary.ts` recognizes the SIWC code/status pairs.
- `packages/ai/src/utils/provider-diagnostic-sources.ts` marks diagnostics from the SIWC adapter.
- `packages/ai/src/utils/provider-retry.ts` and `packages/ai/src/utils/retry.ts` use structured SIWC recovery before retry headers or prose.

### Why

- `packages/ai/src/utils/siwc-errors.ts` keeps HTTP, assistant, and pool recovery on one classification path.
- `packages/ai/src/utils/provider-diagnostic-carrier.ts` keeps recovery in the existing transport leaf; `packages/ai/src/utils/empty-response-errors.ts` preserves the shared texts without adding files to retry's graph.
- `packages/ai/src/utils/provider-diagnostic-vocabulary.ts` must preserve exact provider codes rather than guessing from prose.
- `packages/ai/src/utils/provider-diagnostic-sources.ts` distinguishes code-less SIWC admission failures from generic provider statuses.
- `packages/ai/src/utils/provider-retry.ts` and `packages/ai/src/utils/retry.ts` must not replay usage limits, eligibility restrictions, or invalid requests.

### Why an extension could not handle it

- `packages/ai/src/utils/siwc-errors.ts`, `packages/ai/src/utils/provider-diagnostic-vocabulary.ts`, and `packages/ai/src/utils/provider-diagnostic-sources.ts` are shared transport and classification contracts.
- `packages/ai/src/utils/provider-diagnostic-carrier.ts` and `packages/ai/src/utils/empty-response-errors.ts` define the shared runtime leaves that determine entry-point import costs.
- `packages/ai/src/utils/provider-retry.ts` and `packages/ai/src/utils/retry.ts` decide retries before extension recovery.

### Expected merge conflict zones

- `packages/ai/src/utils/siwc-errors.ts`: new file.
- `packages/ai/src/utils/provider-diagnostic-carrier.ts`: shared SIWC recovery mapping.
- `packages/ai/src/utils/empty-response-errors.ts`: forwarded-empty exports.
- `packages/ai/src/utils/provider-diagnostic-vocabulary.ts`: code/status mappings.
- `packages/ai/src/utils/provider-diagnostic-sources.ts`: diagnostic adapters.
- `packages/ai/src/utils/provider-retry.ts` and `packages/ai/src/utils/retry.ts`: retry classification.

## 2026-10-31 - Token endpoint errors carry their OAuth code and refusal decision (senpi#5010)

### What changed

- `packages/ai/src/utils/oauth-refresh-error.ts`: `OAuthTokenEndpointError` takes an optional third argument and exposes `oauthError` (the body's OAuth `error` code) and `credentialRefused` (default `false`).

### Why

- The credential pool must tell a refused credential from a client fault or an unreadable page without reading adapter prose; an adapter that already decided the refusal had no way to say so.

### Why an extension could not handle it

- The error type is constructed inside the bundled OAuth adapters; an extension cannot attach facts to an error it does not throw.

### Expected merge conflict zones

- LOW: the `OAuthTokenEndpointError` class in `oauth-refresh-error.ts`.

## 2026-10-31 - Merged root unions keep branch-only required fields as a hint (senpi#5138)

### What changed

- `packages/ai/src/utils/tool-schema-compat.ts`: `mergeRootObjectUnion` appends one `REQUIRED for <branch>: <fields>.` sentence per anyOf/oneOf branch to the merged root's `description`, listing that branch's required names that the merged `required` (branch-common names only) dropped. A branch is named by its first literal-valued property (`action=run`, `action=peek|stop`), else `option <n>`. allOf merges are unchanged, since they already require every branch's names.

### Why

- senpi#5138: object-only OpenAI-compatible routes saw the eval tool with no required fields at all, so a weaker tool-calling model had no wire signal that a run needs `language`, `code` and `summary`.

### Why an extension could not handle it

- The root-union merge is the shared provider wire adaptation every OpenAI-compatible, Moonshot and Bedrock request goes through.

### Expected merge conflict zones

- LOW: the return block of `mergeRootObjectUnion` and the two helpers added after it.

## 2026-10-31 - Tool argument validation reports only the addressed branch of a discriminated union (senpi#5141)

### What changed

- `packages/ai/src/utils/validation.ts`: when a tool's parameters are an `anyOf`/`oneOf` of object branches that all carry a const-valued property with disjoint values (a discriminator such as `action`), a failed validation picks the branch by that property (the argument's value; when omitted, the property's `default` or the single branch where it is optional) and reports that branch's errors plus root property errors as one line, e.g. `for action "run" (default when action is omitted): language: must have required properties language`. An unknown discriminator value yields one line naming the allowed values and the received one. Unions without such a property keep the full error list; validators registered through `registerToolArgumentValidator` still run first.

### Why

- The validator listed every branch's mismatch (`action: must be equal to constant`, `cell_id: must have required properties cell_id`, `root: must match a schema in anyOf`) next to the one line that mattered, so a model could not tell which field to fix and repeated the failing call.

### Why an extension could not handle it

- Argument validation runs inside `pi-ai` before any tool or extension code sees the call.

### Expected merge conflict zones

- LOW: the `JsonSchemaObject` interface, the new helpers above `validateToolCall`, and the `errors` expression at the end of `validateToolArguments` in `validation.ts`.

## 2026-10-31 - The Claude Code version fingerprint resolver is removed (senpi#5131)

### What changed

- `packages/ai/src/utils/claude-code-version.ts`, `packages/ai/src/utils/claude-code-version-cache.ts`: deleted (`getClaudeCodeVersion`, `recoverClaudeCodeVersion`, `createClaudeCodeVersionResolver`, `fetchLatestClaudeCodeVersion`, `installClaudeCodeVersionStore`, `installClaudeCodeVersionFileStore`, `PI_CLAUDE_CODE_VERSION`, the six-hour release lookup and the `<agent dir>/claude-code-version.json` cache).

### Why

- senpi#5131: the resolver existed only to keep the `claude-cli/<version>` fingerprint of the removed impersonation path current.

### Why an extension could not handle it

- These were pi-ai's own utility modules and its `./utils/*` public subpath.

### Expected merge conflict zones

- LOW: fork-only files; an upstream change that lands on them stays deleted.

## 2026-10-30 - extractChatGptSubscriptionIdentity (senpi#5009)

### What changed

- `packages/ai/src/utils/chatgpt-subscription-auth.ts`: `extractChatGptSubscriptionIdentity(token)` returns the per-member `chatgpt_account_user_id`, or `chatgpt_user_id`/`user_id` scoped to `chatgpt_account_id`; `chatgpt_account_id` alone is never an identity (Team members share it). `extractChatGptSubscriptionAccountId` shares the same claim reader. The claim reading follows senpi#2048.

### Why

- oh-my-openagent#9633: tell one saved ChatGPT account from another, including slots stored by older builds.

### Why an extension could not handle it

- Shared, browser-safe token helper used by the provider definition.

### Expected merge conflict zones

- LOW: the body of `extractChatGptSubscriptionAccountId`.

## 2026-10-30 - The retry-hint extractor reads a zoned wall-clock reset (senpi#1771)

### What changed

- `packages/ai/src/utils/retry-hint.ts`: exports `clockResetMs(text, nowMs)`, the wall-clock reset reader moved from the credential pool ("resets 12am (Asia/Seoul)", "resets Oct 2, 9am", "try again at 12:00 AM"; a time with no zone reads in the host's zone). Body prose tries it last, after the markers, relative prose and ISO timestamps; the 429 / rate-limit eligibility gate is unchanged.

### Why

- Claude Code writes its reset as a zoned wall clock, so `extract429RetryAfterMs` returned no hint and every caller treated the limit as having no reset.

### Why an extension could not handle it

- The extractor is shared by provider retry, the session retry delay and the failure profiles inside `pi-ai`.

### Expected merge conflict zones

- LOW: the end of `fromBodyProse` and the new wall-clock section at the end of `retry-hint.ts`.

## 2026-10-27 - The leading system message records the stable prefix length (senpi#4447)

### What changed

- `packages/ai/src/utils/transcript.ts`: `createInitialSystemMessage` takes the stable prefix and sets `stablePrefix` when the prompt starts with it; `normalizeContext` passes `Context.systemPromptStablePrefix`; `getCurrentSystemMessage` keeps the leading message's `stablePrefix`.

### Why

- The provider adapters read the boundary from the leading system message; the rendered text is unchanged.

### Why an extension could not handle it

- `packages/ai/src/utils/transcript.ts` builds the transcript every provider consumes.

### Expected merge conflict zones

- LOW: `createInitialSystemMessage`, `normalizeContext` and `getCurrentSystemMessage` in `packages/ai/src/utils/transcript.ts`.

## 2026-10-30 - Keep-alive timeout is a provider stream stall (senpi#4608)

### What changed

- `packages/ai/src/utils/retry.ts`: `PROVIDER_STREAM_STALL_ERROR_PATTERN` and `PROVIDER_STALL_PHASES` recognize `Provider stream sent only keep-alives and timed out after <n>ms (...)`; users read "kept the connection alive but sent no response", with `retry.provider.keepAliveTimeoutMs` as the setting to raise.

### Why

- The new bound must take the same same-model retry and fallback path as the other stream bounds, and explain itself in plain words.

### Why an extension could not handle it

- The stall classifier is the shared retry gate.

### Expected merge conflict zones

- LOW: the stall pattern alternation and the phase table.

## 2026-10-27 - Explicit producer-time seed frontier (part of #4272)

### What changed

- `packages/ai/src/utils/assistant-capture.ts` carries `nextOffset` on block starts; frozen-value construction moves to `packages/ai/src/utils/assistant-capture-record.ts`.
- `packages/ai/src/utils/assistant-seed-frontier.ts` accepts only zero or full UTF-16 seed length and supplies typed missing/invalid frontier errors.

### Why

- Identical nonempty seeds previously hid whether subsequent deltas replayed from zero or continued at the seed length.

### Why an extension could not handle it

- `packages/ai/src/utils/assistant-capture.ts`, `packages/ai/src/utils/assistant-capture-record.ts`, and `packages/ai/src/utils/assistant-seed-frontier.ts` own producer-time capture and its internal consumer contract, before extension delivery.

### Expected merge conflict zones

- `packages/ai/src/utils/assistant-capture.ts`, `packages/ai/src/utils/assistant-capture-record.ts`, and `packages/ai/src/utils/assistant-seed-frontier.ts`.

## 2026-10-26 - Provider error bodies are classified raw and kept redacted at the stream boundary (senpi#4282)

### What changed

- `provider-error.ts` (new): `isModelConfigError` (every quantifier bounded) and `sanitizeProviderErrorMessage`, which classifies the raw `errorMessage` of an error message (`stopReason: "error"`) first, sets `errorCause: { type: "model_config", model }` when it names a model the route does not serve, then keeps only the redacted text of every provider error.
- `secret-redaction.ts` (new): `redactSecrets` and `redactCredentialShapes`, the one-pass state machine. One left-to-right pass reads the text as alternating tokens and delimiters; each token is classified from its own characters and the delimiters beside it, with index arithmetic only and no regular expression. The whole value of a strict name (password, secret, authorization, bearer) is read forward to its closing quote (at the opening quote's escaping depth) or, when bare, to whitespace, `,`, `;`, `&`, a quote or `<`, and the scan resumes after it.
- `secret-lexer.ts` (new): character classes, percent escapes and HTML entities read as what they encode, the token and delimiter units, and the forward scans that find where a quoted or bare value ends. The shared logical-unit reader collapses canonical percent layers in one forward walk, then repeatedly percent-decodes a 64-character window to a fixpoint, retaining source offsets. Independently encoded percent signs and hex digits, mixed depths and either hex case use the same semantics; an unresolved window returns a typed refusal and the scanner redacts the remaining suffix conservatively. Work is linear: canonical prefixes are consumed once and every remaining window has constant work and storage. Both exported redactors use the same scanner and shape classifier; shapes mode deliberately interprets neither credential names nor URL passwords. JWT segment dots and URL authority slashes use logical units too. Scaling tests count scanner character reads through both exports instead of load-sensitive wall time.
- `secret-classifier.ts` (new): credential words (a name is normalized: lowercase, camelCase split, trailing digits and `value`/`val`/`id` qualifiers stripped), known key prefixes and JWTs. A prefix or JWT is recognized wherever a word starts inside a token (after `/`, `+`, `~`, `-`, `.`, `%`, including percent-encoded token punctuation), never inside a word; each prefix check is bounded work, and a failed JWT candidate skips to its first `.`, so every segment is walked at most three times.
- `event-stream.ts`: `AssistantMessageEventStream.push` and `end` run `sanitizeProviderErrorMessage` on every partial, error and final message, so no consumer of any provider stream sees a raw provider error body.
- `retry.ts`: `isRetryableAssistantError` returns false for a `model_config` cause.
- `secret-lexer.ts`: a percent-window refusal requires an unresolved percent/hex run contiguous to the window edge; a space or non-hex literal ends that dependency, so printf and SQL percent text stays readable. Windows without a percent followed by a hex digit skip fixpoint-buffer allocation and decoding passes.
- `secret-classifier.ts` and `secret-redaction.ts`: a single known key's redacted span ends at its credential alphabet boundary, preserving a following path separator or filename suffix. If another credential starts anywhere after the first start, even inside its alphabet or behind a word character, the whole remaining token is conservatively redacted. Hook diagnostics retain the source filename around a single PAT. The suffix matrix covers every prefix alias and JWT, slash, dot, colon, query/form separators, underscore, hyphen, end of string, a word character and three joined credential families in EN/KO prose, paths, URLs and userinfo through both public redactors.

### Why

- A redaction applied at `message_end` left the raw body in `message_start`/`message_update` events published before it; every provider builds its error through this stream, so it is the one place where the body enters our objects.
- Regex redaction was quadratic on shaped input twice in review (a keyword repeated over one name run, then the JWT rule on `eyJ-` runs: 1 MB took about 52 s), synchronously inside `push`; it also mangled names that only contain a credential word, missed numbered or qualified names, and missed cookie pairs after a short first value. A token-wise pass is linear by construction.

### Why an extension could not handle it

- The provider stream class and the retry classifier are core pi-ai code that every provider and the agent loop share.

### Expected merge conflict zones

- LOW: the `AssistantMessageEventStream` class body in `event-stream.ts`; the top of `isRetryableAssistantError`.

## 2026-10-26 - Relay hints and consistent replaced terminals (senpi#4307, part of #4272)

### What changed

- `assistant-capture.ts` (fork-only): `CaptureHint.carried` makes a push relay a source capture's block facts, with
  usage and metadata from the relaying stream; `null` records nothing. A start whose block is not appended yet records
  nothing. `carryAssistantCapture` with a replaced terminal takes the new terminal's usage and message and adds every
  scalar that differs from the source terminal to its metadata. `AssistantCapture.rewrittenFrom` (set through
  `CaptureHint.rewrittenFrom` on a terminal and kept when the terminal is re-carried) names the first index from which
  earlier block records no longer name the terminal's blocks (block index/identity only). The terminal message always
  wins for content: readers replace each block's content from the terminal (or the block's end event), never
  append-only from live records.

### Expected merge conflict zones

- None upstream: the file is fork-only.

## 2026-10-26 - Capture vocabulary for replaced signatures, redaction and late names (senpi#4285, part of #4272)

### What changed

- `packages/ai/src/utils/assistant-capture.ts` (fork-only): `message_block_metadata` gains `thinkingSignature` and
  `textSignature` (replacements, beside the appending `thinkingSignatureDelta`), `redacted` and `name`;
  `pushAssistantSignature` records a changed text/thinking signature and `pushAssistantCompleteBlock` records a block
  appended complete with no event as an insert and an end sharing one frozen copy.

### Why

- Google and Devin replace signatures rather than append them, Bedrock redacts a block mid-stream and Devin can name
  a tool after its start; the S02a-1 vocabulary only appended signatures.

### Why an extension could not handle it

- The progress records are internal to the provider stream's ordered queue.

### Expected merge conflict zones

- None upstream: the file is fork-only.

## 2026-10-25 - Assistant streams capture block seeds at emission and keep one ordered progress lane (senpi#4277, part of #4272)

### What changed

- `packages/ai/src/utils/event-stream.ts`: `EventStream` keeps one ordered queue whose entries are public events or
  internal progress records. Ordinary iteration yields only public events with the same microtask timing as before:
  a queued progress record is skipped in the same `next()` call, and a waiting reader that receives one keeps
  waiting. `AssistantMessageEventStream` takes `{ captureBlocks }`; with it, `push(event, hint?)` freezes the event's
  capture carrier before queuing. Every instance registers a progress writer; a records reader is registered only
  when the class does not replace `[Symbol.asyncIterator]`. Ordinary iteration drops each event's carrier as it is
  dequeued, so a wrapper that reads that way can only lose controls, never forward wrong ones. `done` is now
  `protected`; `mapIterator` and `enqueueProgress` are new protected members.
- `packages/ai/src/utils/assistant-capture.ts` (fork-only, new): the carrier and record vocabulary. Carriers live in
  a `WeakMap` keyed by the event object (never enumerable, never serialized) and hold frozen copies: usage, changed
  message metadata, the public block at start/end (provider scratch and symbols removed), the exact raw argument
  prefix the adapter emitted, UTF-16 coverage and delta offsets, and the parse frontier `parsedThrough`.
  Progress records are `message_block_state` (native insert/end), `message_block_metadata` (changed fields only) and
  `message_tool_arguments_reset` (authoritative raw replacement). `assistantRecords` reads records;
  `assistantEvents` reads events and hands each record to a callback as it is read.

### Why

- Provider events carry the shared live partial and the queue held references, so a seed read when a consumer
  resumed could already contain later bytes, and native insertions/ends happened with no event at all. The facts
  have to be frozen when the producer emits them, and native-only transitions need their own ordered lane
  (R3.C6.2; contract ruling 05, decisions D1-D5).

### Why an extension could not handle it

- Capture has to run inside the producer's `push`, before the event is queued; extensions only see events after
  the consumer resumes, when the live partial may already be ahead.

### Expected merge conflict zones

- MEDIUM: `EventStream` queue and iterator internals (`#queue` entry type, `push`/`deliver`, `mapIterator`,
  `FifoQueue.prepend`) and the `AssistantMessageEventStream` constructor, `push` and iterator overrides.

## 2026-10-25 - Preserve protocol-owned tool arguments (senpi#4191)

### What changed

- `packages/ai/src/utils/validation.ts`: accepts a schema-bound protocol validator before the existing coercion path.
- `packages/ai/src/utils/tool-argument-validator.ts`: stores protocol validators without serializing them into provider requests.
- Protocol validation preserves AJV error paths, required-property names, messages, and keywords so the model can correct its call without echoing argument values.
- `packages/ai/src/utils/tool-argument-coercion.ts`: owns the unchanged primitive coercion extracted from `packages/ai/src/utils/validation.ts`.
- `packages/ai/src/utils/tool-schema-compat.ts`: documents provider adaptation as a separate, potentially lossy wire step.

### Why

- `packages/ai/src/utils/validation.ts`: modern MCP must validate and send the arguments the model produced, rather than repair them through legacy coercion.
- `packages/ai/src/utils/tool-schema-compat.ts`: an object-only provider's schema restrictions must not weaken MCP's source schema or rewrite dispatched arguments.

### Why an extension could not handle it

- `packages/ai/src/utils/validation.ts`: validation runs before an extension tool's execute callback.
- `packages/ai/src/utils/tool-schema-compat.ts`: provider wire conversion occurs after extensions supply their tool definitions.

### Expected merge conflict zones

- `packages/ai/src/utils/validation.ts`: the argument-validation entry and primitive-coercion import.
- `packages/ai/src/utils/tool-schema-compat.ts`: the module-level documentation.

## 2026-10-22 - Extract the configuration reference error without behavior changes (senpi#3858)

### What changed

- `packages/ai/src/utils/config-reference-error.ts`: holds the unchanged `ConfigReferenceError` and `ConfigReferenceReason`, moved from `config-reference.ts`.
- `packages/ai/src/utils/config-reference.ts`: imports and re-exports them, so its public entry keeps the same API.

### Why

- Lets the auth resolution path raise the named error without loading the compiled reference schemas.

### Why an extension could not handle it

- The credential pool raises this error before extension processing.

### Expected merge conflict zones

- LOW: the import and re-export at the top of `packages/ai/src/utils/config-reference.ts`.

## 2026-10-21 - Shared configuration reference object grammar (senpi#3858)

### What changed

- `packages/ai/src/utils/config-reference.ts`: exact single-key `$file`, `$env`, and flat `$concat` schemas and runtime unions; named `ConfigReferenceError` and a validator for explicitly declared string-value slots.

### Why

- Auth, model configuration, and MCP must agree on which objects are references without interpreting opaque JSON or changing legacy strings.

### Why an extension could not handle it

- The credential pool and configuration loaders validate these values before extension processing.

### Expected merge conflict zones

- LOW: new standalone shared contract.

## 2026-10-20 - Keep Claude's spent-window reset in provider diagnostics (senpi#3825)

`provider-diagnostic-sources.ts` adds `resetsAt` to a classified quota/rate-limit error from Claude's unified 5h/7d response headers. Only spent windows with future numeric resets contribute, and the latest spent window wins so a goal cannot wake while another cap still blocks it. Authentication and unknown errors do not read reset headers. `anthropic-provider-diagnostic.test.ts` exercises the real adapter against HTTP fixtures.

## 2026-10-21 - reportedCount: absent, null or non-finite provider counts are not reported (senpi#3879)

### What changed

- `packages/ai/src/utils/reported-count.ts` (fork-only): `reportedCount(value)` returns a finite number or undefined; the four adapters that parse a reasoning count use it.

### Why

- Gateways can send `"reasoning_tokens": null`; a `=== undefined` check let that through as `reasoning: null`, which compaction's retained-message check treats as invalid usage (review of senpi#3884).

### Why an extension could not handle it

- Usage parsing happens inside each adapter's stream.

### Expected merge conflict zones

- None: new file.

## 2026-10-21 - Context readers prefer request measurements (omo#10792)

### What changed

- `packages/ai/src/utils/estimate.ts`: `calculateContextTokens` prefers `Usage.contextUsage`; an explicit unknown measurement returns zero so transcript estimation supplies context.
- `packages/ai/src/utils/overflow.ts`: token-based overflow detection uses request context when present rather than cumulative billed tokens. Error-message classification remains independent. `isRecoverableLength` reads request output when it is measured and falls back to the message output when request context is absent or unknown (`null`), so result-only length stops keep their previous recovery.

### Why

- `packages/ai/src/utils/estimate.ts` and `packages/ai/src/utils/overflow.ts`: the SDK's terminal usage can sum two overlapping full-context requests, exhausting output room or triggering overflow on a conversation that fits.

### Why an extension could not handle it

- `packages/ai/src/utils/estimate.ts` and `packages/ai/src/utils/overflow.ts`: these shared readers run beneath extensions and must understand the additive usage contract for all callers.

### Expected merge conflict zones

- LOW: `packages/ai/src/utils/estimate.ts`, `calculateContextTokens`; `packages/ai/src/utils/overflow.ts`, numeric overflow checks.

## 2026-10-18 - Anthropic compat gains supportsGzipRequestBody (senpi#3643)

### What changed

- `packages/ai/src/utils/prompt-cache-ttl.ts`: `getAnthropicCompat` resolves `supportsGzipRequestBody`, default true only for `api.anthropic.com` (same rule as `supportsWebSearch`).
- `packages/ai/src/utils/gzip-request-body.ts` (fork-only): `withGzipRequestBodies(fetch)` gzips string bodies of 4096+ characters with 0-256 characters of random trailing whitespace (length padding), and on a refused encoding (415, a 400/403 without an Anthropic `req_` request id, or Anthropic's "not valid JSON" 400) resends the same request uncompressed once and keeps that origin uncompressed for the process. A `Request` input's own headers are kept when `init.headers` is absent.

### Why

- Per-provider opt-in keeps proxies and compatible endpoints that cannot decode gzip unaffected; the fallback covers the ones that are opted in by mistake.

### Why an extension could not handle it

- The compat matrix is resolved in `pi-ai` and read by the adapter before any extension hook.

### Expected merge conflict zones

- LOW: the returned object of `getAnthropicCompat`.

## 2026-10-15 - Connection failures classify as network from structured transport codes (senpi#3228)

### What changed

- `packages/ai/src/utils/provider-diagnostic-vocabulary.ts`: `categoryForTransportCode` (closed allowlist: ECONNRESET, ECONNREFUSED, ETIMEDOUT, ENOTFOUND, EAI_AGAIN, EPIPE, UND_ERR_SOCKET, UND_ERR_CONNECT_TIMEOUT, UND_ERR_HEADERS_TIMEOUT, UND_ERR_BODY_TIMEOUT, UND_ERR_CLOSED, and the SDK class names APIConnectionError / APIConnectionTimeoutError -> `network`); `network` is a recognized category.
- `packages/ai/src/utils/provider-diagnostic-sources.ts`: `transportProviderDiagnosticFromError` walks up to 4 links of the `cause` chain reading only `code` (Node's fetch puts it two causes below the SDK error, Bun one), and falls back to the SDK connection error's class name (`name` or `constructor.name`) when no link has a code; never the message. The transport wrappers use it only when the adapter's classifier finds nothing.

### Why

A dropped connection had no category, so clients could not say "check connectivity".

### Why an extension could not handle it

The diagnostic is minted inside the provider transport wrappers in `pi-ai`, below any extension.

### Expected merge conflict zones

- `packages/ai/src/utils/provider-diagnostic-sources.ts`: `awaitProviderTransport` and `iterateProviderTransport`.

## 2026-10-14 - Thinking-mode refusal of a forced tool_choice is retried without it (senpi#3324)

### What changed

- `packages/ai/src/utils/tool-choice-fallback.ts`: the "does not support … tool_choice" refusal pattern accepts "this" and "the" besides "forced", so opencode-go's DeepSeek thinking models' `400 … Thinking mode does not support this tool_choice` is recognised by `isForcedToolChoiceUnsupportedError`. `sendWithForcedToolChoiceFallback` then retries once without `tool_choice`, and does not remember the refusal because it names thinking.

### Why

- The wording matched none of the six refusal patterns, and the message names no tool, so the forced first-turn `todo` choice was fatal. Subagents on `opencode-go/deepseek-v4.1-flash:high` died at launch (0 tool calls, about 1.6 s) whenever the upstream refused (senpi#3324, measured 1 to 2 of 3 launches by the reporter).

### Why an extension could not handle it

- The forced-choice retry runs inside the provider request path that every API shares; no hook sees the refusal before it is thrown.

### Expected merge conflict zones

- LOW: the third pattern in `isForcedToolChoiceUnsupportedError`.

## 2026-10-14 - Anthropic third-party billing rejection is terminal account exhaustion with its own explanation (senpi#3259)

### What changed

- `packages/ai/src/utils/retry.ts`: `ANTHROPIC_THIRD_PARTY_BILLING_MARKER` ("Third-party apps now draw from your extra usage") joins `QUOTA_EXHAUSTION_PATTERNS`, so the 400 classifies as non-retryable account exhaustion; `isAnthropicThirdPartyBillingMessage()` exposes the match.
- `packages/ai/src/utils/provider-failure-description.ts`: `describeProviderFailureForUser()` explains that rejection by billing path: on `anthropic` it names the subscription login ("Anthropic Subscription (Claude Pro/Max)" via `/login`), extra usage at https://claude.ai/settings/usage, or `/model`; on `anthropic-subscription` it offers extra usage or `/model` only.

### Why

- The 400 matched no classifier, so the hard-error fallback walked Opus 5.5 -> 5 -> 4.8 -> 4.6 on the same credential and every hop drew the same rejection (five requests, measured against a local mock), and the user saw only the raw body (senpi#3259).

### Why an extension could not handle it

- Retry classification and the user-facing failure text are shared by every provider and consumed inside the session retry/fallback engine; there is no hook between a provider error and its classification.

### Expected merge conflict zones

- LOW: the tail of `QUOTA_EXHAUSTION_PATTERNS` and the new constant above it in `retry.ts`; the import block and the first branch of `describeProviderFailureForUser()`.

## 2026-10-13 - Every typeless tool-parameter root gets `type: "object"` (senpi#3245, senpi#3250)

### What changed

- `packages/ai/src/utils/tool-schema-compat.ts`: `ensureRootObjectSchema` now adds `type: "object"` to a typeless root
  `allOf` and to an `anyOf`/`oneOf` union that cannot merge because a branch is not an object shape. Both previously
  went out typeless. The combiner stays beside the added type. (A typeless `$ref` root already got `type: "object"`
  before this change.) This supersedes the 2026-08-05 rule in `packages/ai/src/changes.md` that scalar and mixed root
  unions are left typeless.

### Why

DeepSeek and gateways forwarding to it reject every tool whose root parameters schema has no `type`
(`got 'type: null'`), so an unmergeable root union failed every tool call. Tool arguments are always JSON objects and
are validated locally against the original schema, so the stricter wire schema costs nothing in practice.

### Why an extension could not handle it

Tool-parameter normalization runs inside the OpenAI-compatible request builder after extensions hand over tools.

### Expected merge conflict zones

- `packages/ai/src/utils/tool-schema-compat.ts`: the tail of `ensureRootObjectSchema` and its doc comment.

## 2026-10-09 - Restore utils-tracker coverage for upstream-modified paths (senpi#3006)

### What changed

- `packages/ai/src/utils/error-body.ts`: terminal provider errors keep the provider Retry-After; shared quota-exhaustion wording (senpi#2198).
- `packages/ai/src/utils/estimate.ts`: token estimation maintenance on the v0.99.1 sync.
- `packages/ai/src/utils/event-stream.ts`: shared event-stream utility carried through integration repairs.
- `packages/ai/src/utils/overflow.ts`: context-overflow and rate-limit classification — Cursor-only `resource_exhausted` signatures, Kiro payload/context limits, [OI] context-window overflow, and the anthropic-subscription cold-seed refusal.
- `packages/ai/src/utils/pi-user-agent.ts`: the fork adds `forcePiUserAgent(headers)`, which deletes any case-variant `user-agent` header and forces the `User-Agent` to `getPiUserAgent()`; used so Kimi Coding requests always send the shared `pi (<platform>)` User-Agent.
- `packages/ai/src/utils/provider-retry.ts`: structured providerDiagnostic on failed provider turns (senpi#2197).
- `packages/ai/src/utils/text.ts`: request-option and content contract — metadata hooks, affinity, native blocks.
- `packages/ai/src/utils/transcript.ts`: TranscriptContext migration on the v0.99.1 sync.
- `packages/ai/src/utils/uuid.ts`: `fillRandomBytes` falls back to `Math.random` when `globalThis.crypto` is unavailable, with typed-array generics and an extracted `formatUuid()` keeping the time-ordered UUIDv7 generator typecheck-clean.

These files were covered by the parent tracker until senpi#2895 added this nearer tracker without listing them, hiding them from the audit's exact-nearest-tracker rule.

### Why

The repository audit requires every upstream-modified production path to be named by an entry in its exact nearest changes.md tracker. senpi#2895 introduced this tracker and named only the OAuth-refresh modules it touched, so the 9 pre-existing upstream-modified files beneath it lost the coverage the parent tracker had provided and were reported uncovered.

### Why an extension could not handle it

changes.md coverage is fork-owned documentation metadata; no extension or runtime hook can supply it.

### Expected merge conflict zones

- The `fillRandomBytes` random-byte source (the `Math.random` fallback) and the extracted `formatUuid()` in `packages/ai/src/utils/uuid.ts`, against upstream changes to its byte layout.
- The provider-specific pattern/regex lists in `packages/ai/src/utils/overflow.ts` (context-overflow / rate-limit classification), against upstream message-wording changes.
- `forcePiUserAgent` and `getPiUserAgent` in `packages/ai/src/utils/pi-user-agent.ts`, against upstream User-Agent changes.

## 2026-10-08 - Haiku 5.5 stays off for tool_reference loading until verified (senpi#2892, senpi#2914)

### What changed

- `packages/ai/src/utils/prompt-cache-ttl.ts`: the `defaultSupportsToolReferences` doc comment names Claude Haiku 5.5 as listed in Anthropic's tool-search table but kept off (the existing `haiku` exclusion) until a live probe; no behavior change.

### Why

The same table lists Haiku 4.5, which rejects client-side `tool_reference` blocks (#6474), and a rejection other than `Tool reference '…' not found` would fail the turn with no automatic demotion. senpi#2914 tracks the probe and the enable.

### Why an extension could not handle it

The `supportsToolReferences` default lives in the provider compat matrix.

### Expected merge conflict zones

- The `defaultSupportsToolReferences` doc comment in `prompt-cache-ttl.ts`.

## 2026-10-07 - Structured OAuth refresh retry facts (senpi#2893)

### What changed

- `packages/ai/src/utils/oauth-refresh-error.ts`: shared HTTP error, cycle-safe structured cause classification, closed log-safe cause classes, and cross-bundle unavailable brand.
- `packages/ai/src/utils/retry.ts`: retry a terminal OAuth-unavailable diagnostic before wording classification.

- `retry.ts` now defines `OAUTH_REFRESH_UNAVAILABLE_DIAGNOSTIC` itself, beside the classifier that reads it, so the `./utils/retry` and `./utils/provider-failure-description` entry graphs stay within budget. `oauth-refresh-error.ts` no longer exports it, and its cause walk is bounded at 16 links as well as cycle-safe.
### Why

Opaque transport prose cannot reliably identify transient refresh failures.

### Why an extension could not handle it

Shared retry decisions and cross-package error contracts are core request mechanics.

### Expected merge conflict zones

- `isRetryableAssistantError` and the new shared error module.
