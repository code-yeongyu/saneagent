## 2026-12-08 - Image generation gateway auth authenticates as the session's account (senpi#2210)

### What changed

- `auth.ts` (`ResolveImageGenAuthDeps.sessionId`, threaded through `imageGenCandidates`, `imageGenAvailability` and `unsupportedImageGateways` into `resolveGateway`), `openai-auth.ts` (`resolveConfiguredOpenAi`), `index.ts` and `tool.ts` pass `sessionId: <this session>` to `getApiKeyAndHeaders`, so the key sent belongs to the account the session's own turns use instead of the flat credential.

### Why

- See "The credential-resolver port carries the session id" in `src/core/changes.md`.

### Why an extension could not handle it

- This is the builtin's own auth call.

### Expected merge conflict zones

- LOW: the `getApiKeyAndHeaders` calls and the `sessionId` dependency field.

## 2026-12-05 - The native-bypass decision is per session (senpi#5674)

### What changed

- `packages/coding-agent/src/core/extensions/builtin/imagegen/state.ts`: the native bypass is recorded per session in a `WeakSet` keyed by the session's `sessionManager`; `setNativeBypass(session, enabled)` and `isNativeBypass(session)` replace the module-level flag.
- `packages/coding-agent/src/core/extensions/builtin/imagegen/tool.ts`: `generate_image` reads the bypass for its own `ctx.sessionManager`.

### Why

- senpi#5674: in a host running several sessions in one process, whichever session refreshed the arbitration last decided the bypass for every session, so a Claude session was told to call a native image tool it does not have.

### Why an extension could not handle it

- The bypass seam is this builtin's own state, shared with the openai-image-gen builtin.

### Expected merge conflict zones

- LOW: the `setNativeBypass`/`isNativeBypass` signatures in `state.ts` and their callers.

## Bundled skill resolves to a real file beside the executable (2026-11-22)

### What changed

