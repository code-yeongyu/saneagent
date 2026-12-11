## 2026-12-10 - Google per-user quota sign-in loader (senpi#8486)

### What changed

- `packages/ai/src/auth/oauth/load.ts`: `OAuthFlowLoaders` gains `googlePerUserQuota`, and `loadGooglePerUserQuotaOAuth(options)` lazily loads the new fork-only `google-per-user-quota.ts` flow (Google AI Ultra plan sign-in with PKCE, DPoP and keyring-held tokens) for the host app's own client.

### Why

- senpi#8485: Google's per-user quota route needs a Node-only sign-in flow (loopback callback server), which must stay behind the lazy loader like the other flows.

### Why an extension could not handle it

- The bundled and lazy OAuth loader table lives in `load.ts`; the standalone Bun binary only reaches flows registered there.

### Expected merge conflict zones

- LOW: the `OAuthFlowLoaders` type and the end of `packages/ai/src/auth/oauth/load.ts`.

## 2026-12-08 - ChatGPT refresh without a refresh token (senpi#8390)

### What changed

- `packages/ai/src/auth/oauth/openai-chatgpt.ts`: `refreshAccessToken` refuses a session with no refresh token with `OAuthReauthorizationRequiredError("invalid_grant")` and sends no token request.

### Why

- `packages/ai/src/auth/oauth/openai-chatgpt.ts`: senpi#5107 (from #5033): after a refused refresh token is cleared, a later refresh must ask for a new sign-in instead of posting an empty `refresh_token`.

### Why an extension could not handle it

- `packages/ai/src/auth/oauth/openai-chatgpt.ts` is the bundled SIWC flow.

### Expected merge conflict zones

- LOW: the head of `refreshAccessToken` in `packages/ai/src/auth/oauth/openai-chatgpt.ts`.

## 2026-12-08 - SIWC callback port, consent and catalog follow-ups (senpi#8386)

### What changed

- `packages/ai/src/auth/oauth/openai-chatgpt-callback.ts` (new): the SIWC loopback listener, callback/paste parsing and callback errors, moved out of `openai-chatgpt.ts`. The first port comes from `PI_OPENAI_CHATGPT_OAUTH_CALLBACK_PORT` (default 1455, `0` = OS-assigned); an occupied port still falls back to an OS-assigned one. A loopback callback carrying this attempt's state settles the login on any validation error.
- `packages/ai/src/auth/oauth/openai-chatgpt.ts`: the test-only `preferredCallbackPort` login option is removed. `planUsageConsent` is a reauthorization of `reauthorize`: one issued client ID, `id_token_hint`, client and subject checks, plus `prompt=consent`. Typed refresh errors carry the token endpoint error as `cause`. A comment records why a refresh's `id_token` is not stored.
- `packages/ai/src/auth/oauth/openai-chatgpt-model-catalog.ts`: a fetch that throws becomes `OpenAIChatGptModelCatalogError` with `cause`; an older refresh that finishes after a newer one returns the newer catalog.

### Why

- `packages/ai/src/auth/oauth/openai-chatgpt.ts`, `packages/ai/src/auth/oauth/openai-chatgpt-callback.ts`, `packages/ai/src/auth/oauth/openai-chatgpt-model-catalog.ts`: senpi#5107 (from #5008, #5044, #5046, #5012, #5033, #5078): a login option existed only for tests; consent used a separate client path without the reauthorization checks, and combining it with `reauthorize` could authorize and exchange with different client IDs; a callback with a mismatched consent client left the login pending; diagnostics were lost. Compatibility note (#5079): the flat downgrade projection of a pool whose default slot is SIWC carries `route: "siwc"`; older binaries ignore it and send that token to the Codex backend, which refuses it, so it fails closed.

### Why an extension could not handle it

- `packages/ai/src/auth/oauth/openai-chatgpt.ts`, `packages/ai/src/auth/oauth/openai-chatgpt-callback.ts` and `packages/ai/src/auth/oauth/openai-chatgpt-model-catalog.ts` are bundled OAuth internals.

### Expected merge conflict zones

- MEDIUM: `loginOpenAIChatGPT` and the removed callback helpers in `packages/ai/src/auth/oauth/openai-chatgpt.ts`; `packages/ai/src/auth/oauth/openai-chatgpt-callback.ts` is new.
- LOW: `refresh` in `packages/ai/src/auth/oauth/openai-chatgpt-model-catalog.ts`.

## 2026-12-04 - OAuth error redirects reject typed after the state check (senpi#8059)

### What changed

