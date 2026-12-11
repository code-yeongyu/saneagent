## 2026-11-07 - Cursor logins renew through the CLI refresh grant (senpi#6155)

### What changed

- `packages/ai/src/auth/oauth/cursor.ts`: a login session now renews with a `refresh_token` grant to `https://api2.cursor.sh/oauth/token` using the Cursor CLI's OAuth client id (`cli`, the client this provider's `redirectTarget=cli` login is issued to), and reads the snake_case `access_token`/`refresh_token` response. A `200` response with `shouldLogout: true` throws `OAuthReauthorizationRequiredError("invalid_grant")`, so the credential pool disables the row as a verdict on the login instead of retrying it as transient.
- `packages/ai/src/auth/oauth/cursor.ts`: a dashboard user API key (stored refresh token starting with `crsr_`) still trades at `auth/exchange_user_api_key` with the previous Bearer exchange and camelCase response; login sessions never use that endpoint anymore. A DPoP-bound `session_rt_` refresh token (a newer CLI login) is never sent through the plain grant; it needs a re-login. A renewal keeps the stored refresh token unless Cursor rotates it, as upstream's final #14753 commit (f5b78e8) does. `packages/coding-agent/docs/providers.md` documents both paths.

### Why

- senpi#2919 (port of upstream oh-my-pi#14753): every Cursor refresh sent the session token to the API-key exchange, which answers "Invalid User API Key", so logins lapsed about 60 days after sign-in while staying listed as active.

### Why an extension could not handle it

- The Cursor OAuth flow is a bundled builtin in `packages/ai/src/auth/oauth/`; no extension hook owns the refresh grant, the token endpoint, or the reauthorization error mapping.

### Expected merge conflict zones

