# changes.md — webfetch (vendored)

Vendored from [`code-yeongyu/pi-webfetch`](https://github.com/code-yeongyu/pi-webfetch) (see `external-versions.json`).

## 2026-12-08 - Browser reads return at their deadline; one HTML parse per fetch (senpi#6048)

### What changed

- `packages/coding-agent/src/core/extensions/builtin/webfetch/webfetch/browser-skill.ts`: after a render fails or finishes, cancelling timed-out daemon calls and stopping the session (plus the abandoned-session lookup) run as one teardown that the render waits on only for the time left before its deadline; past it the teardown finishes detached and the session slot is released only when it ends, so the two-session cap still holds. The header comment now names where the signed-in host list lives (`signed-in-hosts.ts`) and who enforces it (`tool.ts`).
- `packages/coding-agent/src/core/extensions/builtin/webfetch/webfetch/content.ts`: `convertHtml` parses the HTML once, runs the app-shell check on the untouched document, then converts it; `htmlToMarkdown`, `htmlToText` and `looksLikeAppShell` are thin wrappers over the same document functions.
- `packages/coding-agent/src/core/extensions/builtin/webfetch/webfetch/content.lazy.ts`, `tool.ts`: the static conversion and the shell check go through `convertHtml`.

### Why

- A stalled daemon made webfetch return up to ~7 s (2 s cancel + 5 s stop) after the caller's timeout, and every markdown or text fetch parsed the same HTML twice.

### Why an extension could not handle it

- Both are inside the builtin webfetch tool.

### Expected merge conflict zones

- LOW: the `finally` block of `createBrowserSkillRenderer().render`; the HTML branch in `tool.ts` `execute`; the converter exports in `content.ts`.

## 2026-11-22 - Denied, challenged and empty fetches are failed sources (senpi#4177)

### What changed

- `packages/coding-agent/src/core/extensions/builtin/webfetch/webfetch/source-denial.ts` (new): `assertSourceRetrieved` throws `WebfetchSourceDeniedError` for a short bot-challenge page, an HTTP error status, or an empty response, naming the URL, status and reason and labelling a bounded excerpt as not source content. A challenge is markup only an interstitial carries (Cloudflare's challenge page, not its passive detection script; PerimeterX; DataDome's captcha delivery) or a challenge title; a form CAPTCHA widget or DataDome's passive tag counts only on a refused response, so an ordinary short page with one stays content.
- `packages/coding-agent/src/core/extensions/builtin/webfetch/webfetch/tool.ts`: calls it after conversion and rendering, before output capping. A refused response (status 400 or higher) opens no browser for an app-shell read, and a rendered read is judged by the browser's page (scripts removed) rather than the static shell, so a challenge shown in the browser fails too.
- `packages/coding-agent/src/core/extensions/builtin/webfetch/webfetch/errors.ts`: adds `WebfetchSourceDeniedError`.

### Why

- Challenge and denial pages reached the model as successful page content, so research answers cited text the site never served.

### Why an extension could not handle it

- The change is inside the builtin webfetch tool.

### Expected merge conflict zones

- LOW: the result assembly in `tool.ts` `execute`; the end of `errors.ts`.

## 2026-11-05 - Signed-in reads for user-listed hosts (senpi#5940)

### What changed

- `packages/coding-agent/src/core/extensions/builtin/webfetch/webfetch/signed-in-hosts.ts`: reads `webfetch.signedInBrowser.hosts` and the optional `browser` pin from the GLOBAL settings file only, parse-only (no migration, no write); ASCII hosts only; a wildcard is dropped when it sits on a single label (`*.com`), on a country second-level domain (a generic second label such as `com`, `co` or `org` under a two-letter country code: `*.co.uk`, `*.com.tw`) or on a listed shared hosting suffix (`*.github.io`, `*.blogspot.com`); this is not a full public suffix list; IP literals (including the decimal and hex forms URL normalizes) and trailing-dot or IPv6 hosts never match; http(s) only.
- `packages/coding-agent/src/core/extensions/builtin/webfetch/webfetch/browser-skill.ts`: a `browser` pin that matches no connected browser refuses the signed-in read (`integration_not_connected` / `pinned_browser_missing`) instead of reading through whichever browser connected last.
- `packages/coding-agent/src/core/extensions/builtin/webfetch/webfetch/tool.ts`: a URL on a listed host is read through the user's BrowserSkill-connected browser in a normal (signed-in) session before any anonymous request, scripts stripped in every format; a read that ends on an unlisted host is discarded; any skip falls back to the anonymous read with `details.signedInSkipped` (typed, including `host_not_allowed`); `details.route` names the route.

### Why

- Pages behind a sign-in came back as the login page. The owner ruled that the user's cookies are used only for domains the user lists, at request time, never stored or logged (senpi#5940; design in its issuecomment-6651347167).

### Why an extension could not handle it

- The route choice happens inside the builtin webfetch tool.

### Expected merge conflict zones

- MEDIUM: `tool.ts` execute body and `WebfetchDetails`.

## 2026-11-05 - Render app shells through the user's connected browser (senpi#5939)

### What changed

- `packages/coding-agent/src/core/extensions/builtin/webfetch/webfetch/content.ts`: `looksLikeAppShell` detects static HTML that runs scripts and shows almost no text; `stripScripts` removes script elements from rendered HTML.
- `packages/coding-agent/src/core/extensions/builtin/webfetch/webfetch/content.lazy.ts`: lazy exports of both.
- `packages/coding-agent/src/core/extensions/builtin/webfetch/webfetch/browser-skill.ts`: a client for the user's BrowserSkill integration (daemon socket from its own `daemon.json`, validated as a socket owned by this user or a named pipe; `system.status` with a 2 s cap; responsive-browser pick; `session.start` in an incognito Agent Window; `tool.navigate`; `tool.get_html` capped at 5 MiB, each read bracketed by `tool.tab_list` so only a page that held still at one URL in navigate's tab counts; `cancel` and `session.stop` on every exit; at most two sessions at once). It never starts the daemon or a browser.
- `packages/coding-agent/src/core/extensions/builtin/webfetch/webfetch/tool.ts`: `createWebfetchTool({ renderer })`; an app shell in markdown or text format is rendered through that client within the call's timeout, scripts stripped; `details.renderSkipped` carries a typed reason (`integration_not_connected` with the message "browser integration not connected; render skipped" and a `cause`, `incognito_unsupported`, `incognito_unavailable`, `timeout`, `render_failed`, `no_more_text`, `no_time_left`, `disabled`); `PI_WEBFETCH_BROWSER=0` turns it off.
- `packages/coding-agent/src/core/extensions/builtin/webfetch/webfetch/renderers.ts`: `rendering` progress phase and `rendered` result tag.