- `packages/ai/src/auth/oauth/callback-server.ts`: a state-matching RFC 6749 section 4.1.2.1 error redirect rejects the wait with `OAuthAuthorizationError` (`error`, `errorDescription`, `errorUri`); the page shows the code and description, escaped.
- `packages/ai/src/auth/oauth/openai-chatgpt.ts`: an error other than `access_denied` rejects with `OAuthAuthorizationError` and keeps `error_description`.

### Why

- The provider's error code or description was dropped and the rejection was an untyped `Error`, so a refused sign-in (for example a blocked account or workspace) could not be told apart from a broken callback.

### Why an extension could not handle it

- The loopback callback handlers are internal to the bundled OAuth flows.

### Expected merge conflict zones

- LOW: the `error` branch of the request handler in `callback-server.ts`; the error line of `authorizationResultFromCallback` in `openai-chatgpt.ts`.

## 2026-10-30 - Reauthorize the selected SIWC registration (senpi#5046)

### What changed

- `packages/ai/src/auth/oauth/openai-chatgpt.ts` reuses that account's issued client ID and retained hints, omits `agent_name_hint`, binds both callback paths to the pending client, and rejects a different verified subject before returning credentials.

### Why

- `packages/ai/src/auth/oauth/openai-chatgpt.ts` must preserve the registration and verified identity required by OpenAI's SIWC sign-in sections 2-4.

### Why an extension could not handle it

- `packages/ai/src/auth/oauth/openai-chatgpt.ts` owns callback validation and token exchange before credential persistence.

### Expected merge conflict zones

- `packages/ai/src/auth/oauth/openai-chatgpt.ts`: callback arguments, authorize parameters, and post-exchange identity validation.

## 2026-10-30 - Keep SIWC identity sign-in when plan usage is disabled (senpi#5044)

### What changed

- `packages/ai/src/auth/oauth/openai-chatgpt.ts`: validate callback state before handling consent denial; stop with a typed decline without exchanging tokens. Keep validated sign-in credentials without direct scope, recompute plan permission on refresh, and refuse request auth with a typed error offering plan consent or an API key. Explicit plan consent reuses the saved client ID, full scopes, and `prompt=consent`; ordinary sign-in does not force consent.

### Why

- `packages/ai/src/auth/oauth/openai-chatgpt.ts`: OpenAI's SIWC sign-in and errors-and-recovery contracts distinguish a declined attempt from a valid identity-only sign-in and prohibit inference without direct plan permission.

### Why an extension could not handle it

- `packages/ai/src/auth/oauth/openai-chatgpt.ts`: callback validation, token conversion, and request-auth derivation are internal to the bundled OAuth implementation.

### Expected merge conflict zones

- `packages/ai/src/auth/oauth/openai-chatgpt.ts`: callback parsing/listener handling, token conversion, login authorization parameters, and `toAuth`. W3 owns returning-account identity and authorize hints; W4 owns callback-port selection.

## 2026-10-30 - Classify SIWC token refresh recovery (senpi#5003, PR #5033)

### What changed

- `packages/ai/src/auth/oauth/openai-chatgpt.ts` maps the six documented unusable-refresh-token codes to a typed reauthorization error and `invalid_client` to a typed configuration error. Transient HTTP failures keep the existing classification.
- `packages/ai/src/auth/oauth/openai-chatgpt.ts` extracts machine codes from OAuth error strings, error objects with `code` or `type`, nested `error.error` objects, and top-level `code` fields through one parser. Diagnostic descriptions, non-JSON bodies, and empty bodies do not select recovery.

### Why

- `packages/ai/src/auth/oauth/openai-chatgpt.ts` previously exposed only an HTTP error with response text, so callers could not distinguish reauthorization from invalid client configuration without parsing prose.

### Why an extension could not handle it

- `packages/ai/src/auth/oauth/openai-chatgpt.ts` owns the token endpoint response before the common refresh error wrapper.

### Expected merge conflict zones

- `packages/ai/src/auth/oauth/openai-chatgpt.ts`: token endpoint rejection handling and refresh-error imports.

## 2026-10-30 - Validate SIWC ID tokens before returning credentials (senpi#5012)

### What changed

- `packages/ai/src/auth/oauth/openai-chatgpt.ts` verifies the code exchange's ID token before returning a credential, carrying the attempt nonce and issued client ID into validation. Fetch and the clock are injectable. Refresh preserves the sign-in's validated identity and retained ID token.
- `packages/ai/src/auth/oauth/openai-id-token.ts` verifies RS256 signatures with WebCrypto, discovers and caches OpenAI's JWKS, reloads unfamiliar keys, and requires issuer, audience, expiry, nonce, and subject. Validation failures have a typed error.