- `index.ts`: `bundledSkillPath()` resolves the module-relative copy, then the shipped skill directory beside the executable (new `getImagegenSkillDir()` row in `config.ts`'s `ShippedAsset` table), then the embedded `type: "file"` import; a Bun locator (`/$bunfs/…`, `~BUN…`, `%7EBUN…`, via new `isBunVirtualPath()` in `config.ts`) is never returned. The miss notice now names both probed locations once. `registerImageGenExtension` takes an optional injectable environment so compiled-binary layout is testable from source runs.
- `core/bundled-resources.ts`: the read-permission root is `getImagegenSkillDir()` instead of the module-relative directory, so a compiled binary advertises the real sidecar root.
- `scripts/build-binaries.sh`: stages `dist/core/extensions/builtin/imagegen/skill/` to `skill/` beside each compiled binary, beside the theme and asset dirs.

### Why

- In a `bun build --compile` binary the embedded import resolves to `/$bunfs/root/SKILL-<hash>.md` (POSIX) or `B:\~BUN\root\…` (Windows): existsSync passes, descriptor-based readers get ENOENT, and no client or child process can open it. Clients list skills by path and offer to open them (senpi#3799), so the advertised path must be a real on-disk file — the same sidecar mechanism the codemode bun skill, themes, and interactive assets already use.

### Why an extension could not handle it

- The resolution order is part of this builtin's contribution itself: an external extension cannot replace what `resources_discover` advertises for the shipped skill, and cannot ship a real file beside the executable the way the release build must.

### Expected merge conflict zones

- LOW: resolution order lives in `index.ts`; the asset-table row and getter live in `config.ts`.
- LOW: one staging line pair in `scripts/build-binaries.sh`, covered by `scripts/build-binaries-staging.test.mjs`.

## 2026-11-09 - generate_image is eval-only, like bash (senpi#6272, closes #6269)

### What changed

- `tool.ts`: `exposure: "eval"` replaces `exposure: "search"`; the search-only `searchGroup` and `searchKeywords` are gone because senpi's `tool_search` catalog indexes only search-exposed tools.
- `skill/SKILL.md`: the tool-routing section says to call `generate_image` from an eval cell (`tool.generate_image({ prompt: "..." })` in js, `tool.generate_image(prompt="...")` in py, `tool_schema("generate_image")` for the parameters) and that it is a direct tool only when no eval tool exists.
- `../../../../docs/skills.md`, `docs/extensions.md`, `docs/settings.md`: the eval-only policy text names `generate_image` (and `glob`) among the declared eval tools.
- Tests: `test/suite/imagegen-eval-only.test.ts` (new) proves the tool is withheld while an eval tool exists, runs through `executeTool` from the registry without activating, and is direct without eval; `test/suite/regressions/issue-1682-tool-search-side-effect-free.test.ts` asserts the eval semantics for the generate_image case and drops its `evalOnlyToolNames` override (which replaced the declared set); `test/suite/regressions/3592-no-builtin-tools-keeps-extension-tools.test.ts` lists the tool as direct in its no-eval session.

### Why

- Q asked for `generate_image` and the omo thread tools to be callable only through eval, exactly like `bash`. Whenever codemode's `eval` tool is registered the model never sees the ~1K-token schema and calls the tool from a cell; without an eval tool nothing changes. Behaviour, parameters, credentials, the native `image_generation` arbitration and results are untouched.

### Why an extension could not handle it

- This is the builtin imagegen extension itself.

### Expected merge conflict zones

- LOW: the definition header of `tool.ts` and the "Which tool" section of `skill/SKILL.md`.

## 2026-11-05 - generate_image defaults to GPT Image 2.6 with a one-shot 2.5 fallback (senpi#5821, fixes #5820)

### What changed

- `params.ts`: `DEFAULT_IMAGE_MODEL` is `gpt-image-2.6-sunburst`; the model union adds both 2.6 ids and keeps the 2.5 pair and `gpt-image-2`; `complexity` is a new optional parameter; `IMAGE_MODEL_FALLBACKS` maps each 2.6 id to its 2.5 counterpart; `NATIVE_IMAGE_MODEL` keeps the native `image_generation` lane on `gpt-image-2.5-sunburst`; details gain `fallbackFrom`.
- `model-request.ts` (new): model synthesis and the generation request moved out of `tool.ts`; when the endpoint answers with a model-config error for a 2.6 id, the same endpoint is asked once more with the 2.5 counterpart and without `complexity`.
- `saved-images.ts` (new): `collectImages` and `writeImages` moved out of `tool.ts` unchanged.
- `tool.ts`: rejects `complexity` on models older than 2.6 as `invalid_params`, reports the model that answered plus a fallback note, and its description names 2.6.
- `skill/SKILL.md`: 2.6 model selection, the complexity control, the automatic fallback, and quality tiers on 2.5 and 2.6.
- `../openai-image-gen/inject.ts`: pins `NATIVE_IMAGE_MODEL` instead of `DEFAULT_IMAGE_MODEL`.

### Why

- The owner default is the most capable model, which is now 2.6 Sunburst. Several OpenAI-compatible gateways do not serve the 2.6 ids yet, and failing every default request on them would be a regression, so the client tool falls back on that one error class. The native lane has no client-side retry and 2.6 is not yet verified on the subscription backend, so it keeps 2.5 Sunburst.

### Why an extension could not handle it

- This is the builtin imagegen extension itself.

### Expected merge conflict zones

- MEDIUM: the request block in `tool.ts` `execute()`, which also moves in open PR #5676.

## 2026-11-03 - Scan only gateways whose API serves OpenAI Images (senpi#5674)

### What changed

- `packages/coding-agent/src/core/extensions/builtin/imagegen/auth.ts`: the gateway scan skips a built-in provider unless its generated image catalog lists an `openai-images` model; providers declared in models.json are still scanned and an explicit `PI_IMAGE_GEN_PROVIDER` pin is honoured. `unsupportedImageGateways` lists the logged-in providers passed over and `setupReason` names them in the setup guidance.
- `packages/coding-agent/src/core/extensions/builtin/imagegen/tool.ts`: a `missing_config` result names those providers in its message and in `details.unsupportedProviders`.
- `packages/coding-agent/src/core/extensions/builtin/imagegen/params.ts`: `GenerateImageDetails.unsupportedProviders`.

### Why

- senpi#5674: a machine logged in to xAI sent every image request to xAI's chat API, which has no OpenAI Images endpoint and answered 400/415, a final status for a scanned gateway, so no request could succeed and the user saw a raw provider error.

### Why an extension could not handle it

- Gateway selection is this builtin's own credential resolution.

### Expected merge conflict zones

- LOW: the scanned-provider filter in `imageGenCandidates` and the `missing_config` branch in `tool.ts`.

## 2026-11-01 - System prompt diet, shared modules (senpi#5335)

### What changed

- `packages/coding-agent/src/core/extensions/builtin/imagegen/index.ts`: `IMAGE_GEN_SECTION` and its `before_agent_start` handler are removed; the gpt-image-gen skill catalog line already carries the trigger.

### Why

- senpi#5335: the section's first sentence restated the skill trigger and its second named no tool.

### Why an extension could not handle it

- The section was this extension's own prompt contribution.

### Expected merge conflict zones

- LOW: the removed handler.

## 2026-10-16 - Resolve the openai provider like model calls; never strand on a gateway without images (omo#10285)

### What changed

- `openai-auth.ts` (new): resolves the `openai` provider from its catalog model, so a models.json `baseUrl` override is honoured, and through `getApiKeyAndHeaders`, so a models.json key applies before the auth store. A stored or runtime key keeps its lead over `PI_IMAGE_GEN_PROVIDER`; a models.json override ranks after the pin; a key only from `OPENAI_API_KEY` stays last.
- `auth.ts`: `imageGenCandidates` yields the sources lazily in precedence order (stored openai, pin, openai override, scanned gateways, `OPENAI_API_KEY`); `resolveImageGenAuth` returns the first. Credential helpers moved to `credentials.ts`.
- `request.ts` (new): `requestImagesAcrossCandidates` moves past a scanned gateway only when the structured provider diagnostic reports HTTP 404/405, and names skipped or exhausted providers.
- `tool.ts`: uses the candidate loop; the result notes skipped gateways and the exhausted error lists every provider tried.

### Why

omo#10285: with `openai` overridden in models.json to a custom OpenAI-compatible baseUrl and key, `generate_image` ignored it and silently picked the alphabetically first gateway, which answered 404.

### Why an extension could not handle it

The resolver and the tool are this builtin's own code.

### Expected merge conflict zones

- NONE: fork-only builtin.

## 2026-10-01 - Share the declared skill payload path with read permissions (#2513)

### What changed

- `index.ts`: uses `skill-path.ts` for its module-relative skill location; read permissions consume that same location as a narrow shipped asset root.

### Why

- Development skill reads must remain prompt-free without trusting arbitrary files elsewhere in the source checkout.

### Why an extension could not handle it

- The builtin owns this resource's discovery path, and permissions run before the read tool.

### Expected merge conflict zones

- `index.ts`: skill-path import and module-relative lookup only; embedded-asset fallback is unchanged.

## 2026-09-23 - The release bundle resolves the embedded skill on Node and Bun (senpi#2028)

### What changed

- `index.ts`: `embeddedSkillPath()` imports `./skill/SKILL.md` with `{ type: "file" }` lazily, only after the module-relative copy is missing and only for the module's own base directory, and no longer gates on `process.versions.bun`. An unbundled Node run rejects the attribute; the rejection resolves to `undefined` and the missing-skill notice still fires.

### Why

- The npm bundle (`dist/bundle`) runs on Node for npm installs and on Bun for `bun install -g`. Its chunks never have a `skill/SKILL.md` beside them, so the embedded asset is the only copy, and the Bun-only gate meant a Node-run bundle could never contribute the skill. The companion bundle-plugin fix (`scripts/bundle-file-attribute-plugin.mjs`) makes that asset path absolute.

### Why an extension could not handle it

- The skill contribution is owned by this builtin; the resolver is its private helper.

### Expected merge conflict zones

- NONE: fork-only builtin.

## 2026-09-10 - Sunburst stays the default model

### What changed

- `params.ts`: `DEFAULT_IMAGE_MODEL` is `gpt-image-2.5-sunburst` again, and the `model` description leads with Sunburst as the most capable option while Flare is presented as the speed trade-off. `tool.ts` description, `skill/SKILL.md` model selection, and `packages/coding-agent/docs/skills.md` say the same. `openai-image-gen/inject.ts` pins the native server tool to the same constant, so both surfaces move together.

### Why

- The earlier flip to Flare followed OpenAI's "default choice for most applications" line, but the owner's standing preference is the best available model unless speed is the stated goal; Sunburst is the base model optimized for quality (higher than gpt-image-2) while Flare is the small model with quality merely comparable to gpt-image-2.

### Why an extension could not handle it

- The default is a constant inside the owning builtin, shared with the native injector.

### Expected merge conflict zones

- LOW: the single constant plus four copy blocks.

## 2026-09-10 - Output options, masks, Flare default, and catalog pricing

### What changed

- `params.ts`: schema adds `background`, `output_format`, `output_compression`, `moderation`, and `mask_image_path`; `DEFAULT_IMAGE_MODEL` moved to `gpt-image-2.5-flare` (reverted to `gpt-image-2.5-sunburst` the same day, see the entry above); `GenerateImageDetails` gains `background`, `outputFormat`, and `transparentBackground`.
- `paths.ts`: `resolveTargets` derives the extension from the format (`.png`, `.jpg`/`.jpeg`, `.webp`), rejects mismatches, and `withFormatExtension`/`outputFormatOf` rename a target when the provider returns a different container than requested.
- `reference-images.ts`: `loadMaskImage` reuses the reference loader and requires at least one reference.
- `tool.ts`: validates output options through `parseOpenAIImageOutputOptions` before any request, forwards them to pi-ai, takes `cost` from `getImageModel("openai", id)`, labels result blocks with the returned MIME, and reports the provider's background verdict.

### Why

- GPT Image 2.5 exposes transparency, container, compression, moderation, and inpainting controls the tool did not surface; OpenAI names Flare the default for most applications; usage cost was hard-coded to zero; and a live Quotio run returned png bytes for a webp request, which would have been saved as `.webp`.

### Why an extension could not handle it

- The owning builtin's schema, validation, file naming, and result shape must change together.

### Expected merge conflict zones

- MEDIUM: `tool.ts` execute path; LOW: `params.ts`, `paths.ts`, `reference-images.ts`, tests, `skill/SKILL.md`.

# changes

## 2026-09-09 - GPT Image 2.5 generation and reference-image editing

### What changed

- `packages/coding-agent/src/core/extensions/builtin/imagegen/params.ts` owns the tool schema, result details, and structured failures. Model selection defaults to GPT Image 2.5 Sunburst, with Flare and legacy GPT Image 2 available; quality adds xhigh/max and size accepts validated custom dimensions.
- `packages/coding-agent/src/core/extensions/builtin/imagegen/reference-images.ts` resolves 1-5 local reference files, checks regular-file status, the 50 MB limit, and PNG/JPEG/WEBP signatures, and encodes them for the existing images provider.
- `packages/coding-agent/src/core/extensions/builtin/imagegen/tool.ts` validates sizes through pi-ai, passes references after the text input, and reports the selected model on success and failure. Auth, native bypass, and exclusive PNG output writes remain unchanged.
- `skill/SKILL.md` retains the prompt-crafting guide and adds model, quality, size, and end-state editing guidance. `test/imagegen-tool-2-5.test.ts` exercises provider dispatch and local validation; existing test fixture boilerplate is reduced to meet the 250-line cap without removing coverage.

### Why

- GPT Image 2.5 exposes higher quality tiers, custom resolutions, and reference-guided editing that the old fixed-model, text-only tool could not request.

### Why an extension could not handle it

- This is the owning builtin extension: its schema, input validation, model synthesis, and bundled skill must change together. The pi-ai provider already owns endpoint selection and the pinned SDK compatibility widening.

### Expected merge conflict zones

- MEDIUM: `packages/coding-agent/src/core/extensions/builtin/imagegen/tool.ts` schema extraction and execute path.
- LOW: new `params.ts` and `reference-images.ts`, the bundled skill, and focused imagegen tests.

## Placeholder credentials no longer hijack image-generation auth (2026-09-04)

### What changed

- `auth.ts` treats a `SK-SENTINEL-DO-NOT-LOG*` value as absent rather than as a credential, in both the stored-`openai` branch (`credentialParts`) and the `OPENAI_API_KEY` env branch. Resolution falls through to the gateway chain, and with no gateway the tool reports "not configured" instead of pinning `api.openai.com`.

### Why

- `~/.omo/agent/auth.json` on Jobdori carries seeded placeholders `SK-SENTINEL-DO-NOT-LOG-1/-2`. The `-2` entry sits under provider `openai`, so step 1 of the chain accepted it, pinned `https://api.openai.com/v1`, and every `gpt-image-2` request answered 401 `Incorrect API key provided: SK-SENTI***OG-2` while a healthy Quotio gateway (`openai-quotio`, verified 200 + real PNG) sat unused. Reported twice on 2026-09-04; the same symptom was "fixed" on 2026-08-21 by deleting the entry, and it came back.
- Deleting the entry is not a fix: a placeholder is not a credential, and the resolver is the only place that can tell the difference before a request is sent.

### Why this cannot be expressed externally

- The chain runs inside the builtin extension before any request; a caller cannot distinguish "stored openai key" from "stored placeholder" without duplicating the resolver.

# imagegen builtin — changes

## Bun-compiled skill asset (2026-08-27)

### What changed

- Bun-compiled binaries now resolve the bundled skill through a file-asset import, while Node continues using the copied adjacent skill file.

### Why

- The skill is copied into `dist` for Node execution but was not embedded in the Bun compile graph, leaving compiled binaries without imagegen guidance.

### Why an extension could not handle it

- The skill path is resolved inside the builtin's resource-discovery handler, so no downstream extension can restore an asset absent from the compiled module graph.

### Expected merge conflict zones

- LOW: `index.ts` asset resolution branch.


## RPC-safe missing-skill diagnostics (2026-08-27)

### What changed

- Missing bundled-skill diagnostics now route to stderr instead of stdout.
- Added regression coverage proving the notice is emitted once without writing to stdout.

### Why

- Bun-compiled RPC binaries can legitimately lack the optional skill file at the module URL. Writing that diagnostic to stdout corrupts the NDJSON RPC wire.

### Why an extension could not handle it

- The diagnostic is emitted inside the builtin extension's resource-discovery path before any downstream extension can redirect the stream.

### Expected merge conflict zones

- LOW: `index.ts` missing-skill branch and `test/imagegen-skill-gating.test.ts` diagnostic assertions.


## 2026-08-13 - Materialize nullable headers only at image requests

### What changed

- Image credential resolution accepts registry `ProviderHeaders`; `null` entries are filtered only when the
  generated-image fetch request needs concrete string headers.

### Why

- Upstream header composition uses `null` as an explicit deletion marker. Narrowing the registry result earlier
  broke the merged type contract and risked retaining an inherited header.

### Why an extension could not handle it

- The imagegen builtin owns the credential-to-request conversion; no outside hook can repair a marker discarded
  before its fetch boundary.

### Expected merge-conflict zones

- LOW: `auth.ts` registry result and resolved auth types; LOW: `tool.ts` final header materialization.

## Cross-layer arbitration regression suite (2026-08-11)

### What changed

- Added `test/suite/regressions/imagegen-arbitration.test.ts`: a 23-row truth-table regression covering the full matrix of (credentials: none | gateway | native) × (model: official-responses | proxied-responses | official+compat-off | proxied+compat-on | azure | completions) × (enable-env: on | off). Each row asserts all three consumers — native injector (payload tools), client tool (execute behavior), and skill contribution (resources_discover + before_agent_start section) — agree on the active image-generation surface.
- Includes four summary invariant checks (bypass ⟺ native injection ⟺ native section; skill ⟺ creds; no-creds-no-native → missing_config; creds-no-native → live) and a gate-function discrimination test.
- Mutation proof: flipping `supportsNativeOpenAiImageGeneration` to constant true causes 12 of 28 tests to fail (captured to `w3/t12-mutation-red.txt`); reverting restores all 28 green.

### Why

- The three consumers are wired by separate builtins (imagegen and openai-image-gen) that share state through a narrow seam (`setNativeBypass` + `resolveImageGenAuth`). A regression in one builtin's gate could silently desynchronize them. This truth table locks the invariant so any mutation is caught.

### Merge-conflict zones

- NONE: test file only; no production code changed.

## Native bypass wiring goes live (2026-08-11)

### What changed

- The `setNativeBypass` seam in `state.ts` is now driven by the sibling `openai-image-gen` builtin: it recomputes the arbitration state on `session_start` and `model_select` (both flip directions) and clears the bypass on `session_shutdown`. While the current model will receive the native `image_generation` server tool, `generate_image` execute returns the `provider_native_bypass` deferral; otherwise it runs normally.
- No imagegen module code changed; only the previously inert seam gained its live caller.

### Why

- The bypass must track the injector's real decision per model, not a startup snapshot, so mid-session model switches re-arm or defer the client tool correctly.

### Merge-conflict zones

- LOW: this `changes.md` entry only; the live wiring lives entirely in `openai-image-gen`.

## Conditional skill contribution and packaging (2026-08-11)

### What changed

- Added the imagegen extension entry. It registers `generate_image` once, contributes the bundled `gpt-image-gen` skill only while `resolveImageGenAuth` finds credentials, and appends a short conditional-safe image-generation section before an agent turn while that same gate is active.
- Skill discovery resolves `skill/SKILL.md` beside the extension module and checks the file before returning it. A missing packaged asset emits one debug message and contributes no dangling path, so skill loading remains nonfatal.
- Registered the imagegen factory in the builtin catalog so the real CLI loads the tool and resource handlers.
- Extended source-build asset copying, binary-distribution asset copying, and Bun compile preparation so `builtin/imagegen/skill/SKILL.md` is present under the built extension directory.

### Why

- Tool registration, skill visibility, and prompt guidance must share one credential predicate: no credentials means no skill or image-generation section, while native OpenAI and compatible gateway credentials enable both.
- Markdown is not emitted by TypeScript compilation, so every packaging route must carry the skill explicitly rather than relying on its presence in `src`.

### Test seam note

- `registerImageGenExtension` accepts an alternate base directory so the missing-file guard can be exercised through the real `resources_discover` runner surface without renaming the checked-in skill.

### Merge-conflict zones

- LOW: `index.ts` is the isolated imagegen extension entry owned by this change.
- MEDIUM: builtin registration and package build scripts are shared catalogs; preserve sibling registrations and asset clauses when resolving conflicts.

## generate_image tool (2026-08-11)

### What changed

- Added `tool.ts` exporting `generateImageTool` (`generate_image`) plus `GENERATE_IMAGE_TOOL_NAME` and the `GenerateImageDetails` result shape. The tool is registered once and gated at call time: every execute re-resolves credentials through `resolveImageGenAuth`, so a mid-session login takes effect without a reload.
- Parameters are locked to `prompt` (1–32000 chars, blank-after-trim rejected), `size`/`quality` (`auto` unions), `n` (1–10), and an optional `output_path`, with `additionalProperties: false`. There is intentionally no `model`, `output_format`, or image-input/edit/mask surface in v1; the model is fixed to `gpt-image-2`.
- Output-path handling lives in `paths.ts`: relative paths resolve against `ctx.cwd`, an omitted path falls back to `generated-images/<sanitized tool call id>.png`, extensionless paths gain `.png`, non-`.png` extensions are rejected, and multi-image runs insert a zero-padded index before the extension. Parents are created with `mkdir -p`, existing files are never overwritten (preflight plus exclusive `wx` create), and a partial multi-image write rolls back the files that invocation already wrote.
- Results carry a text summary of saved paths, one image block per image, structured `details` (paths, model, credential `source`, size, quality, requested/generated counts, revised prompts), and provider usage when present. Key material never appears in results or logs.
- Added `state.ts` with the `native_bypass` seam (`setNativeBypass`/`isNativeBypass`, default false) that the sibling `openai-image-gen` builtin will wire live in PR-B, plus a `setImageGenRegistry` override used to force a credential direction in tests.

### Why

- The client tool must work on any OpenAI-compatible credential (native key or gateway) without a session restart, so availability is decided at execute time rather than at registration.
- Synthesizing the `gpt-image-2` image model per resolution keeps the gateway base URL and its key same-source, and threads the key through request options rather than the environment.

### Why not core

- Prompt validation, output-path policy, and file persistence are builtin behavior. Core continues to own credential interpolation; packages/ai stays browser-safe and owns no disk IO.

### Test seam note

- The builtin provider catalog always contains credential-resolvable gateways (for example github-copilot authenticates with static headers and no API key), so the ambient session registry is never credential-free. The uncredentialed direction is exercised through `setImageGenRegistry` with an empty registry rather than by mutating ambient auth.

### Merge-conflict zones

- LOW: `tool.ts`, `paths.ts`, and `state.ts` are new isolated modules; `index.ts` (the extension entry that wires them) is owned by the skill-packaging todo.
- MEDIUM: this `changes.md` receives entries from the resolver, tool, skill-gating, and native-injector lanes; preserve all dated sections when resolving concurrent additions.

## Credential-gate resolver (2026-08-11)

### What changed

- Added `auth.ts` with the pure `resolveImageGenAuth` resolver. It resolves, in order: a stored OpenAI API key, an explicitly pinned OpenAI-compatible gateway, the preferred configured gateway (`/openai/i` provider ids first, then alphabetical), and `OPENAI_API_KEY`.
- Gateway credentials resolve through the injected `ModelRegistry` surface (`getAll` plus `getApiKeyAndHeaders`) so models.json/provider auth keeps its existing environment, command, custom-header, and `authHeader` semantics. The resolver never reads `models.json` or `auth.json` directly.
- Provider model catalogs only supply a registry route for credential resolution; no image model must be listed because the client tool synthesizes the fixed `gpt-image-2` image model.

### Why

- The client tool, conditional skill, and native OpenAI injector need one credential predicate with identical precedence and fallback behavior. Centralizing it prevents a tool from appearing active while another consumer believes image generation is unavailable.
- Credentials remain same-source with their gateway base URL, so an OpenAI key cannot be combined with a third-party endpoint during fallback.

### Why not core

- Image-generation route policy, provider preference, and setup guidance are builtin behavior. Core `ModelRegistry` and auth storage remain provider-agnostic and continue owning credential interpolation and header materialization.

### Cross-builtin export intent

- `resolveImageGenAuth` is intentionally exported from `imagegen/auth.ts` for the imagegen tool/skill and the sibling `openai-image-gen` builtin. Keep the resolver pure and registry-shaped rather than moving policy into either consumer.

### Reload granularity

- Skill resources refresh at startup or explicit reload. Client-tool availability snapshots refresh at session start/model select, while every tool execution re-resolves credentials. Native injection resolves per provider request. This difference is accepted; conditional skill text must remain safe when credentials change before reload.

### Merge-conflict zones

- LOW: `auth.ts` is a new isolated module.
- MEDIUM: this `changes.md` will receive entries from the tool, skill-gating, and native-injector lanes; preserve all dated sections when resolving concurrent additions.
- NONE: this change does not edit `imagegen/skill/`, builtin registration, or packages/ai files.

## Credential-gate resolver tightening (2026-08-11)

### What changed

- `credentialParts` now requires a non-empty `apiKey`; headers alone no longer qualify a provider as an image-gen credential source.
- Headers are still threaded through when a key exists.

### Why

- Providers like `github-copilot` resolve `ok:true` with static headers and no apiKey. Those headers authenticate only their own endpoint; calling `/images/generations` there would fail confusingly. The gateway scan and `PI_IMAGE_GEN_PROVIDER` pin must require a real apiKey.

### Merge-conflict zones

- LOW: one-line guard change in `auth.ts`.
- NONE: no other modules touched.