### Why

- Client-rendered pages returned 0-12 characters (excalidraw.com, app.diagrams.net, open.spotify.com, web.telegram.org) with status 200 and no sign the page was never rendered (senpi#5939). The owner ruled that rendering happens only through the user's connected, in-use browser integration, never a browser webfetch starts itself.

### Why an extension could not handle it

- The conversion lives inside the builtin webfetch tool; an outside extension would have to replace the whole tool.

### Expected merge conflict zones

- MEDIUM: `tool.ts` execute body and `WebfetchDetails` when pi-webfetch is re-synced.

## 2026-11-05 - webfetch runs loop-side on a split session (senpi#5882)

### What changed

- `packages/coding-agent/src/core/extensions/builtin/webfetch/webfetch/tool.ts`: the tool declares `runs: "brain"`.

### Why

On a split session (brain/hand, S32) webfetch runs where the agent loop runs, never on the hand: under the 2026-11-03 split, web search and fetch run loop-side, and senpi#5641 names `ask_user` a session tool. Fused sessions are unchanged.

### Why an extension could not handle it

The declaration belongs to the tool's own definition.

### Expected merge conflict zones

- LOW: the tool definition's field list.

## 2026-11-03 - Full webfetch guidelines for the Opus and Fable presets (senpi#5665)

### What changed

- `packages/coding-agent/src/core/extensions/builtin/webfetch/webfetch/tool.ts`: the three pre-#5342 guidelines as `fullPromptGuidelines`.

### Why

- A beta tester reported that Opus 5.5 got slower and less capable after the senpi#5335 diet (#5342) shipped. Q's order: revert the diet only for the Fable and Opus presets; every other model keeps it.

### Why an extension could not handle it

- The text lives in builtin prompt generators, builtin tool definitions, and builtin extension prompt hooks, and the preset that selects the wording is a builtin extension.

### Expected merge conflict zones

- LOW: the tool definition's prompt fields.

## 2026-11-01 - System prompt diet, shared modules (senpi#5335)

### What changed

- `packages/coding-agent/src/core/extensions/builtin/webfetch/webfetch/tool.ts`: the three `promptGuidelines` (restating the description and schema) are removed.

### Why

- senpi#5335.

### Why an extension could not handle it

- The guidelines are part of this tool's definition.

### Expected merge conflict zones

- LOW: the tool definition.

## 2026-09-24 - Pin pi-webfetch 0.1.3, no port needed (senpi#2079)

The only runtime change between 0.1.2 and 0.1.3 is pi-webfetch#8 (`fetcher.ts` `discardBody`: optional `dump()`, abort-aware bounded drain, quiet `destroy()`). senpi already carries it in `webfetch/response-body.ts` (see the 2026-08 entries below). The sync report's other hunks are whole-file differences against senpi's linkedom parser, lazy content loading and multi-phase progress, which stay senpi-owned. Only `external-versions.json` changes.

## 2026-09-14 - Preserve optional document tags during inert parsing

### What changed

- `packages/coding-agent/src/core/extensions/builtin/webfetch/webfetch/parse-web-document.ts` detects the HTML root from the parsed tree, moves root-level content into the synthesized body, and places leading metadata in the head. Comments and script strings cannot masquerade as document roots.
- Six additional jsdom-generated goldens and independently baseline-checked omitted-root, comment-only, and script-only variants cover both output formats without changing existing goldens.

### Why

- LinkeDOM creates missing head/body containers without relocating content, which previously produced successful empty webfetch responses for documents with omitted body tags.

### Why an extension could not handle it

- Both converter paths consume the private parsed document before external extensions receive tool output.

### Expected merge conflict zones

- Document structure normalization in `packages/coding-agent/src/core/extensions/builtin/webfetch/webfetch/parse-web-document.ts`.

## 2026-09-13 - Inert DOM conversion with explicit URL identity

### What changed

- `packages/coding-agent/src/core/extensions/builtin/webfetch/webfetch/content.ts` uses linkedom documents and DOM-node input to Turndown's browser build, retaining explicit article selectors and Readability thresholds. Plaintext cleanup clones the selected root; fallback uses an untouched document.
- `packages/coding-agent/src/core/extensions/builtin/webfetch/webfetch/parse-web-document.ts` wraps HTML fragments, assigns final document URLs and the first effective base URL, reapplies identity on reader clones, resolves link/image URLs, and unwraps script links without executing them.
- `packages/coding-agent/src/core/extensions/builtin/webfetch/webfetch/turndown-browser.d.ts` forwards the existing Turndown types. The lazy conversion boundary remains unchanged.
- Twenty-four base-generated goldens retain exact conversion fidelity; only documented URL absolutization in fixtures 9 and 10 differs, with unchanged destinations.

### Why

- `packages/coding-agent/src/core/extensions/builtin/webfetch/webfetch/content.ts` needs inert parsing, not browser emulation. Explicit URL identity in `packages/coding-agent/src/core/extensions/builtin/webfetch/webfetch/parse-web-document.ts` keeps redirect/base resolution correct without jsdom's CSS and XHR dependencies. `packages/coding-agent/src/core/extensions/builtin/webfetch/webfetch/turndown-browser.d.ts` keeps the browser-build import typed.

### Why an extension could not handle it

- These private converter and parser modules run inside the builtin tool; external extensions cannot replace their dependency graph or document cloning behavior.

### Expected merge conflict zones

- Imports and extraction in `packages/coding-agent/src/core/extensions/builtin/webfetch/webfetch/content.ts`; document identity in `packages/coding-agent/src/core/extensions/builtin/webfetch/webfetch/parse-web-document.ts`; declaration forwarding in `packages/coding-agent/src/core/extensions/builtin/webfetch/webfetch/turndown-browser.d.ts`.

## Senpi adaptations vs upstream (historical; DOM dependencies superseded above)

- Imports rewritten by `scripts/vendor-transform.mjs`: `@mariozechner/pi-{ai,tui}` -> `@earendil-works/pi-{ai,tui}`; `@mariozechner/pi-coding-agent` symbols -> `../../types.ts` (and `Theme` -> `modes/interactive/theme/theme.ts`); relative `.js` import suffixes -> `.ts`.
- `webfetch/fetcher.ts`: `buildHeaders` return type `HeadersInit` -> `Record<string, string>` (senpi's root tsconfig has no DOM lib, so the `HeadersInit` global is unavailable; the value is already a plain string record).
- Runtime deps `@mozilla/readability`, `jsdom`, and `turndown` (+ `@types/jsdom`, `@types/turndown`) added to `package.json`.
- HTML markdown/text responses now pass through Readability before conversion so reader-style article content is returned without nav/header/footer/aside/script page chrome. Registers the `webfetch` tool, gated by `PI_WEBFETCH` (default on).
- Tistory-style article containers are preferred over surrounding blog chrome, noisy related-post/sidebar blocks are stripped from the cloned article, and text conversion uses a DOM pass to preserve readable line breaks.
- Standalone Bun builds rewrite jsdom 29's eager worker lookup to select the compiled worker entry only in standalone executables while retaining jsdom's normal `require.resolve()` behavior under Node, then compile that worker as an explicit entrypoint. Without both steps, the executable captures the CI checkout path and fails during startup on machines where that path does not exist. This must be handled in the host build because an extension cannot change third-party module resolution inside an already-compiled executable.

## 2026-08-23 - Redirect body cleanup supports Bun's bare Undici response

### What changed

- `packages/coding-agent/src/core/extensions/builtin/webfetch/webfetch/fetcher.ts` now feature-detects the response body's optional `dump()` method. It preserves Undici's bounded dump when available, falls back to argument-free `destroy()` when unavailable, and uses the same argument-free fallback when dumping fails.

### Why

- Bun 1.4.0 can expose a bare `undici` redirect response body that supports async iteration and `destroy()` but not Undici's `dump()` convenience method. Calling the missing method produced a `TypeError`, and passing that cleanup error to `destroy(error)` could re-emit it as an uncaught stream error.

### Why an extension could not handle it

- Redirect disposal happens inside the vendored fetcher's private HTTP redirect loop before the registered webfetch extension receives a response, so an extension hook cannot replace or intercept this cleanup.

### Expected merge conflict zones

- LOW in `packages/coding-agent/src/core/extensions/builtin/webfetch/webfetch/fetcher.ts` at the `ResponseBodyStream` contract and `discardBody`; re-vendoring may restore a required `dump()` method and error-bearing `destroy(error)` fallback, so retain the runtime feature detection and argument-free destroy behavior.

## 2026-08-23 - Discard fallback drains and guards stream errors

### What changed

- The no-`dump()` fallback now drains the response body through abort-aware async iteration, bounded by `MAX_RESPONSE_SIZE_BYTES`, before quiet destruction.
- Cleanup attaches an error listener before destruction so a stream error emitted during best-effort discard cannot escape as an unhandled process error.

### Why

- The upstream [`pi-webfetch` PR #7](https://github.com/code-yeongyu/pi-webfetch/pull/7) identified the remaining lifecycle edge: destroying immediately can leave a readable body undrained, and a failing stream can emit an unhandled error while it is being destroyed. This adaptation preserves the bounded `dump()` path while adopting the safer drain-and-guard behavior for Bun-compatible bodies.

### Why an extension could not handle it

- Redirect and oversized-response disposal happen inside the vendored fetcher's private request loop before the registered webfetch tool receives a response, so downstream extension hooks cannot replace this cleanup.

### Expected merge conflict zones

- LOW in `packages/coding-agent/src/core/extensions/builtin/webfetch/webfetch/fetcher.ts` at the import and cleanup call sites, and in the new `response-body.ts` cleanup module.

## 2026-08-20 - HTML converters load on first conversion instead of at CLI startup

### What changed

- New `webfetch/content.lazy.ts` wraps `webfetch/content.ts` behind a single deferred import and exposes the
  same two functions as async, so jsdom, `@mozilla/readability` and turndown load on the first HTML conversion
  instead of at process start.
- `webfetch/tool.ts` imports the converters from that boundary and awaits `htmlToMarkdown` / `htmlToText`. Both
  call sites already sat inside the tool's async `execute`, so the conversion result, output shape and error
  behavior are unchanged.

### Why

- jsdom is the single heaviest package in the CLI's startup import graph, and nothing in it is needed until the
  webfetch tool actually converts an HTML response. Deferring it removes that parse/evaluate cost from every
  run, and costs a conversion nothing beyond the one-time load that run would have paid anyway.

### Why an extension could not handle it

- The import edge originates in this vendored builtin's own tool module, which the core loads during extension
  registration. An extension cannot remove an import edge from a module the core already loads.

### Expected merge conflict zones

- LOW in `webfetch/tool.ts` at the `content` import line and at the two conversion call sites inside `execute`;
  re-vendoring from `code-yeongyu/pi-webfetch` restores the direct import and the non-awaited calls, so this
  boundary must be re-applied together with the `HeadersInit` patch noted below.
- `webfetch/content.ts` itself is untouched, so a re-vendor of that file cannot conflict.

## 2026-08-26 - Port pi-webfetch PR #8 regression coverage

### What changed

- Added the one-redirect end-to-end regression, including final markdown content and the exact visited path sequence.
- Strengthened explicit-article extraction coverage with a module-level Readability parse counter so the test fails if fallback parsing runs.
- Added discard-body coverage for a body already destroyed before cleanup; existing senpi coverage already exercises dump success/failure, no-dump draining, drain errors, aborts, and the response-size bound.

### Why

- The merged upstream PR #8 added redirect and mutation-sensitive explicit-article regressions plus dump feature-detection coverage. Senpi already contains the corresponding cleanup implementation and stronger drain lifecycle coverage, but lacked these specific regression assertions.
- Senpi retains `on?.("error")` rather than upstream's `once("error")`: the vendored response-body contract allows bodies without an error-listener API, and the optional registration guards both Bun-compatible bare bodies and Undici bodies without changing cleanup semantics. No defect was found requiring a semantic change.

### Why an extension could not handle it

- Redirect body disposal occurs inside the vendored fetcher's private request loop, before the webfetch extension receives a response. The explicit article and response-body test coverage targets vendored builtin modules directly.

### Expected merge conflict zones

- LOW in the webfetch suite tests and `changes.md`; production webfetch implementation is unchanged.

## Conflict zones

Re-vendoring overwrites these files; this is a MANUAL_PACKAGES entry in `scripts/sync-builtin-extensions.mjs` (metadata only, no auto file-sync). Re-apply the `HeadersInit` patch and Tistory article/noise selector behavior after re-running the transform, then re-check `npm run check`. A jsdom upgrade can also change the worker lookup patched by `scripts/prepare-bun-compile-assets.mjs`; keep its fixture and the explicit worker entrypoints in `scripts/build-binaries.sh` and `packages/coding-agent/package.json` aligned.


## 2026-09-23 — Separate webfetch truncation notices from response text

### What changed

`packages/coding-agent/src/core/extensions/builtin/webfetch/webfetch/tool.ts`: Return capped response text first and its exact truncation notice as a separate model-only part, preserving the original joined separator.

### Why

The response body is visible output; continuation guidance belongs only in model context.

### Why an extension could not handle it

The built-in webfetch producer owns the cap and its notice before downstream tool-result consumers run.

### Expected merge conflict zones

capWebfetchOutput and webfetchTool result assembly.

- Covered production paths: `packages/coding-agent/src/core/extensions/builtin/webfetch/webfetch/tool.ts`.