### Why

- `packages/ai/src/auth/oauth/openai-chatgpt.ts`: OpenAI's SIWC sign-in section 4 requires signature and claim validation before trusting an account identity. The vendored flow previously checked only that an ID token was present.

### Why an extension could not handle it

- `packages/ai/src/auth/oauth/openai-chatgpt.ts`: code exchange and credential construction are internal to the bundled OAuth flow; an extension cannot validate its pending nonce before the flow returns credentials.

### Expected merge conflict zones

- `packages/ai/src/auth/oauth/openai-chatgpt.ts`: code exchange, login arguments, and refresh credential construction.

## 2026-10-30 - SIWC uses an available IPv4 loopback callback port (senpi#5003 W4)

### What changed

- `packages/ai/src/auth/oauth/openai-chatgpt.ts`: bind `127.0.0.1:1455` first, then an OS-assigned port on `EADDRINUSE`. Carry the bound redirect URI through authorization, token exchange and pasted-URL validation, preserving `closeAllConnections()` cleanup.
- `packages/ai/src/auth/oauth/openai-chatgpt.ts`: accept an optional preferred callback port on SIWC login, defaulting to 1455. Tests supply OS-assigned ports and hold their own busy listeners instead of depending on the production port.
- `packages/ai/src/auth/oauth/openai-chatgpt.ts`: deliberately drop the upstream `PI_OAUTH_CALLBACK_HOST` override for SIWC; the callback host is always `127.0.0.1`, as OpenAI's loopback rule requires. Do not restore the override in an upstream sync.

### Why

OpenAI permits the loopback port to vary but requires the authorization and code exchange redirect URIs to match exactly. A busy preferred port must not send a new login to another process's callback listener.

### Why an extension could not handle it

The bundled OAuth flow owns the listener, authorization URL, token exchange and manual callback parser before an extension can intervene.

### Expected merge conflict zones

- MEDIUM: callback binding, redirect URI validation and authorization-code exchange in `packages/ai/src/auth/oauth/openai-chatgpt.ts`.
- MEDIUM: upstream's `getProviderEnvValue("PI_OAUTH_CALLBACK_HOST") || "127.0.0.1"` callback-host line; keep the fixed `127.0.0.1` here.

## 2026-10-27 - The ChatGPT authorize hint names the host product, not "Pi" (senpi#4434, closes #4432)

### What changed

- `packages/ai/src/auth/oauth/openai-chatgpt.ts`: `agent_name_hint` on the first-time `dynamic_agent_client` authorize URL is the caller's `appName`, else the brand the host set with `setOAuthPageBrand` (`configuredOAuthBrandName()`), else the wire identity (`senpi` by default). Main's SIWC change already replaced the old `AGENT_NAME_HINT = "Pi"` with `appName ?? getWireIdentity()`; this PR adds the host-brand step between the two. The flow stays vendored and unregistered in the fork.

### Why