- LOW: `refreshCursorCredential` and the Cursor refresh tests in `packages/ai/test/cursor-oauth.test.ts`; MEDIUM if upstream reworks the Cursor OAuth flow (the client id and token endpoint are upstream's).

## 2026-12-08 - Per-account sign-out scope and refused refresh tokens (senpi#8390)

### What changed

- `packages/ai/src/auth/sign-out-gate.ts` (new): `SignOutGate` decides which requests a running OAuth sign-out refuses and aborts. A sign-out of one account covers requests resolved to that account and requests that named no account; requests resolved to another account are untouched; a sign-out without an account covers the whole provider. Overlapping sign-outs are counted.
- `packages/ai/src/auth/refused-refresh.ts` (new): `forgetRefusedRefresh` clears the refresh token the token endpoint refused (`OAuthReauthorizationRequiredError`) from the stored account, flat or pooled, through a compare-and-swap on the refused token; registration metadata stays.
- `packages/ai/src/auth/oauth-refresh.ts`: `exchangeAndStore` calls `forgetRefusedRefresh` before rethrowing a failed exchange.

### Why

- `packages/ai/src/auth/sign-out-gate.ts`: senpi#5107 (from #5025): one account's sign-out refused auth for, and aborted, every account of the provider.
- `packages/ai/src/auth/refused-refresh.ts`, `packages/ai/src/auth/oauth-refresh.ts`: senpi#5107 (from #5033): a refused refresh token stayed in storage and was sent again on every later refresh. The compare-and-swap keeps a concurrent successful rotation or sign-out.

### Why an extension could not handle it

- `packages/ai/src/auth/sign-out-gate.ts`, `packages/ai/src/auth/refused-refresh.ts` and `packages/ai/src/auth/oauth-refresh.ts` are the sign-out and shared refresh paths of `pi-ai` core.

### Expected merge conflict zones

- LOW: the exchange `catch` in `exchangeAndStore` in `packages/ai/src/auth/oauth-refresh.ts`; the other two files are new.

## 2026-12-08 - SIWC re-login, sign-out and refresh follow-ups (senpi#8386)

### What changed

- `packages/ai/src/auth/pool/slots.ts`: a login that signs a saved account in again reports receipt origin `replaced`; SIWC tuple matching never rewrites an `env` account; a sign-in after a whole sign-out restores the same SIWC account in place and drops a pin on a signed-out account; a provider-owned pool login after sign-out re-projects a signed-in account and clears `signedOut`.
- `packages/ai/src/auth/types.ts`: `AccountLoginReceipt.origin` adds `replaced`; `LoginOptions.planUsageConsent` is a boolean used with `reauthorize`.
- `packages/ai/src/auth/credential-store.ts`: signing out an account name the provider does not hold throws `UnknownCredentialAccountError` and changes nothing.
- `packages/ai/src/auth/oauth-refresh.ts`: a completed exchange is stored through the compare-and-swap even when its callers left or the refresh lock was lost; only a sign-out (which clears the slot) or a rotation discards it.

### Why

- `packages/ai/src/auth/pool/slots.ts`, `packages/ai/src/auth/types.ts`, `packages/ai/src/auth/credential-store.ts`, `packages/ai/src/auth/oauth-refresh.ts`: senpi#5107 (from #5080, #5025, #5024): a re-login read as a new account; a dead signed-out copy and its pin could outlive a sign-in; a typo in a sign-out read as an unconfirmed revocation; a cancelled or lock-lost refresh dropped or revoked the only usable token after spending the old one.

### Why an extension could not handle it

- `packages/ai/src/auth/pool/slots.ts`, `packages/ai/src/auth/types.ts`, `packages/ai/src/auth/credential-store.ts` and `packages/ai/src/auth/oauth-refresh.ts` are the pool algebra, auth contracts, credential store and shared refresh path of `pi-ai` core.

### Expected merge conflict zones

- MEDIUM: `appendLoginSlot` in `packages/ai/src/auth/pool/slots.ts`.
- LOW: `exchangeAndStore` in `packages/ai/src/auth/oauth-refresh.ts`; `revokeStoredOAuth` in `packages/ai/src/auth/credential-store.ts`; `AccountLoginReceipt` and `LoginOptions` in `packages/ai/src/auth/types.ts`.

## 2026-11-02 - AuthResult says when the provider client authenticates at request time (senpi#3840)

### What changed

- `packages/ai/src/auth/types.ts`: `AuthResult` gains optional `requestTimeAuth: true`, documented as "the provider's client authenticates the request itself at send time", independent of `ambient`.

### Why

- senpi#3840: compaction's credential pre-check could tell a configured keyless provider (a Bedrock profile saved by `/login`, a bearer token env) from an unconfigured one only through `ambient`, which also ranks startup models (#2327) and must not mark a provider the user configured.

### Why an extension could not handle it

- The resolver result type is the contract between built-in providers and every consumer; an extension cannot add a field to it.

### Expected merge conflict zones

- LOW: the `AuthResult` interface body.

## 2026-12-07 - CredentialSlot names its OAuth fields (senpi#8234)

### What changed

- `packages/ai/src/auth/pool/slots.ts`: `CredentialSlot` picks the named OAuth fields instead of `Partial<OAuthCredentials>`, and declares `signedOut`.

### Why

- `Partial<OAuthCredentials>` carried its `[key: string]: unknown` index signature, so a misspelled slot field compiled (#5107).

### Why an extension could not handle it

- `CredentialSlot` is the credential pool's own type.

### Expected merge conflict zones

- LOW: the `CredentialSlot` declaration.

## 2026-11-26 - Reconcile OAuth refreshes by account identity (senpi#3407)

### What changed

- `packages/ai/src/auth/pool/slots.ts` and `packages/ai/src/auth/types.ts`: Match the flat OAuth credential to a unique slot by token or provider account identity. SIWC registrations use their issuer, subject and client ID. Carry refresh continuity metadata with the credential it describes.
- `packages/ai/src/auth/oauth-refresh.ts` and `packages/ai/src/auth/oauth-refresh-continuity.ts`: Bind a completed refresh to its input and output tokens so another store can adopt that rotation without trusting a reused slot name. An unknown or copied marker fails closed when it does not match. Preserve the rotated token if computing the marker fails. A concurrent replacement on another route (legacy Codex versus Sign in with ChatGPT) or a SIWC registration with a different issuer, subject or client ID is a different account even when the provider identity matches, so it is never adopted on identity alone.
- `packages/ai/src/auth/oauth-refresh.ts`: Refuse an ambiguous flat refresh before exchanging tokens; if a slot changes during the exchange, preserve both the replacement and the refreshed flat credential and report the ambiguity. A named refresh leaves a concurrently changed flat login untouched.
- `packages/ai/src/auth/resolve.ts`: Surface an ambiguous account as an actionable authentication error.

### Why

An external write can leave the flat credential and its account slot with different tokens. A slot name or entry-wide login ID alone cannot distinguish a refresh from a different sign-in. A token-bound receipt identifies one completed refresh; older writers and changes spanning more than one refresh may still require a retry.

### Why an extension could not handle it

Extensions can provide an account identity, but refresh locking, storage updates and error propagation are owned by the shared authentication runtime.

### Expected merge conflict zones

- `packages/ai/src/auth/pool/slots.ts` and `packages/ai/src/auth/types.ts`: flat-to-slot matching, credential metadata and refresh merges.
- `packages/ai/src/auth/oauth-refresh.ts`: refresh locking and compare-and-swap storage.
- `packages/ai/src/auth/resolve.ts`: refresh error classification.

## 2026-12-06 - Export `clearTokens` for shadowed duplicate sign-out (senpi#6644)

### What changed

- `packages/ai/src/auth/credential-store.ts`: export `clearTokens` so `coding-agent` reuses the exact sign-out token clear (blanking `access`/`refresh`, zeroing `expires`, setting `signedOut: true`, and deleting `idToken`) when clearing a shadowed duplicate credential under another provider-id spelling.

### Why

- Duplicating the token-clearing shape in `auth-storage.ts` risks drifting from `credential-store.ts` (for example leaving `idToken` behind on shadowed duplicates during sign-out).

### Why an extension could not handle it

- `clearTokens` is an internal auth primitive owned by `packages/ai`'s credential store below the extension surface.

### Expected merge conflict zones

- LOW: `clearTokens` declaration in `packages/ai/src/auth/credential-store.ts`.

## 2026-12-04 - `isSignedOutRegistration` names a retained signed-out registration (senpi#6884)

### What changed

- `packages/ai/src/auth/pool/slots.ts`: new `isSignedOutRegistration(credential)`: true for an OAuth entry whose flat fields and every pooled account are `signedOut: true` or hold no access, refresh or key.

### Why

- The availability check, the credential store and the runtime's stored-provider set need one rule for "kept for re-login, not signed in"; a pool with one signed-in account must stay configured.

### Why an extension could not handle it

- The pool's slot shape is owned here and read by the pi-ai auth check and the coding-agent stores alike.

### Expected merge conflict zones

- LOW: the helpers above `findSlot` in `slots.ts`.

## 2026-11-24 - Logout can compare the confirmed sign-in before removing it (senpi#7406)

### What changed

- `packages/ai/src/auth/types.ts`: `LogoutOptions.expectedLoginId`; optional `CredentialStore.deleteLogin(providerId, loginId)` removes the entry only while its `loginId` matches, under the same exclusion as `modify`/`delete`.
- `packages/ai/src/auth/credential-store.ts`: `InMemoryCredentialStore.deleteLogin`; `assertExpectedLogin` and `deleteStored` throw `ModelsError` `stale_login` on any difference; `revokeStoredOAuth` compares inside its `modify` callback before clearing or revoking anything.

### Why

- A sign-out the user confirmed for one sign-in removed whatever was stored, including a newer sign-in that replaced it between the read and the request (sisyphuslabs/dori-bot#253).

### Why an extension could not handle it

- The comparison must happen inside the credential store's write lock, which only the store and `Models.logout` own.

### Expected merge conflict zones

- LOW: `CredentialStore` interface tail and `revokeStoredOAuth`'s `modify` callback head.

## 2026-11-05 - Reauthorizing a signed-out ChatGPT account restores it in place (part of #5003)

### What changed

- `packages/ai/src/auth/types.ts`: `LoginOptions.reauthorizeSlot` names the saved account that `reauthorize` selects.
- `packages/ai/src/auth/pool/slots.ts`: `appendLoginSlot` takes `reauthorizeSlot` and rewrites exactly that account. It keeps the name, label and source, clears `signedOut`, and moves the flat projection to it when it carried that account or when the whole credential was signed out.
- `packages/ai/src/auth/pool/slots.ts`: before it rewrites the account, the sign-in must be the same ChatGPT account. The route must match; SIWC must match issuer, subject and client ID; legacy must match the token identity, or the workspace once signed out. Otherwise `ReauthorizeAccountMismatchError` is thrown and nothing is written.

### Why

- A signed-out account holds blank tokens. Neither the token-identity match nor the sign-in takeover could find it, so reauthorizing it appended a duplicate `login-N`.

### Why an extension could not handle it

- The credential pool's login merge is shared by every login entry point.

### Expected merge conflict zones

- `appendLoginSlot` and its options type.

## 2026-10-30 - Replace a returning SIWC registration instead of appending (part of senpi#5003)

### What changed

- `packages/ai/src/auth/pool/slots.ts`: match SIWC logins by their verified issuer, subject and issued client ID; replace the existing slot while keeping its immutable name, display name, pin, order and sibling material; an SIWC login that matches no tuple is appended and never falls back to token-identity replacement.

### Why

- `packages/ai/src/auth/pool/slots.ts`: fresh tokens for the same registration otherwise allocate another login-N slot. Email is not identity.

### Why an extension could not handle it

- `packages/ai/src/auth/pool/slots.ts`: the common login commit path owns the serialized update against current stored credentials.

### Expected merge conflict zones

- `packages/ai/src/auth/pool/slots.ts`: `appendLoginSlot`.

## 2026-10-30 - Preserve per-account ChatGPT routes and identity (part of senpi#5003)

### What changed

- `packages/ai/src/auth/types.ts`: credentials may select a chat API and record their ChatGPT route. Absent routes remain legacy.
- `packages/ai/src/auth/pool/slots.ts`: keep route, identity, issued client ID, scopes, retained ID token and permission state through slot promotion, projection and refresh; a same-account re-login replaces only a slot on its own route (legacy Codex vs Sign in with ChatGPT), never one on the other route.

### Why

- `packages/ai/src/auth/types.ts` and `packages/ai/src/auth/pool/slots.ts`: mixed SIWC and legacy accounts need account-specific transport and metadata without inheriting a sibling's registration.

### Why an extension could not handle it

- `packages/ai/src/auth/types.ts` and `packages/ai/src/auth/pool/slots.ts`: the shared auth and storage contracts precede provider dispatch.

### Expected merge conflict zones

- `packages/ai/src/auth/types.ts`: auth contracts. `packages/ai/src/auth/pool/slots.ts`: projection and refresh merge helpers.

## 2026-10-30 - Pass an explicitly selected account to OAuth login (senpi#5046)

### What changed

- `packages/ai/src/auth/types.ts` adds optional `LoginOptions.reauthorize` for the selected saved OAuth credential; omission means Add account.

### Why

- `packages/ai/src/auth/types.ts` must distinguish a selected account from new registration without inferring one from the active provider credential.

### Why an extension could not handle it

- `packages/ai/src/auth/types.ts` owns the options forwarded through Models to bundled provider login.

### Expected merge conflict zones

- `packages/ai/src/auth/types.ts`: LoginOptions.

## 2026-10-30 - Record SIWC plan permission and explicit plan consent (senpi#5044)

### What changed

- `packages/ai/src/auth/types.ts`: add optional `OAuthCredential.planUsageEnabled` and `LoginOptions.planUsageConsent` with the saved issued client ID.

### Why

- `packages/ai/src/auth/types.ts`: callers need a backward-compatible permission field and an explicit opt-in for later plan consent.

### Why an extension could not handle it

- `packages/ai/src/auth/types.ts`: shared login options and persisted credential metadata are core auth contracts.

### Expected merge conflict zones

- `packages/ai/src/auth/types.ts`: `OAuthCredential` and `LoginOptions` optional fields.

## 2026-10-30 - Carry the validated SIWC identity on OAuth credentials (senpi#5012)

### What changed

- `packages/ai/src/auth/types.ts` declares optional subject, display-only email, issuer, clientId, idToken, and scopes fields on `OAuthCredential`. Provider registration and the missing-scope rejection remain unchanged.

### Why

- `packages/ai/src/auth/types.ts`: the validated identity and retained ID token must survive storage so a later sign-in can send `id_token_hint` and match the same account.

### Why an extension could not handle it

- `packages/ai/src/auth/types.ts` is the shared persisted credential contract read by every auth consumer.

### Expected merge conflict zones

- `packages/ai/src/auth/types.ts`: `OAuthCredential` optional fields.

## 2026-10-30 - Serialize rotating-token refresh per session (senpi#5003, PR #5024)

### What changed

- `packages/ai/src/auth/types.ts` adds the optional `CredentialStore.withRefreshLock` capability. `packages/ai/src/auth/oauth-refresh.ts` holds it across read-latest, exchange and persistence, sharing a stable provider/slot identity between flat, named-slot and catalog refreshes.

### Why

- `packages/ai/src/auth/types.ts` and `packages/ai/src/auth/oauth-refresh.ts` previously provided only process-local exchange deduplication. Compare-and-swap after exchange cannot prevent two processes from consuming one rotating refresh token. The global write lock stays outside the exchange as required by #1542.

### Why an extension could not handle it

- `packages/ai/src/auth/types.ts` and `packages/ai/src/auth/oauth-refresh.ts` define the credential-store contract and common refresh path below extension hooks.

### Expected merge conflict zones

- `packages/ai/src/auth/types.ts`: credential-store capability. `packages/ai/src/auth/oauth-refresh.ts`: pre-exchange read and dispatch.

## 2026-10-27 - Credentials carry a login id that only a sign-in writes (senpi#4099)

### What changed

- `packages/ai/src/auth/types.ts`: optional `loginId` on `ApiKeyCredential` and `OAuthCredential`. It is not key material. A refresh keeps or drops it and never mints one: the pooled merges spread the stored credential and keep it, while the single-account refresh (`mergeRefreshed` with no accounts) replaces the flat credential and drops it.
- `packages/ai/src/auth/pool/login-id.ts` (fork-only): `stampLogin(credential)` sets a fresh random `loginId` on a credential a sign-in (a login or an account import) stores.

### Why

- Retry fallback needs a durable "someone signed in" signal that a token refresh never produces (senpi#4099). The material HMAC moves on every refresh.

### Why an extension could not handle it

- The field belongs to the stored credential contract that every login and refresh path shares.

### Expected merge conflict zones

- The `ApiKeyCredential` and `OAuthCredential` interfaces in `auth/types.ts`.

## 2026-10-27 - Never exchange a managed account-pool sentinel (senpi#3924)

### What changed

- `packages/ai/src/auth/resolve.ts`: `resolveStoredOAuth` refuses a stale credential whose `access` and `refresh` are the provider's managed-sentinel material (`managedSentinelMaterials`) with a `ModelsError("auth")` instead of calling `refreshOAuthCredential`, so the placeholder never reaches a provider's token endpoint.

### Why

- A pooled provider's flat entry is not an account. For a provider-managed pool it is the `<provider>-managed` sentinel with `expires: 0`, so a request that resolved it without a slot sent the sentinel to the token endpoint: every compaction on a pooled `chatgpt-subscription` failed with a 401 while the session's own turns, leased on the pinned slot, kept working.

### Why an extension could not handle it

- Staleness and the refresh call live inside `resolveStoredOAuth`, below every extension hook.

### Expected merge conflict zones

- LOW: the staleness block at the top of `resolveStoredOAuth` in `auth/resolve.ts`.

## 2026-10-30 - Product display name in login options (senpi#5014, part of #5003)

### What changed

- `packages/ai/src/auth/types.ts`: add the configured product display name to login options.

### Why

- `packages/ai/src/auth/types.ts`: OpenAI registration needs the app's actual name even when its user-agent token differs.

### Why an extension could not handle it

- `packages/ai/src/auth/types.ts`: the shared login contract owns the app-supplied metadata.

### Expected merge conflict zones

- `packages/ai/src/auth/types.ts`: `LoginOptions`.

## 2026-10-30 - Clear SIWC sessions atomically and confirm remote revocation (part of #5003)

### What changed

- `packages/ai/src/auth/types.ts`: adds the optional OAuth revocation hook, injectable logout backoff, and typed confirmation result.
- `packages/ai/src/auth/credential-store.ts`: atomically captures and clears selected slots before revocation outside the storage lock, retaining registration metadata and later login writes. Logout waits for in-flight exchanges and reports unconfirmed revocation for an unknown slot or failed discarded-token revocation.
- `packages/ai/src/auth/resolve.ts`: does not refresh a signed-out registration.
- `packages/ai/src/auth/pool/slots.ts`: `appendLoginSlot` lets a login after sign-out take over the signed-out credential (flat or pooled projection) instead of appending a sibling slot, so the provider resolves the new session and the retained registration survives.
- `packages/ai/src/auth/oauth-refresh.ts`: re-checks signed-out state and compare-and-swaps refresh writes; a cancelled or losing exchange revokes its newly minted token outside the store lock instead of restoring a signed-out slot. Logout collects exchanges through publication of the local clear and includes their cleanup failures in its result.

### Why

- `packages/ai/src/auth/types.ts`, `packages/ai/src/auth/credential-store.ts`, `packages/ai/src/auth/resolve.ts`, `packages/ai/src/auth/pool/slots.ts`, and `packages/ai/src/auth/oauth-refresh.ts`: SIWC sign-out must end the renewable session even when refresh is in flight, clear local secrets without remote confirmation, and retain the account/client mapping for a later sign-in.

### Why an extension could not handle it

- `packages/ai/src/auth/types.ts`, `packages/ai/src/auth/credential-store.ts`, `packages/ai/src/auth/resolve.ts`, `packages/ai/src/auth/pool/slots.ts`, and `packages/ai/src/auth/oauth-refresh.ts`: the provider hook, serialized credential mutation, and shared request-auth resolution are core auth contracts.

### Expected merge conflict zones

- `packages/ai/src/auth/types.ts`: OAuth hooks and logout options.
- `packages/ai/src/auth/credential-store.ts`: atomic slot selection, token clear, and revocation orchestration.
- `packages/ai/src/auth/resolve.ts`: stored OAuth resolution before refresh.
- `packages/ai/src/auth/pool/slots.ts`: `appendLoginSlot` signed-out branch.
- `packages/ai/src/auth/oauth-refresh.ts`: stored-slot view, in-flight exchange registry, compare-and-swap, and discarded-token cleanup.

## 2026-10-30 - A ChatGPT re-login replaces the saved account instead of appending a copy (senpi#5009)

### What changed

- `packages/ai/src/auth/types.ts`: `OAuthAuth.accountIdentity?(credential)` (optional, synchronous): the signed-in account a credential's own material belongs to, or `undefined`.
- `packages/ai/src/auth/helpers.ts`: `lazyOAuth` passes `accountIdentity` through without loading the flow module.
- `packages/ai/src/auth/pool/slots.ts`: `appendLoginSlot` takes `{ accountIdentity }`. A flat OAuth login whose identity matches saved accounts rewrites the first match in place (`replaceSameAccount`), keeping its name, label, source and position and dropping stale block fields. Later copies of the same account are removed, a pin/order naming one moves to the kept name, and the flat projection is re-pointed only when it carried one of them. A lone flat credential of the same account is overwritten. No identity, or no match, appends as before.

### Why

- oh-my-openagent#9633, senpi#4086: every re-login appended `login-N` and kept the old slot. Once the provider invalidated that token, session affinity kept ranking the dead slot first, and `/login` could not recover the session.

### Why an extension could not handle it

- The login write step is the shared persistence path inside `Models.login` and the auth store; no hook runs between the provider's login result and the write.

### Expected merge conflict zones

- LOW: the flat-login tail of `appendLoginSlot` and the `OAuthAuth` interface; `lazyOAuth`'s returned object.

## 2026-10-29 - Export the slot-selection block predicate (senpi#4885)

### What changed

- `packages/ai/src/auth/pool/select.ts`: the private `isBlocked` is exported as `isSlotBlocked`; `selectSlot` uses it unchanged.

### Why

- Account listings must answer "is this slot available" with the predicate selection uses, not a second copy that can drift (senpi#4365 follow-up).

### Why an extension could not handle it

- The predicate lives in the pool engine; callers outside it could only re-implement it, which is the bug.

### Expected merge conflict zones

- LOW: `isSlotBlocked` in `select.ts`.

## 2026-10-22 - Resolve slot-scoped requests through the store's own slot read (senpi#3858)

### What changed

- `packages/ai/src/auth/types.ts`: optional `CredentialStore.readSlot` reads one pooled slot already projected for a slot-scoped request.
- `packages/ai/src/auth/credential-read.ts`: `readSlotCredential` uses the store's `readSlot` when present and otherwise projects `read`. A projected key that is still an object raises `ModelsError("auth")` caused by `ConfigReferenceError` (`forbidden`), so an unresolved reference never reaches a provider.
- `packages/ai/src/auth/resolve.ts`: slot-scoped resolution reads through `readSlotCredential`; the flat credential is read only for unscoped requests.
- `scripts/check-entry-graphs.mjs`: the `./models` budget grows by `utils/config-reference-error.ts`.

### Why

- Reading the whole credential first resolved its flat key, so a pooled request failed on an unused account's broken reference, and the selected slot's reference reached the provider unresolved.

### Why an extension could not handle it

- Slot-scoped auth resolution is the cross-provider choke point in `resolve.ts`.

### Expected merge conflict zones

- MEDIUM: the slot branch of `resolveProviderAuthWithSignal` in `packages/ai/src/auth/resolve.ts`.
- LOW: the `CredentialStore` interface in `packages/ai/src/auth/types.ts`.

## 2026-10-22 - Extract the credential-store read without behavior changes (senpi#3858)

### What changed

- `packages/ai/src/auth/credential-read.ts`: holds the unchanged `readCredential` store read and its `ModelsError` wrapping, moved from `resolve.ts`.
- `packages/ai/src/auth/resolve.ts`: imports the moved read.
- `scripts/check-entry-graphs.mjs`: the `./models` entry budget grows by this one leaf module.

### Why

- Isolates the store read that reference-object support extends, so the behavior edit lands in a focused module and `resolve.ts` stays within the size boundary.

### Why an extension could not handle it

- Provider auth resolution is a core auth internal.

### Expected merge conflict zones

- LOW: the `readCredential` import in `packages/ai/src/auth/resolve.ts`.
- LOW: the `./models` budget comment in `scripts/check-entry-graphs.mjs`.

## 2026-10-21 - ApiKeyAuth.keyOptional for providers that work without a key (senpi#3869)

### What changed

- `packages/ai/src/auth/types.ts`: `ApiKeyAuth` gains optional `keyOptional`. A provider sets it when it works without a key (a local server such as llama.cpp); `Models.login` then drops a blank key instead of refusing it with `EmptyApiKeyError`.

### Why

- senpi#3867 refuses blank API-key saves. The refusal must apply only to providers that need a key, and that has to come from provider metadata rather than a list of names (senpi#3869 review).

### Why an extension could not handle it

- `Models.login` reads the flag from the provider's auth contract, which lives in `pi-ai`.

### Expected merge conflict zones

- LOW: the field list of `ApiKeyAuth` next to `ambientOnly`.

## 2026-10-09 - Restore auth-tracker coverage for upstream-modified paths (senpi#3006)

### What changed

- `packages/ai/src/auth/credential-store.ts`: documentation only; the store comment says an entry may be pooled.
- `packages/ai/src/auth/helpers.ts`: shared auth helpers carried through the v0.99.1 sync and Copilot token re-exchange (senpi#2297).
- `packages/ai/src/auth/types.ts`: auth resolution types — ambient shared-cloud credential chains (senpi#2327), immutable account ids (senpi#1495), and the `ApiKeyAuth.ambientOnly` compatibility marker.

These files were covered by the parent tracker until senpi#2895 added this nearer tracker without listing them, hiding them from the audit's exact-nearest-tracker rule.

### Why

The repository audit requires every upstream-modified production path to be named by an entry in its exact nearest changes.md tracker. senpi#2895 introduced this tracker and named only the two files it touched, so the 3 pre-existing upstream-modified files beneath it lost the coverage the parent tracker had provided and were reported uncovered.

### Why an extension could not handle it

changes.md coverage is fork-owned documentation metadata; no extension or runtime hook can supply it.

### Expected merge conflict zones

- The `ApiKeyAuth` / auth-resolution type fields (ambient markers, account-id metadata) in `packages/ai/src/auth/types.ts`, against upstream auth-contract changes.
- The `rejectedTokenStatuses` passthrough in `packages/ai/src/auth/helpers.ts`, against upstream changes to the OAuth refresh input shape.
- The doc comment in `packages/ai/src/auth/credential-store.ts` (an entry may be pooled), against upstream edits to the same comment; the code is unchanged.

## 2026-10-07 - Preserve transient OAuth exchange failures (senpi#2893)

### What changed

- `packages/ai/src/auth/oauth-refresh.ts`: preserve caller cancellation; log one JSON-encoded provider/optional-slot/closed-cause line per transient exchange without changing stored credentials. JSON encoding prevents object inspection or embedded newlines from splitting the log record.
- `packages/ai/src/auth/resolve.ts`: map transient exchanges to a symbol-branded OAuth ModelsError while preserving permanent errors and message text.

### Why

Transport failures during refresh lost their retryability and ended unattended turns.

### Why an extension could not handle it

Exchange classification and credential resolution happen before provider requests or extension recovery hooks.

### Expected merge conflict zones

- The exchange catch in `oauth-refresh.ts` and error mapping in `resolve.ts`.

## 2026-10-16 - A pool holds one kind of credential (#3448)

### What changed

- `packages/ai/src/auth/pool/slots.ts`: `appendLoginSlot` replaces a stored credential of the other kind instead of appending the login as a slot; the store backs up what it replaces.
- `packages/ai/src/auth/pool/kinds.ts` (new): `slotKind` (only from a slot's own material; a slot with neither tokens nor a key is unclassified) `unusedSlotKinds`, which names the other-kind slots of a mixed pool so the store can report them, and `slotsOfOwnKind`, the slots a credential can project (rotation selects only from these).

### Why

- `packages/ai/src/auth/pool/slots.ts`: slots are projected through the top-level type, so a key slot under an OAuth credential projected to nothing and was never used (omo-desktop-app#2793).

### Why an extension could not handle it

- `packages/ai/src/auth/pool/slots.ts` is the pool algebra every credential write goes through.

### Expected merge conflict zones

- `packages/ai/src/auth/pool/slots.ts`: the start of `appendLoginSlot`.