- OpenAI shows `agent_name_hint` on its consent screen; branded hosts must not show "Pi" (#4432). OpenAI documents it as editable display metadata, not identity, and it is not tied to the issued client ID, so a host name is safe.

### Why an extension could not handle it

- The value is built inside the bundled login flow; no hook reaches the authorize URL.

### Expected merge conflict zones

- MEDIUM: the `agent_name_hint` line in `loginOpenAIChatGPT`; the fork's chain is `options?.appName ?? configuredOAuthBrandName() ?? getWireIdentity()`, upstream passes `options?.agentName ?? AGENT_NAME_HINT`.

## 2026-10-30 - SIWC host and app identity (senpi#5014, part of #5003)

### What changed

- `packages/ai/src/auth/oauth/openai-chatgpt.ts`: use the configured product name for initial registration, with the standalone wire identity as the default, and require UUIDv4 host IDs.

### Why

- `packages/ai/src/auth/oauth/openai-chatgpt.ts`: OpenAI requires a stable UUIDv4 host identifier and the app's actual name rather than upstream's hard-coded name.

### Why an extension could not handle it

- `packages/ai/src/auth/oauth/openai-chatgpt.ts`: the bundled OAuth flow owns the authorization parameters.

### Expected merge conflict zones

- `packages/ai/src/auth/oauth/openai-chatgpt.ts`: authorization URL construction and host ID validation.

## 2026-10-30 - Implement SIWC renewable-session revocation (part of #5003)

### What changed

- `packages/ai/src/auth/oauth/openai-chatgpt.ts`: discovers the revocation endpoint, posts the refresh token and issued client ID, accepts empty HTTP 200, and bounds network/5xx retries with injectable backoff.

### Why

- `packages/ai/src/auth/oauth/openai-chatgpt.ts`: local token deletion alone does not end the renewable SIWC session.

### Why an extension could not handle it

- `packages/ai/src/auth/oauth/openai-chatgpt.ts`: the bundled provider owns the session's OAuth protocol.

### Expected merge conflict zones

- `packages/ai/src/auth/oauth/openai-chatgpt.ts`: OAuth hook object and token-operation helpers.

## 2026-10-31 - Kimi Code's refused refresh says so on its error (senpi#5010)

### What changed

- `packages/ai/src/auth/oauth/kimi-coding.ts`: a refresh refused with 401, 403 or `invalid_grant` throws `OAuthTokenEndpointError` with `credentialRefused: true` and the body's `oauthError`; other failed refreshes carry `oauthError` only.
- `packages/ai/src/auth/oauth/radius.ts`: `OAuthResponseError` passes its OAuth code to the base class instead of declaring its own `oauthError` field.

### Why

- Kimi's refusal message has no OAuth JSON, so the credential pool stopped blocking a dead Kimi login and failing over to a sibling account (senpi#5010 review).

### Why an extension could not handle it

- The Kimi refresh runs inside the bundled OAuth adapter; no extension hook can annotate its error.

### Expected merge conflict zones

- LOW: the unauthorized branch of `refreshToken` in `kimi-coding.ts`; `OAuthResponseError` in `radius.ts`.

## 2026-10-27 - The hand-rolled Anthropic OAuth (PKCE) flow is removed (senpi#4436, S7)

### What changed

- `packages/ai/src/auth/oauth/anthropic.ts`: deleted (`loginAnthropic`, `loginAnthropicCopyCode`, `refreshAnthropicToken`, `anthropicOAuth`, the browser/copy-code login methods).
- `packages/ai/src/auth/oauth/anthropic-callback-listener.ts`: deleted (the loopback listener on port 53692).
- `packages/ai/src/auth/oauth/authorization-input.ts`, `packages/ai/src/auth/oauth/error-details.ts`: deleted; their only user was `anthropic.ts` (the other providers keep their own local parsers).
- `packages/ai/src/auth/oauth/load.ts`: `loadAnthropicOAuth` and the `anthropic` key of the bundled loaders are removed.

### Why

- senpi#4436, owner ruling R7: Claude sign-in runs only through the bundled Claude Code CLI (`claude auth login`), which keeps and renews its own login. The PKCE direct-login route and all its code, token refresh included, are removed.

### Why an extension could not handle it

- These are pi-ai's own built-in OAuth flow modules and loader registry.

### Expected merge conflict zones

- MEDIUM: an upstream change to `auth/oauth/anthropic.ts` or its listener lands on deleted files; keep them deleted. LOW: the loader type and the removed `loadAnthropicOAuth` in `load.ts`.

## 2026-10-09 - Restore oauth-tracker coverage for upstream-modified paths (senpi#3006)

### What changed

- `packages/ai/src/auth/oauth/load.ts`: the bundled OAuth flow loader registry — the `cursor` flow joined the lazy loader registry and the standalone-Bun static bundle, and the subscription-provider symbol/module renames (senpi#1989) and the Devin CLI login flow were carried through the v0.99.1 sync.
- `packages/ai/src/auth/oauth/openai-codex.ts`: DELETED in the fork — renamed to `packages/ai/src/auth/oauth/chatgpt-subscription.ts` (senpi#1989, fork rename `3c816ead49`) and kept deleted through the v0.99.1 sync. Upstream edits to this path must stay unadopted; port applicable deltas into the `chatgpt-subscription` counterpart instead of resurrecting the file.

These files were covered by the parent tracker until senpi#2895 added this nearer tracker without listing them, hiding them from the audit's exact-nearest-tracker rule.

### Why

The repository audit requires every upstream-modified production path to be named by an entry in its exact nearest changes.md tracker. senpi#2895 introduced this tracker and named only the per-provider token-error modules it touched, so these 2 pre-existing upstream-modified files lost the coverage the parent tracker had provided and were reported uncovered.

### Why an extension could not handle it

changes.md coverage is fork-owned documentation metadata; no extension or runtime hook can supply it.

### Expected merge conflict zones

- LOW: the loader map in `packages/ai/src/auth/oauth/load.ts`, against any other bundled OAuth provider addition.
- HIGH: `packages/ai/src/auth/oauth/openai-codex.ts` is deleted in the fork but still edited upstream — a sync must not resurrect it; port applicable deltas into `packages/ai/src/auth/oauth/chatgpt-subscription.ts` and keep this path deleted.

## 2026-10-07 - Token endpoint errors retain HTTP status (senpi#2893)

### What changed

- `packages/ai/src/auth/oauth/anthropic.ts`: typed HTTP failures and original transport cause on refresh wrappers.
- `packages/ai/src/auth/oauth/chatgpt-subscription.ts`: typed token response errors and preserved fetch cause.
- `packages/ai/src/auth/oauth/cursor.ts`: typed refresh HTTP errors.
- `packages/ai/src/auth/oauth/github-copilot.ts`: typed token endpoint HTTP errors.
- `packages/ai/src/auth/oauth/kimi-coding.ts`: typed refresh HTTP errors, including the existing retry loop's last error.
- `packages/ai/src/auth/oauth/openai-chatgpt.ts`: typed direct token response errors.
- `packages/ai/src/auth/oauth/xai.ts`: typed OAuth request errors.
- `packages/ai/src/auth/oauth/openrouter.ts`: typed key exchange errors; permanent-key refresh remains a no-op.
- `packages/ai/src/auth/oauth/radius.ts`: its existing status-bearing response error extends the shared endpoint error.
- `packages/ai/src/auth/oauth/devin-token.ts`: typed token exchange errors; Devin's no-op refresh remains unchanged.

- `cursor.ts`, `xai.ts`, `radius.ts`, `kimi-coding.ts`: the cancelled/aborted errors they throw when the refresh signal aborts keep `signal.reason` as `cause`. When the shared refresh's 15 s cap fires, that reason is the `TimeoutError`, so the failure classifies transient as it does for the other providers; the message text is unchanged.

- `xai.ts`: an error page that is not JSON (an HTML 503 from a proxy, say) is thrown as `OAuthTokenEndpointError` with its status, so it classifies transient; a 2xx with an unreadable body stays a plain error.
### Why

HTTP status and transport causes must survive provider wrappers so token refresh can distinguish outages from expired grants without matching prose.

### Why an extension could not handle it

The provider's private token exchange constructs these errors before an extension sees them.

### Expected merge conflict zones

- HTTP failure constructors and catch wrappers in the listed provider modules. Existing message text is preserved.

## 2026-10-18 - ChatGPT browser login takes the callback port over instead of dead-ending on "State mismatch." (senpi#3623)

### What changed

- `packages/ai/src/auth/oauth/chatgpt-subscription.ts`: `loginChatGptSubscription` binds the callback through `startChatGptCallback` before building the authorize URL, so `redirect_uri` (and the token exchange) name the port actually bound. PKCE is generated first because `createState()` needs the lazily imported `node:crypto`. The listener is closed on every exit path, including a throw before the wait starts. When no registered port can be bound, the `auth_url` instructions say so and ask for the pasted address instead of promising the browser will finish. `createAuthorizationFlow` became the synchronous `buildAuthorizationUrl(state, challenge, redirectUri, originator)`.
- `packages/ai/src/auth/oauth/callback-server.ts`: an optional `cancelPath` lets a newer login on the machine take the port over (the listener stops waiting for the browser and closes; its login keeps the paste prompt). The takeover is accepted only as a `POST` carrying `x-oauth-callback-cancel: 1` and no `Origin` header; a plain GET (an `<img>` tag), a form POST, or any request from a page gets 403, so a web page cannot stop a waiting login (review LOW 1). A per-login token was rejected because a login in another process cannot know it. The foreign-state page explains that the page belongs to another sign-in and how to finish it.
- `packages/ai/src/auth/oauth/chatgpt-subscription-callback.ts` (fork-only): on EADDRINUSE at 1455 it sends `POST /cancel` with that header once, retries for about 2 s, then tries 1457, matching Codex CLI's `bind_server`. `PI_CHATGPT_OAUTH_CALLBACK_PORTS` overrides the port list (tests).

### Why

Only 1455 and 1457 are registered redirect ports for this client. A second session, an abandoned RPC/desktop login, or an earlier failed attempt kept 1455; the new login's bind failed silently, its URL still pointed at 1455, and the old listener answered "State mismatch." to every retry. Reproduced on main 8ca35d726 with two processes.

### Why an extension could not handle it

The callback listener, its port and the authorize URL are built inside the bundled OAuth flow before any extension hook runs.

### Expected merge conflict zones

- MEDIUM: `loginChatGptSubscription` and the former `createAuthorizationFlow` in `chatgpt-subscription.ts`.
- LOW: the request handler head and the state check in `callback-server.ts`.
