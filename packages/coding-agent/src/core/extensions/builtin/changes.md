## 2026-12-08 - Skipped project hooks in an untrusted project say why (senpi#8422)

### What changed

- `packages/coding-agent/src/core/extensions/builtin/hooks/untrusted-project-notice.ts` (new): at `session_start`, when the project is not trusted and project hook sources declare handlers, the hooks builtin shows one warning that names the sources and says to use `/trust` or `--approve`.
- `packages/coding-agent/src/core/extensions/builtin/hooks/index.ts`: calls it from the `session_start` handler.

### Why

- An untrusted project's hooks never run, and nothing said so: a skipped hook looked like a broken one.

### Why an extension could not handle it

- It is the hooks builtin's own behavior.

### Expected merge conflict zones

- LOW: the `session_start` handler in `hooks/index.ts`.

## 2026-12-08 - /gpt-account rows and re-login messages (senpi#8386)

### What changed

- `packages/coding-agent/src/core/extensions/builtin/gpt-account.ts`: rows with a state override keep the block, limit and `unused` detail; `add` of a saved account says it "signed in again" and does not ask for a display name.

### Why

- senpi#5107 (from #5080, #5081).

### Why an extension could not handle it

- This is the builtin command itself.

### Expected merge conflict zones

- LOW: `showAccounts` and the `addAccount` notice.

## 2026-12-08 - /gpt-account try names a timed-out usage re-read (senpi#8341)

### What changed

- `packages/coding-agent/src/core/extensions/builtin/gpt-account.ts`: a `timed_out` refresh keeps the block and the notice says the re-read got no answer in time.

### Why

- The notice must not claim the account is still at its limit when no reading arrived.

### Why an extension could not handle it

- This is the builtin extension's own command.

### Expected merge conflict zones

- LOW: the closing notices of `tryAccount`.

## 2026-12-06 - A typed or messenger message answers a waiting blocking question (senpi#8229)

### What changed

- `packages/coding-agent/src/core/extensions/builtin/ask-user/extension.ts`: an `input` handler settles a waiting blocking question with the submitted message (not for extension input, slash commands or `!`).
- `packages/coding-agent/src/core/extensions/builtin/ask-user/typed-message.ts` (new): the `typed_message` resolver id, the image-only answer text, the abort reason a question UI receives, and the images side table.
- `packages/coding-agent/src/core/extensions/builtin/ask-user/tool.ts`, `pending.ts`, `registry.ts`: `answerWithMessage` settles the pending question as `comment-submitted` with `resolvedBy: "typed_message"`, images ride in the tool result; `hasBlockingQuestion` reports whether one waits.
- `packages/coding-agent/src/core/extensions/builtin/ask-user/format.ts`, `render.ts`: the tool result and the TUI card read "answered with your message" and list no part as unanswered.
- `packages/coding-agent/src/core/extensions/builtin/handoff-hint/index.ts`, `packages/coding-agent/src/core/extensions/builtin/hooks/index.ts`: ignore `session_control` input, which is not a person's own prompt.

### Why

- While a blocking ask-user question waited, a message the user typed or sent through a messenger was queued as a steer behind the blocking tool, so the question waited for its 30-minute timeout and Stop dropped the message (#3774, #3786). Ported from #3777.

### Why an extension could not handle it

- The answer has to settle the builtin's own pending question and tool result, and the other builtins must tell a delivered message from a person's prompt.

### Expected merge conflict zones

- LOW: the ask-user `input` handler and the `comment-submitted` branch of `formatBody`.

## 2026-10-27 - The repetitive-turns activation no longer says output was interrupted (senpi#4537)

### What changed

- `rule-activation/renderer.ts`: a `nudge` activation owned by `repetitive-turns` reads "Reply repeated the previous one; a corrective nudge was queued." Other stream rules keep "Output interrupted; a corrective nudge was queued."

### Why

- repetitive-turns now judges a completed reply and never cuts it off, so "Output interrupted" would be false (senpi#4537).

### Why an extension could not handle it

- The renderer belongs to the built-in rule-activation extension.

### Expected merge conflict zones

- LOW: `summaryLine` in `rule-activation/renderer.ts`.

## 2026-12-05 - Turn-scoped mtime cache and single missing-trust warning for builtin hooks (senpi#8110)

### What changed

- `packages/coding-agent/src/core/extensions/builtin/hooks/hook-state-cache.ts` (new), `packages/coding-agent/src/core/extensions/builtin/hooks/index.ts`: cache parsed hook config and trust state by `mtimeMs`/`size` checked once at `turn_start` so `tool_call` and `tool_result` perform zero synchronous filesystem calls within a turn; ignore trust entries whose source file no longer exists on disk and warn at most once per missing source path.

### Why

- senpi#8072 (Wave 2D: L12): eliminates synchronous filesystem sweeps on every `tool_call`/`tool_result` inside a turn and stops stale trust entries from repeatedly warning or polluting active trust state.

### Why an extension could not handle it

- This is the builtin hooks extension itself.

### Expected merge conflict zones

- LOW: handler registration and state-cache wiring in `packages/coding-agent/src/core/extensions/builtin/hooks/index.ts`.

## 2026-11-19 - The stop builtin: /stop all and stop_session (oh-my-openagent#14390, senpi#7084)

### What changed

- `packages/coding-agent/src/core/extensions/builtin/stop/index.ts` (new): registers `/stop all` (a person; ends a turn in flight first) and the search-exposed `stop_session` tool (the model). Both call `ctx.stopSession()` and print what each owner stopped, then what could not be stopped and why; an owner is named by its builtin id, its file name, or its folder for an `index` entry file.
- `packages/coding-agent/src/core/extensions/builtin/index.ts`: registers the `stop` builtin.
- `packages/coding-agent/src/core/extensions/builtin/command-names.ts`: reserves the `stop` command name.
- `packages/coding-agent/src/core/extensions/builtin/moved-path-guard/tool-classes.ts`: classifies `stop_session` (it names no path).

### Why

A user who said "do this, then stop" had to know `/goal clear`, `kill_bash` per watch and `/tasks`; one command and one tool now stop everything a session owns.

### Why an extension could not handle it

This is a builtin extension: it adds a command and a tool through the public API and changes no core path.

### Expected merge conflict zones

- LOW: the import block and `builtinExtensions` array in `builtin/index.ts`; the name list in `command-names.ts`; the tool class table in `tool-classes.ts`.

## 2026-11-23 - Job widget state goes to the new subscriber only (senpi#4669)

### What changed
- `packages/coding-agent/src/core/extensions/builtin/job-widgets/extension.ts` answers a new RPC subscriber through the subscription's reply with the current `job_widget_state`, instead of republishing to every subscriber.
- `packages/coding-agent/src/core/extensions/builtin/job-widgets/session-host.ts` drops `resendJobWidgetState`, which only that republish used.

### Why
- A republish reached clients that already had the state and every in-process listener; a client that just attached needs it for itself.

### Why an extension could not handle it
- This is the builtin's own resend path.

### Expected merge conflict zones
- The job-widgets `session_start` subscription wiring.

## 2026-11-22 - A text-only model is told about look_at, and tool-result images are described for it (senpi#7260)

### What changed

- `packages/coding-agent/src/core/extensions/builtin/look-at/index.ts`: two handlers. Both act only while `look_at` is an active tool, the model has no image input and `images.blockImages` is off. The `tool_result` handler is registered only while `look_at` is active and the model has no image input, re-checked at `session_start`, `model_select` and after `/look-at`: every registered `tool_result` handler adds a PostToolUse `tool_hook_status` start and end to each tool call's event stream, even when it returns at once, so a session that cannot use the description keeps the event stream it had before.
  - `context_with_system`, registered with `mutatesMessages: false`: replaces the images in user and tool-result messages with placeholders that name `look_at`, through `downgradeUnsupportedImages` in `packages/ai`. Only the request changes; the transcript keeps the images.
  - `tool_result`: describes up to three images of a tool result through `runLookAt` (the same model chain, credentials, 10 MiB per-image limit, resize, 4096-token output cap and 120 s request deadline as the tool, aborted with the turn) and returns the content with each described image replaced by one text block, `[Image described by <provider/model> because this model cannot see images. For another question about it, call look_at with the file path.]` followed by the description. A call another tool made (`parentToolCallId`) is left alone. A failed description leaves its image in place, shows one warning, and never changes `isError`.
- `packages/coding-agent/src/core/extensions/builtin/look-at/image-placeholder.ts` (new): the per-message replacement. A replaced message keeps its session entry identity (`inheritSessionContextEntryId`), like the compaction stages that derive messages.
- `packages/coding-agent/src/core/extensions/builtin/look-at/tool-result-images.ts` (new): the per-result description and its three-image bound.
- `packages/coding-agent/src/core/extensions/builtin/look-at/prompts.ts`: the goal sent to the vision model for such an image and the label of the description block.
- `packages/coding-agent/test/suite/regressions/7233-non-vision-image-description.test.ts` (new), `packages/coding-agent/test/suite/look-at-image-placeholder.test.ts` (new).

### Why

- senpi#7233. In a multi-harness build comparison two runs on a text-only model read a screenshot of their own product and got only the placeholder. One guessed `look_at` and used it 12 times. The other never found it, checked the screenshot by pixel statistics and shipped a broken render.
- The description replaces the image in the stored tool result, so it is requested once and the bytes are not kept in the transcript. After a switch to a model with image input, an earlier described result stays a description; reading the file again shows the pixels. An image that was not described stays in the transcript and such a model sees it.
- With no image-capable model available `look_at` is not active (unchanged), so nothing is described and the placeholder names no tool.

### Why an extension could not handle it

- It is one. Both handlers use existing extension events, and nothing under `core/` outside this builtin changed.

### Expected merge conflict zones

- NONE upstream: look-at is fork-only. The placeholder handler depends on `downgradeUnsupportedImages` staying exported from `packages/ai/src/api/transform-messages.ts` (tracked in `packages/ai/src/api/changes.md`).

## 2026-11-12 - The schedule runner awaits the boot instant (senpi#3152)

### What changed

- `packages/coding-agent/src/core/extensions/builtin/schedule/runner-lease.ts`: the runner lease, the delivery lock and the orphaned-delivery check await `processBootAtMs()`, which is async now; the lease resolves it before its write.

### Why

- The boot instant is read asynchronously (senpi#3152).

### Why an extension could not handle it

- The builtin schedule extension owns these leases.

### Expected merge conflict zones

- LOW: `runner-lease.ts`.

## 2026-11-19 - A regression test pins the over-budget sentence first for an older hand's result with no text part (senpi#7062)

### What changed

- `packages/coding-agent/test/headless/hand-page-budget.test.ts`: a new case where an older hand (no `details.resultText`) leaves its show_html_page result with only an image part. The over-budget page must come back as `[text, image]` with the over-budget sentence first and `imagesInlined: false`. Test only; no source change.

### Why

- senpi#6939 asked for this test. The behaviour itself already landed on main with senpi#6938 (`applied` in `html-render/hand-page-budget.ts`), so senpi#6943's code change was superseded; this keeps its test.

### Why an extension could not handle it

- It tests the brain-side page budget, which is this builtin's own code.

### Expected merge conflict zones

- LOW: the end of the senpi#6921 describe block in `test/headless/hand-page-budget.test.ts`.

## 2026-11-18 - An older hand's page text is still replaced when its page goes over budget (senpi#6938)

### What changed

- `packages/coding-agent/src/extensions/html-render/hand-page-budget.ts`: when a hand's show_html_page result carries no `details.resultText` (a hand on a release from before senpi#6934), the over-budget downgrade replaces the first text part that names the page's saved copy, else the first text part. The `resultText` rule still decides when the marker is present.

### Why

- senpi#6937. Without the marker nothing was replaced, so the tool's own "Local images were inlined." stayed next to `imagesInlined: false` for every older hand.

### Why an extension could not handle it

- The brain-side page budget is this builtin's own code.

### Expected merge conflict zones

- LOW: `applied` and the new `olderHandOwnText` in `html-render/hand-page-budget.ts`.

## 2026-11-19 - A hand page's own text is found by the resultText show_html_page emits (senpi#6936)

### What changed

- `packages/coding-agent/src/extensions/html-render/tool.ts`: `ShowHtmlPageDetails.resultText` carries the exact text part of the result. `writeHtmlPage` always sets it. The session's over-budget rewrite (`handHtmlPage`) rewrites it the same way as the text part, so it stays equal to that part. A routed host result may omit it, but a non-string value is not accepted as page details.
- `packages/coding-agent/src/extensions/html-render/hand-page-budget.ts`: the brain-side over-budget downgrade replaces only the text part equal to `details.resultText` and leaves every other part. When no part equals it, nothing is replaced and the over-budget sentence is appended as its own part. A hand result with no `resultText` (a hand on an older version) keeps the first-text-part rule, so its "Local images were inlined." text is still replaced. The downgraded details carry the sentence as their `resultText`.

### Why

- senpi#6934. Matching by position (senpi#6933's first text part) replaced a note that a hand-side `tool_result` handler put in front of the page text. Matching by path (senpi#6931) missed a page text that a handler had rewritten. Either way, a stale "Local images were inlined." could stay next to `imagesInlined: false`.

### Why an extension could not handle it

- show_html_page and the brain-side page budget are this builtin's own code.

### Expected merge conflict zones

- LOW: `ShowHtmlPageDetails`, the end of `writeHtmlPage`, the over-budget `details` in `handHtmlPage` and `isShowHtmlPageDetails` in `html-render/tool.ts`; `applied` and `overBudget` in `html-render/hand-page-budget.ts`.

## 2026-11-19 - The hand link's page ledger empties when a run ends; the page text is found structurally (senpi#6933)

### What changed

- `packages/coding-agent/src/extensions/html-render/hand-page-budget.ts`:
  - `withHandPageBudget` takes the brain session's agent and empties its ledger of pages it let through on `agent_end`, as the extension's own ledger is emptied. Its new `close()` unsubscribes and closes the wrapped hand link; the hand selection keeps and closes the wrapper, so no listener outlives its link.
  - An over-budget page replaces the result's first text part, the one text part show_html_page emits, instead of the part that names the saved copy.

### Why

- senpi#6932. Pages an aborted run reserved kept using the budget for the rest of the hand link's life. A page text that a hand-side handler rewrote stayed next to the over-budget sentence and could still claim "Local images were inlined.".

### Why an extension could not handle it

- The brain-side page budget is this builtin's own code.

### Expected merge conflict zones

- LOW: `withHandPageBudget` and `applied` in `html-render/hand-page-budget.ts`; `install` in `modes/headless/hand-selection.ts`.

## 2026-11-18 - show_html_page on a hand: an over-budget page keeps the hand's additions (senpi#6931)

### What changed

- `packages/coding-agent/src/extensions/html-render/hand-page-budget.ts`: `withHandPageBudget` no longer replaces the whole content of an over-budget page's result. Only the page's own text part (the one naming its saved copy, `details.path`) becomes the over-budget sentence; every part a hand-side `tool_result` handler added stays in place, and a result whose page text is gone gets the sentence first. The downgrade is still decided once per call and is now applied to each copy's own content (`tool_execution_end`, the message events, the returned message).

### Why

- senpi#6928 L1. The brain-side downgrade dropped what a hand's `tool_result` handlers added, while a session running the tool itself keeps that output. (L2, the pending-page ledger owned by its session instead of the host, already landed with senpi#6925.)

### Why an extension could not handle it

- The brain-side page budget is this builtin's own code.

### Expected merge conflict zones

- LOW: `html-render/hand-page-budget.ts` (`budgeted`, `overBudget`).

## 2026-11-18 - show_html_page on a hand: the brain's page budget and prompt surface (senpi#6925)

### What changed

- `packages/coding-agent/src/extensions/html-render/handed-pages.ts` (new): the session page-budget accounting (`reserveHandedPage` over a `PendingHandedPages` ledger) and the result text (`handedPageText`, `overSessionBudgetText`) move here from `tool.ts`, together with the per-page and per-session limits.
- `packages/coding-agent/src/extensions/html-render/hand-page-budget.ts` (new): `withHandPageBudget` wraps a brain's ToolHost for a hand, with its own pending-page ledger. It applies the brain session's page budget to each page the hand hands back, and hands an over-budget page as written, consistently in its `tool_execution_end`, its message events and the returned message.
- `packages/coding-agent/src/extensions/html-render/tool.ts`: reads the prompt surface from `ctx.promptSurface` (on a hand, the brain session's), and uses `handed-pages.ts` for the limits, the budget reservation and the result text.
- `packages/coding-agent/src/extensions/html-render/index.ts`: imports `PendingHandedPages` from `handed-pages.ts`.

### Why

- senpi#6921. A hand cannot see the brain's transcript, so its pages skipped the session budget. Its result text came from the hand's own environment, so a desktop session heard "not displayed" for a page it rendered.

### Why an extension could not handle it

- `show_html_page` is this builtin's own code, and builtins are never forwarded between brain and hand.

### Expected merge conflict zones

- LOW: `html-render/tool.ts` (`hostRendersPage`, the end of `execute`); the two new files.

## 2026-11-17 - show_html_page runs on a hand (senpi#6920)

### What changed

- `packages/coding-agent/src/core/extensions/builtin/html-render/tool.ts`: on a runtime without a session (a hand in a brain/hand split), `show_html_page` no longer reads loop-side context members. The page is held to `MAX_HANDED_PAGE_CHARACTERS` alone, because the transcript it joins is the brain's, and the prompt surface comes from the environment.

### Why

- senpi#6919. Every `show_html_page` call on a real `--hand` failed with "getSystemPromptOptions is loop-side and not bound". Once a hand reported its calls as model-issued, the call would also have failed on the missing `ctx.sessionManager`.

### Why an extension could not handle it

- `show_html_page` is this builtin's own code.

### Expected merge conflict zones

- LOW: `hostRendersPage` and the `inTranscript` line of `execute` in `html-render/tool.ts`.

## 2026-11-17 - show_html_page: images are read only from loading contexts, and only model-issued calls hold page budget (senpi#6917)

### What changed

- `packages/coding-agent/src/core/extensions/builtin/html-render/image-references.ts` (new): `findLocalImages` moved here from `images.ts` and now tokenizes the page the way HTML does. `<!-->` and `<!--->` end a comment at once. A quote starts an attribute value only right after `=`. A tag the page never closes is dropped. A path counts as loaded only in `src`, `srcset`, `poster`, `href`/`xlink:href`, `data` and `background` attributes, in `url()` inside a `style` attribute or a `<style>` body, and as a quoted path in a `<script>` body or an `on*` handler. Other attributes, `<xmp>`/`<noscript>`/`<iframe>`/`<noembed>`/`<noframes>` bodies and CDATA sections only show a path.
- `packages/coding-agent/src/core/extensions/builtin/html-render/images.ts`: imports `findLocalImages` and `IMAGE_MIME_TYPES` from `image-references.ts` and keeps the reading and inlining.
- `packages/coding-agent/src/core/extensions/builtin/html-render/tool.ts`: the session's page budget is reserved and counted only when `ctx.issuedByModel` is true. That covers agent-loop calls and Cursor exec-frame calls. Calls from `ctx.executeTool()` and `pi.executeTool()` (`codemode-<uuid>`) no longer keep a reservation.
- `image-references.ts` also reads only the first of a tag's repeated attribute names, as a browser does.

### Why

- senpi#6915 (review LOWs L4-L7 of senpi#6912), and the queue review of senpi#6917 (M1, L1, L2). A Cursor exec-frame call runs while its issuing message is still streaming, so a lookup in saved messages missed it, and the page skipped the session budget although its result joins the transcript. An empty comment hid the next image. An apostrophe in an unquoted value swallowed the rest of the page. A path only shown in `alt`, `title`, `<xmp>`, `<noscript>` or CDATA refused the whole page. Calls from `pi.executeTool()` held budget until the session shut down.

### Why an extension could not handle it

- `show_html_page` and its image inliner are this builtin's own code.

### Expected merge conflict zones

- LOW: `html-render/image-references.ts` (new), the imports of `html-render/images.ts`, and `issuedByModel`/`execute` in `html-render/tool.ts`.

## 2026-10-30 - Remove unconditional host HTML registration (#5045)

### What changed

- `packages/coding-agent/src/core/extensions/builtin/index.ts` no longer imports or registers `html-render`.
- Its file-producing implementation now belongs to the standalone host's `src/extensions/html-render/`; the single-tool registration wrapper was removed.

### Why

- Host tools attach through the SDK rather than being unconditional engine builtins.

### Why an extension could not handle it

- Removing the unconditional catalog entry requires changing the builtin composition root.

### Expected merge conflict zones

- Import and registration entries in `packages/coding-agent/src/core/extensions/builtin/index.ts`.

## 2026-11-17 - createShowHtmlPageTool requires its pending ledger (senpi#6930)

### What changed

- `packages/coding-agent/src/core/extensions/builtin/html-render/tool.ts`: `createShowHtmlPageTool(pending)` no longer defaults `pending` to a new map; every caller passes its ledger.

### Why

- The default was used only by tests. A caller that omitted it would get a ledger nothing clears on `agent_end` or `session_shutdown` (senpi#6927).

### Why an extension could not handle it

- This is the builtin's own tool factory.

### Expected merge conflict zones

- LOW: the `createShowHtmlPageTool` signature in `html-render/tool.ts`.

## 2026-11-17 - show_html_page keeps its pending handed-page ledger per session and clears it when a run ends (senpi#6926)

### What changed

- `packages/coding-agent/src/core/extensions/builtin/html-render/tool.ts`: the module-level `handedNotYetRecorded` map is gone. `createShowHtmlPageTool(pending)` replaces the module-level `showHtmlPageTool` and takes the ledger of handed but not yet recorded pages, keyed by tool call id. `forgetHandedPages` (senpi#6912) is removed with the map; calls another tool makes through `ctx.executeTool()` still neither spend nor hold the budget.
- `packages/coding-agent/src/core/extensions/builtin/html-render/index.ts`: each extension load creates its own ledger, registers the tool with it, and clears it on `agent_end` and `session_shutdown`.

### Why

- The module-level map never dropped a session's key, and a pending entry was pruned only by that session's next `show_html_page` call, so a long-lived multi-session host kept one small map per session until exit (senpi#6924).

### Why an extension could not handle it

- This is the builtin's own tool and its own lifecycle handlers.

### Expected merge conflict zones

- LOW: `inlinedPageCharacters` and the `createShowHtmlPageTool` wrapper in `html-render/tool.ts`; `html-render/index.ts`.

## 2026-11-17 - show_html_page: nested calls hold no page budget, and images a script loads are inlined again (senpi#6912)

### What changed

- `packages/coding-agent/src/core/extensions/builtin/html-render/tool.ts`: a call made through `ctx.executeTool()` (id `<parent>/<n>`) is held to `MAX_HANDED_PAGE_CHARACTERS` only. It neither reads nor reserves the session's `MAX_HANDED_PAGES_CHARACTERS` budget, because nested results never enter the transcript. A session's reservation map is dropped once its last reservation is recorded, and `forgetHandedPages` drops it on shutdown. The comment now states that only image-inlined pages count toward the session budget.
- `packages/coding-agent/src/core/extensions/builtin/html-render/index.ts`: calls `forgetHandedPages` on `session_shutdown`.
- `packages/coding-agent/src/core/extensions/builtin/html-render/images.ts`: `findLocalImages` takes a quoted path or `url()` as loaded when it sits inside a tag or a `<script>`/`<style>` body (`loadingSpans`). This replaces the attribute-name rule, so script data such as `{ src: "/abs/x.png" }` or a path array is inlined again. Text, `<code>`/`<pre>` samples, escaped tags, `<title>`/`<textarea>` bodies and comments are never read.

### Why

- senpi#6910. Nested calls kept a reservation for the rest of the process and starved the session's later pages. The rule from senpi#6908 left images a script loads uninlined and unreported, so they broke silently for a viewer on another machine.

### Why an extension could not handle it

- `show_html_page` and its image inliner are this builtin's own code.

### Expected merge conflict zones

- LOW: `execute` and the reservation helpers in `html-render/tool.ts`; `findLocalImages` in `html-render/images.ts`.

## 2026-11-17 - show_html_page bounds a session's handed pages and inlines only loaded images (senpi#6908)

### What changed

- `packages/coding-agent/src/core/extensions/builtin/html-render/tool.ts`: a page's images are inlined into `details.html` only while the session's inlined pages together, counted from `ctx.sessionManager.getEntries()` plus concurrent calls not yet recorded, stay within `MAX_HANDED_PAGES_CHARACTERS` (6 Mi), besides the per-page `MAX_HANDED_PAGE_CHARACTERS`. Past it the page is handed as written with `imagesInlined: false`, and the result says so.
- `packages/coding-agent/src/core/extensions/builtin/html-render/images.ts`: `inlineLocalImages` only finds paths the page loads (an unquoted `url()`, or a quoted value after `src=`, `srcset=`, `poster=`, `href=` or `url(`); a path only mentioned in text or code is never read and stays as written.

### Why

- `get_messages`, `get_tree` and `agent_end` carry every handed page in one RPC record, so about eight image-heavy pages could pass `MAX_RPC_LINE_CHARACTERS` and drop the attach connection (senpi#6907). A mentioned-only path was replaced with a base64 blob, and a mentioned file over 10 MiB refused the whole page.

### Why an extension could not handle it

- `show_html_page` and its image inliner are this builtin's own code.

### Expected merge conflict zones

- LOW: the handed-page constants and `execute` in `html-render/tool.ts`; `findLocalImages` and the end of `inlineLocalImages` in `html-render/images.ts`.

## 2026-11-17 - show_html_page hands the host a page with its local images inlined (senpi#6899)

### What changed

- `packages/coding-agent/src/core/extensions/builtin/html-render/tool.ts`: `details.html` is the page with its absolute-path local images (`<img src>` and CSS `url()`) inlined as `data:` URIs by `inlineLocalImages`, not the page as written, while that page fits `MAX_HANDED_PAGE_CHARACTERS` (2 Mi characters, well under the 16 Mi RPC line limit with room for JSON escaping and the other fields). A larger page is handed as written, `details.imagesInlined` is false, and the result says a viewer on another machine will not see its images. A page loading a local image that cannot be read is refused with `HtmlRenderImagesNotFoundError` and nothing is written; the `missingImages` details field is removed.
- `packages/coding-agent/src/core/extensions/builtin/html-render/images.ts`: `missing` lists only paths the page loads as images (an unquoted `url()`, or a quoted value after `src=`, `srcset=`, `poster=`, `href=` or `url(`); a path only named in text or code stays as written and is no error. The doc comment now says unreadable paths are returned, not thrown.

### Why

- A host publishes `details.html`. For a session on another machine the viewer got raw paths on the producing machine, which it cannot read and the page sandbox blocks, so those images stayed blank. A page with a broken image was also reported as shown although the desktop refuses to publish it.

### Why an extension could not handle it

- `show_html_page` is this builtin's own tool; its result details are defined here.

### Expected merge conflict zones

- LOW: the `execute` body and `ShowHtmlPageDetails` in `html-render/tool.ts`; `findLocalImages` and the end of `inlineLocalImages` in `html-render/images.ts`.

## 2026-11-16 - `credential-proxy` builtin (senpi#6828)

### What changed

- `packages/coding-agent/src/core/extensions/builtin/credential-proxy/index.ts`: activates the proxy at `session_start` from the global `credentialProxy` setting, reports problems as warnings and a start failure as an error (credentials stay withheld), and releases it at `session_shutdown`.
- `packages/coding-agent/src/core/extensions/builtin/index.ts`: registers it right after `kill-guard`, before any tool-registering builtin.
- `packages/coding-agent/src/core/extensions/builtin/hooks/command-runner.ts`: hook commands take their passthrough values from `withCredentialProxy(process.env)`, so a hook that passes a declared variable through gets the placeholder and can use its `baseUrlEnv` route (review L2). A hook that exits without reading its JSON input no longer raises an unhandled `EPIPE` from the stdin write; any other stdin write error is appended to the hook's stderr.

### Why

- senpi#6820.

### Why an extension could not handle it

- It is an extension; the registration line is the only edit to a shared file.

### Expected merge conflict zones

- LOW: one import and one array entry next to `kill-guard`.

## 2026-11-15 - A held Stop with no leaf keys its stop state by the session captured at turn end (senpi#6794)

### What changed

- `packages/coding-agent/src/core/extensions/builtin/hooks/stop-adapter.ts`: `createStopTurnTracker().turnKey(ctx, sessionId)` falls back to the given session id when there is no leaf; `StopTurn`'s doc says when each part is read.
- `packages/coding-agent/src/core/extensions/builtin/hooks/stop-lifecycle.ts`: `dispatchStop` passes the session id the Stop captured at `agent_end`.

### Why

- #6795 review L1: on a hand the no-leaf fallback read the session id after the loop-hook call ended, where it throws, so the stop state was lost.

### Why an extension could not handle it

- The Stop lifecycle is the hooks builtin's own state.

### Expected merge conflict zones

- LOW: `createStopTurnTracker` and the `applyStopHookResult` call in `dispatchStop`.

## 2026-11-15 - A held Stop reads its turn key when it dispatches again (senpi#6794)

### What changed

- `packages/coding-agent/src/core/extensions/builtin/hooks/stop-lifecycle.ts`: `dispatchStop` reads the turn key (`turnTracker.turnKey(ctx)`) after the hook ran, as before #6751; a held Stop keeps only the session id it read at `agent_end` (`PendingStop.sessionId`, which replaces `turn`).

### Why

- senpi#6794: #6751 read the key at `agent_end`, so a Stop held for background work in a local session keyed its stop state and reentry count to the turn's end instead of the leaf when it dispatched. On a hand the held Stop dispatches in its call's own async context, where the carried leaf stays readable, so it still works there.

### Why an extension could not handle it

- The Stop lifecycle is the hooks builtin's own state.

### Expected merge conflict zones

- LOW: `PendingStop`, `dispatchStop` and the `agent_end` handler in `stop-lifecycle.ts`.

## 2026-11-15 - A Stop held for background work reports its own turn, from its own context (senpi#5898)

### What changed

- `packages/coding-agent/src/core/extensions/builtin/hooks/stop-lifecycle.ts`: an `agent_end` reads the ended turn (`StopTurn`: session id and turn key) and an `AsyncLocalStorage.snapshot()` when it builds the Stop. A held Stop runs inside that snapshot, so its writes go where the turn's own would, and with no signal: the drain dispatches only when the session is quiet, where a local session's `ctx.signal` is undefined.
- `packages/coding-agent/src/core/extensions/builtin/hooks/stop-adapter.ts`: `applyStopHookResult` takes the `StopTurn` instead of a turn key, so it no longer reads the session id when the result arrives. The output-record and unsupported-field diagnostics moved unchanged to `packages/coding-agent/src/core/extensions/builtin/hooks/stop-output.ts` (the file was over the size ceiling).

### Why

- On a hand (senpi#5898) a held Stop runs after the loop-hook call that held it has ended: the drain fires from whatever work cleared the wake source, and the call's identity and signal are gone by then. Locally nothing changes: the turn key and session id are the same values read earlier, and an idle session's signal is undefined.

### Why an extension could not handle it

- The Stop lifecycle is the hooks builtin's own state.

### Expected merge conflict zones

- LOW: `PendingStop`, `dispatchStop` and the `agent_end` handler in `stop-lifecycle.ts`; the `applyStopHookResult` signature.

## 2026-11-10 - show_html_page says what the host did with the page (senpi#6273)

### What changed

- `packages/coding-agent/src/core/extensions/builtin/html-render/tool.ts`: the result text depends on the session's prompt surface (`ctx.getSystemPromptOptions().surface`, else `SENPI_PROMPT_SURFACE`). On `app`, the surface the OmO desktop opens every session it renders with, it says the page was shown to the reader inline above the reply and where the copy is saved. On every other surface (terminal, chat, none named) it says the page was written to the path and not displayed in this interface. The "Open it in the desktop to see it rendered with your theme" sentence is gone. The description says the same: inline in the OmO desktop thread, elsewhere only saved to a file, and the result says which.

### Why

- In a desktop thread the page renders inline, but the result told the model to open the file in the desktop, so the model reported that the page was not shown. The result stays in the thread, so later turns sometimes refused to call the tool at all (senpi#6273).

### Why an extension could not handle it

- `show_html_page` is this builtin's own tool; its result text is defined here. The host signal is the existing `promptSurface`, no new capability.

### Expected merge conflict zones

- LOW: the result `text` and the end of the description in `html-render/tool.ts`.

## 2026-11-10 - Recommended Fable slot is Fable 5.2 (senpi#3893)

### What changed

- `packages/coding-agent/src/core/extensions/builtin/recommended-models/index.ts`: the Fable slot of `RECOMMENDED_DEFAULT_MODELS` is `claude-fable-5-2` at `xhigh` on the same Claude lanes. The launch-flag lookup is removed.

### Why

- Fable 5.2 is the released Fable model.

### Why an extension could not handle it

- This is the builtin's own shipped list.

### Expected merge conflict zones

- LOW: the Fable row of `RECOMMENDED_DEFAULT_MODELS`.

## 2026-11-09 - vertex-garden per-model thinking toggles (senpi#6270)

### What changed

- `packages/coding-agent/src/core/extensions/builtin/vertex-model-garden/models.ts`: each garden model declares `thinkingFormat: "chat-template"` with its own flag (GLM 5.2 `enable_thinking`, DeepSeek V4.1 Flash `thinking`), a two-level `thinkingLevelMap` (off, medium), and its live-verified Vertex default (GLM `medium`, DeepSeek `off`).

### Why

- Live probes against the global OpenAPI endpoint (2026-11-09) showed the endpoint toggles thinking per model through `chat_template_kwargs` and silently ignores a wrong flag name, so the previous "accepts no thinking parameters" registration hid a control both models support and risked sending one model's flag to the other.

### Why an extension could not handle it

- It is the extension's own model registration; only the default-level declaration needed the `types.ts` companion entry above.

### Expected merge conflict zones

- LOW: the `garden()` helper and the two model entries; the `NO_THINKING_CONTROLS` block is replaced outright.

## 2026-11-08 - terminal_background_age event (senpi#6201)

### What changed

- `packages/coding-agent/src/core/extensions/builtin/monitor-state-event.ts`: `TERMINAL_BACKGROUND_AGE_EVENT` (`terminal_background_age`) and its payload `TerminalBackgroundAgeEvent` (`kind` running|reaped|reap_failed, `id`, `description`, `command?`, `startedAtMs`, `ageMs`, `ageMinutes`, `autoReapMinutes`, `reason?`, `stop`).

### Why

- RPC drivers need a typed event they can act on when a background session runs long (senpi#6201).

### Why an extension could not handle it

- The event name and payload are the shared cross-extension seam, like the other terminal events in this file.

### Expected merge conflict zones

- LOW: the constant block at the top of `monitor-state-event.ts`.

## 2026-11-08 - ask-user refuses escape residue in question text once (oh-my-openagent#12797)

### What changed

- `packages/coding-agent/src/core/extensions/builtin/ask-user/escape-residue.ts` (new): `findEscapeResidue` finds `\uXXXX` escapes left in question, header and option text, both literal ones and ones whose backslash was dropped (`ub0b4`), with guards against hex-like ids and quoted code (fenced blocks, double-backtick and single-backtick spans are blanked before the check); `AskUserEscapeResidueError` is the typed tool error. `EscapeResidueRetry` with `refuseEscapeResidue` and `endEscapeResidueTurn` scopes the one refusal to assistant turns.
- `packages/coding-agent/src/core/extensions/builtin/ask-user/tool.ts`: before a card opens, a call whose text holds escape residue is refused with `AskUserEscapeResidueError`, which asks the model to re-call with raw UTF-8 text. Every residue call in one turn is refused, since parallel calls of one assistant message run in that turn; residue calls in a later turn open as written and the user gets a warning notice. Any call made while the retry is open uses it up, so after a clean re-call the next residue set is refused once again. `AskUserState.escapeResidue` carries the bound.
- `packages/coding-agent/src/core/extensions/builtin/ask-user/extension.ts`, `packages/coding-agent/src/core/extensions/builtin/ask-user/resume.ts`: the new state starts fresh and resets on `session_start` and `agent_end`; `turn_end` closes a refusal turn and opens the retry.

### Why

- Models sometimes write non-ASCII tool-call text as `\uXXXX` escapes and drop the backslash, so a Korean card showed `ub0b4 Tailscale 쓰기` for `내 Tailscale 쓰기` (oh-my-openagent#12797). The JSON is valid, so parsing cannot catch it; only the text can.
- A per-call flag let one of two parallel residue calls open unrefused and then refused its re-call; a turn-scoped bound refuses each set once and never refuses a re-call.

### Why an extension could not handle it

- The check belongs to the ask-user builtin's own argument handling; it is a fork-only builtin, not an upstream path.

### Expected merge conflict zones

- LOW: `AskUserState` and the `execute` path just before `startQuestion` in `tool.ts`; the `turn_end` and `agent_end` handlers in `extension.ts`.

## 2026-10-30 - ChatGPT account route and plan states (part of senpi#5003)

### What changed

- `packages/coding-agent/src/core/extensions/builtin/gpt-account.ts`: renders registration route, disabled plan permission and signed-out states, with a ChatGPT Settings > Usage link.

### Why

- The account command must explain when ChatGPT plan usage is unavailable.

### Why an extension could not handle it

- This is the existing account extension.

### Expected merge conflict zones

- The account-list renderer.

## 2026-11-03 - Dangling ask-user questions restore on startup opens (senpi#5700, fixes #4764)

### What changed

- `packages/coding-agent/src/core/extensions/builtin/ask-user/resume.ts`: `resumeDanglingQuestion` now also runs when the `session_start` reason is `startup`. A restarted CLI opening an existing session file arrives with that reason (the initial runtime passes no explicit event), so the dangling question is restored exactly like on the `switch_session` resume path. Diagnostic sizes-only startup still restores nothing.
- `packages/coding-agent/src/core/extensions/builtin/ask-user/resume.ts`: a `startup` restore runs only when `ctx.hasUI` is true. A headless startup (print mode, `-p` / `--mode json`) has no question UI, so restoring there would settle the question as `orphaned-after-restart`, start an unasked model turn, and write the `ask-user:resumed` marker so a later interactive open could never re-ask it; headless startup now restores nothing and writes no marker. The sizes-only early return also holds on `resume`. CLI `--fork <file>` also arrives as `startup` with copied branch entries, so a fork re-presents the source's dangling question, unlike runtime `/fork` (reason `fork`, excluded); the event carries no signal telling a forked startup from a plain restart, so this divergence is documented, not filtered.
- `packages/coding-agent/test/suite/ask-user-resume.test.ts` (new cases): a dangling question is re-presented once on `startup` (and not twice on a second start); sizes-only startup and sizes-only resume restore nothing; headless (no-UI) startup restores nothing and writes no marker.

### Why

- After a crash, the path a user most often takes is a restarted CLI with `--session <file>`, but only the running-client `switch_session` path restored the dangling question; the restarted CLI left the call unanswered until the next request gave it the interrupted-call placeholder. A fresh session has no branch entries, so including `startup` restores nothing there.

### Why an extension could not handle it

- The reason filter lives in the builtin ask-user extension itself; an external extension cannot change which `session_start` reasons the builtin restores on.

### Expected merge conflict zones

- LOW: the reason and `hasUI` guards in `resumeDanglingQuestion` and the ask-user resume test cases.

## 2026-10-30 - Keep SIWC ID-token hints out of account notices (senpi#5046)

### What changed

- `packages/coding-agent/src/core/extensions/builtin/oauth-login-interaction.ts` removes ID-token hints from printable authorization URLs while sending the original hinted URL to the TUI browser launcher.

### Why

- `packages/coding-agent/src/core/extensions/builtin/oauth-login-interaction.ts` sends notices to terminal and RPC consumers that may retain their text.

### Why an extension could not handle it

- `packages/coding-agent/src/core/extensions/builtin/oauth-login-interaction.ts` is the shared account-login relay used by those extensions.

### Expected merge conflict zones

- `packages/coding-agent/src/core/extensions/builtin/oauth-login-interaction.ts`: auth_url relay.

## 2026-11-02 - Shell tool hooks refuse calls on a runtime without a session (senpi#5483)

### What changed

- `packages/coding-agent/src/core/extensions/builtin/hooks/index.ts`: on a runtime without a session, the `tool_call` handler refuses the call when any PreToolUse or PostToolUse hook is configured and passes it through when none is; the `tool_result` handler does nothing there. Sessions are unchanged.

### Why

- Tool hooks get the session's ID in their input, which a hand does not have; running the tool past configured hooks would skip them. Forwarding them to the session's process is the two-sided forwarding change.

### Why an extension could not handle it

- This is the builtin hooks extension itself.

### Expected merge conflict zones

- LOW: the top of the `tool_call` and `tool_result` handlers.

## 2026-10-27 - look_at authenticates as the session's account (senpi#3924)

### What changed

- `packages/coding-agent/src/core/extensions/builtin/look-at/runner.ts`: `getApiKeyAndHeaders` receives the session id.

### Why

- A pooled provider's flat entry is not an account. For a provider-managed pool it is the `<provider>-managed` sentinel with `expires: 0`, so a request that resolved it without a slot sent the sentinel to the token endpoint: every compaction on a pooled `chatgpt-subscription` failed with a 401 while the session's own turns, leased on the pinned slot, kept working.

### Why an extension could not handle it

- The builtin is the caller.

### Expected merge conflict zones

- LOW: the `getApiKeyAndHeaders` call.

## 2026-11-01 - service-tier shares the -fast pairing rule with the fallback controller (senpi#5312)

### What changed

- `packages/coding-agent/src/core/extensions/builtin/service-tier.ts`: `findBaseModel` / `findFastModel` and the compatibility check move to `core/fast-model-pair.ts` and are imported; behavior is unchanged.

### Why

- The fallback controller needs the same pairing to let a `-fast`-keyed chain govern the base model the extension swapped in; one definition keeps the two from drifting.

### Why an extension could not handle it

- The controller is core; the rule had to live in a module both sides import.

### Expected merge conflict zones

- LOW: the import block and the removed helper block near the top of `service-tier.ts`.

## 2026-10-30 - Fallback display comment follows first-party bare expansion (senpi#5050)

### What changed

- `packages/coding-agent/src/core/extensions/builtin/model-fallback/settings.ts`: the `displayLookup` comment now says a bare default expands across the vendor's first-party providers. No behavior change.

### Why

- The comment described the removed every-provider expansion.

### Why an extension could not handle it

- Comment-only edit to an existing builtin extension.

### Expected merge conflict zones

- LOW: the `displayLookup` doc comment.

## 2026-10-30 - First-class private secret input (senpi#5108)

### What changed

- Covered files: `packages/coding-agent/src/core/extensions/builtin/oauth-login-interaction.ts`.
- The built-in OAuth interaction maps typed secret prompts to guarded input only on capable host contexts, preserving legacy calls on older hosts.

### Why

- Extension input previously exposed credentials through ordinary dialogs and RPC answer paths.

### Why an extension could not handle it

- Connection authorization, transport publication, host lifecycle and terminal focus are owned by the engine.

### Expected merge conflict zones

- MEDIUM: extension UI contracts, RPC binding/worker dispatch and interactive dialog lifecycle.

## 2026-10-29 - Job widgets: review follow-ups to P1, P3 and P4

### What changed

- `packages/coding-agent/src/core/extensions/builtin/job-widgets/tui-widget.ts`: a new `JobWidgetArea` treats a job already `done` in the first state it receives as expired, so a reload (or a `config-reload`), whose re-bound registry re-sends every finished job it still holds, no longer flashes those widgets back for 10 s; a job that finishes later still lingers. The `+N more` row is cut to the inner width like the job lines (`cutPlain`, now exported from `tui-line.ts`), so no row is wider than a narrow terminal.
- `packages/coding-agent/src/core/extensions/builtin/job-widgets/line-reader.ts`, `runtime.ts`: the reader exposes `progress`, the newest CR segment of the line still in progress (sanitized; a trailing token-shaped run of 16+ characters is held back until the segment completes, since a redactor cannot recognize a token cut mid-write). The pending, fallback and live views use it, redacted by a fresh source redactor (the incomplete line never enters the source's stateful one), as the stage ahead of the last complete line, so a CR progress bar shows its current step instead of the previous one. Rules still match complete lines only.
- `packages/coding-agent/src/core/extensions/builtin/job-widgets/format.ts`: a compacted value picks its decimals after rounding and moves to the next suffix when it rounds to 1000: `99_960` prints `100k` (was `100.0k`), `999_999` prints `1.0M` (was `1000k`), `999_950_000` prints `1.0G`.
- `packages/coding-agent/src/core/extensions/builtin/job-widgets/matcher.ts`: `scanPattern` skips `\Q…\E` quoted text (literal in RE2, up to `\E` or the end), so the groups it names, and the lookaround and backreference checks, agree with RE2: `\Q(?<x>a)\E(?<y>\d)` names only `y`, and a spec reading field `x` is rejected. The RegExp test engine refuses patterns JS reads differently from RE2 (a class opening with `]`, `\Q…\E`), and the leading-`]` class reading is pinned for the scanner and RE2.
- `NOTICE.md`: an oh-my-pi `9df0457b31` entry for the job-widgets port with the MIT block, like the TTSR and todo ports.
- `packages/coding-agent/src/core/extensions/builtin/job-widgets/session-host.ts`, `registry.ts`, `request-controller.ts`: a re-bind after a reload applies the re-read `authorAfterMs` and obfuscation (`configure`; the registry hands jobs and its publisher a redactor that calls the current one, so every state sent, author request and new runtime uses it; a reader already running keeps its stateful source redactor so a key block is never split). `onJobWidgetSessionChange` tells hosts when a session's widgets start or stop (a re-bind is neither), and `resendJobWidgetState` re-sends a session's state when some job is shown.
- `packages/coding-agent/src/core/extensions/builtin/job-widgets/key-block-redact.ts`: private-key body lines that carry a per-line prefix (`docker logs -t`, `kubectl logs --timestamps`, a `[pod] ` tag) are held and redacted like bare ones, also when the window cut off the BEGIN line or only the END line carries a marker. A line is read as a prefix plus the base64 token ending it; a run holds consecutive lines whose prefixes have the same shape (digit runs collapsed). A bare run starts on 16+ base64 characters with both cases, so hex hashes are no longer held (or redacted at a window cut); a prefixed run starts only on a full-width (60+) body line, so an ordinary line ending in a token still reaches the view.
- `packages/coding-agent/src/core/extensions/builtin/job-widgets/request-controller.ts`, `request-policy.ts`: when the author has no model, the call gives back the job's request and its hourly slot, and the session asks again after `noModelRetryMs` (30 s) instead of stopping the job for good, so widgets start once a model is selected.
- `packages/coding-agent/src/core/extensions/builtin/job-widgets/tui-line.ts`: the narrow-width order is documented as it runs: the chart goes before the headline label, and once the label is gone the chart comes back if it fits; a table pins the order for a wide headline label.
- `packages/coding-agent/src/core/extensions/builtin/job-widgets/view-build.ts`: a meter's unit that restates the total (`/60`, `/ 60`, `of 60 steps`, `60`, as authors copy a job's `step 24/60`) loses that leading total, so the count shows it once (`24/60`, `24/60 steps`) instead of `24/60 /60`; a real unit stays. Found in a real authored widget for `step i/60` output.
- `packages/coding-agent/src/core/extensions/builtin/job-widgets/extension.ts`: on `senpi:extension-rpc-subscribed` the session's current `job_widget_state` is sent once more, so an RPC client that starts receiving extension events sees the widgets (a frozen `done` one included) without waiting for a change. `model_select` copies the context's property descriptors instead of spreading it, so its guarded getters stay lazy.

### Why

- Review follow-ups on senpi#4681, senpi#4685, senpi#4686 and senpi#4691 (prefixed key bodies reaching the author and view, a model-less session spending its caps and stopping jobs for good, and a narrow-width doc that disagreed with the code): a quiet widget area across reloads, narrow terminals under `PI_TUI_STRICT_RENDER=1`, CR progress bars one step late, `1000k`, settings ignored until a new session, and late RPC clients seeing nothing.

### Why an extension could not handle it

- It is the job-widgets builtin's own code; the only shared piece is the subscribe signal recorded in `core/extensions/changes.md`.

### Expected merge conflict zones

- LOW: `openJobWidgetSession` / `closeJobWidgetSession` in `job-widgets/session-host.ts`, the `session_start` and `model_select` handlers in `job-widgets/extension.ts`.

## 2026-10-29 - Job widgets: live widget lines in the TUI (job widgets P4)

### What changed

- `packages/coding-agent/src/core/extensions/builtin/job-widgets/tui-line.ts` (new): `formatJobWidgetLine` draws one job as one line no wider than the width it gets: id, title, the primary block's label, a spark as 8-level block glyphs (or a meter as `[██████░░░░] 120/250`), then the headline and the spark's last value; a pending job shows `reading output · N lines`, a fallback its latest line, a skipped job nothing. Too wide, it gives way so the numbers go last: it drops the block label, shortens the title to 8 columns, drops the chart (a meter's `120/250` count stays with the numbers), drops the headline's label, then shortens the title further or drops it, narrows the gaps to one space, and only then cuts the line. Colors come from the theme tokens `accent`, `success`, `error` and `muted`; a non-empty `NO_COLOR` draws none (`jobWidgetLineStyle`).
- `packages/coding-agent/src/core/extensions/builtin/job-widgets/tui-widget.ts` (new): `JobWidgetArea`, the widget above the editor (`setWidget("job-widgets")`). It shows while some job is live or pending, or a finished one lingers: at most 3 lines, newest first, then `+N more`; a job stays 10 s after it is first seen done, then leaves, and the area goes away with the last line. It redraws only when what it shows changed (the same component, one `requestRender`), and its only timer is the next linger expiry.
- `packages/coding-agent/src/core/extensions/builtin/job-widgets/extension.ts`: in the TUI (`ctx.mode === "tui"` with a UI), the session's `job_widget_state` events on `pi.events` feed a `JobWidgetArea`, subscribed before the session opens so a re-bound session's state reaches it; shutdown unsubscribes and clears the area.

### Why

- Live widgets reached RPC clients only; the terminal UI, where most long jobs are started, showed nothing.

### Why an extension could not handle it

- It is a builtin extension, drawn through the public `ctx.ui.setWidget` and `pi.events` APIs; nothing outside `job-widgets/` changes for the widget area.

### Expected merge conflict zones

- LOW: the `session_start` and `session_shutdown` handlers in `job-widgets/extension.ts`.

## 2026-10-28 - Job widgets: live widgets for background sessions and the job_widget_state event (P3)

### What changed

- `packages/coding-agent/src/core/extensions/builtin/job-widgets/`: the engine is wired to sessions. `registry-job.ts` holds one job (its text sources, its derivation runtime, replaced by a fresh one when a spec is installed, and where its spec request stands); a job joins the state once its first spec request starts. `registry.ts` (`JobWidgetRegistry`) holds one session's jobs and request controller: new output schedules a refresh at most every 250 ms, a 1 s unref'd ticker runs only while some job is open, and on exit a job settles to `done` with its last view frozen. `state-publisher.ts` sends the session's state at most once a second and only when what a client draws changed (`updatedAtMs` alone does not count). `session-host.ts` keeps the registries by session id, so a reload parks a session's registry and the next generation re-binds it; it holds the public host API `registerJobWidgetSource`, `getJobWidgetState` and `setJobWidgetAuthorResolver`. `session-author.ts` resolves the author model from `jobWidgets.model`, then the host route, then the session's current model, and sends the request through the session's model runtime with reasoning off. `extension.ts` is the new `job-widgets` builtin: on `session_start` it opens the session's widgets unless `jobWidgets.enabled` is false, and it sends `job_widget_state` through `pi.events` and `pi.rpc` (a stale-generation error alone is dropped). `public.ts` is the public barrel.
- Views carry no secrets: `runtime.ts` takes a `redactSource` option and every source's lines go through one stateful redactor per source (`SourceLineReader` feeds it each complete line in order, marks text the tap dropped unread as a cut, ends it when the source closes, and cuts lines at 4,096 characters only after redaction): the built-in private-key rule, the session's secret obfuscation, then `redactSecrets`, before lines are matched or kept, so a key that spans lines, refreshes or a dropped gap never reaches a view, and `registry-job.ts` redacts the label and stage it derives from, so no view text is ever cut through a token. `view-redact.ts` (`redactJobWidgetState`) then redacts every string of every view (only `kind` and `tone` pass through) at the publisher boundary, for each sent state and for `getJobWidgetState`; clients persist the state.
- `packages/coding-agent/src/core/extensions/builtin/index.ts`: registers `job-widgets` right after `terminal`.
- `packages/coding-agent/src/core/extensions/builtin/monitor-state-event.ts`: adds `JOB_WIDGET_STATE_EVENT = "job_widget_state"`.

### Why

- Long background jobs print numbers nobody reads until they end; this turns their output into a small live chart that every client (TUI, RPC, desktop) receives the same way.

### Why an extension could not handle it

- It is a builtin extension; outside its own directory it only adds a registry entry and an event-name constant beside the existing ones.

### Expected merge conflict zones

- LOW: the `terminal` neighborhood of `builtinExtensions` in `builtin/index.ts`, and the constants at the top of `monitor-state-event.ts`.

## 2026-10-28 - Job widgets: spec author, redacted samples and request controller (P2)

### What changed

- `packages/coding-agent/src/core/extensions/builtin/job-widgets/`: new pure modules, still not registered in `builtin/index.ts` and not wired to any session. `author-types.ts` defines the `JobWidgetAuthor` port (`(request, signal) => Promise<unknown>`, `undefined` meaning no model) and its request (job id, brief, source samples, the spec being replaced, the rejected answer). `author-system-prompt.ts` and `author-user-prompt.ts` hold the respond-tool prompts as plain template code. `author-samples.ts` builds the sample: per source the first and newest lines, at most 3 lines of one shape, lines cut at 300 characters, fence lines left out, 12 KB in total with a fair share per source and two thirds of each share for the newest lines. `author-redact.ts` redacts every brief field, source label, sample line and retry text statefully per source (one redactor fed a source's lines, or a text's lines, in order, never a fresh one per line): first the built-in private-key rule of `key-block-redact.ts` (on whatever the session's secret setting; everything from a `BEGIN … PRIVATE KEY` armor line through its END line, or the end of the source, becomes one `[REDACTED private key]` line, and a base64 body run that an END line follows, or that a sample cut leaves open, is redacted with it, since a sample window can start inside a key), then the optional session obfuscator (a per-source `SecretOutputRedactor` factory), then `redactSecrets` (which runs `redactSensitiveOutput` first). Sample budgeting and line cuts run on the redacted request. `model-author.ts` adds `createModelJobWidgetAuthor({ resolveModel, complete })`: one request with the `respond` tool, `tool_choice` forced by name where the wire supports it (the `todotools` precedent), no reasoning, 3,000 output tokens, and the answer read from the tool call or from JSON text. It also adds `jobWidgetModelResolver` (explicit setting, then a host resolver, then the session's model). `request-policy.ts` and `request-controller.ts` decide and run requests: first request after 15 s and 3 lines, validation plus dry run, one retry carrying the errors, drift re-author after 200 unmatched lines with the newest match over 90 s old, at most 3 author calls per job, 2 jobs in flight and 30 calls per hour per session, a `skip` that ends a bash job's requests and a task job's until its watch hint changes, and no more requests once the author has no model.
- Ported and adapted from oh-my-pi commit 9df0457b31 (`packages/coding-agent/src/job-widgets/{author,registry}.ts`, `src/prompts/system/job-widget-{system,user}.md`), MIT-licensed, Copyright Can Boluk et al. ([`oh-my-pi`](https://github.com/can1357/oh-my-pi)). Adaptations: redaction moved to the port boundary so injected authors never see raw text, the model and completion function are injected, the prompts no longer name oh-my-pi internals, and the caps follow the senpi plan (calls per job include retries; an hourly session cap is new).

### Why

- This is the author half of the job-widgets plan: a cheap model writes a widget spec once per job, inside fixed cost bounds, without seeing secrets.

### Why an extension could not handle it

- It is part of a new builtin extension directory; nothing outside it changes.

### Expected merge conflict zones

- None: every path is new and fork-only.

## 2026-10-28 - Job widgets: RE2 line matcher (P1b)

### What changed

- `packages/coding-agent/src/core/extensions/builtin/job-widgets/re2-matcher.ts`: new `Re2LineMatcher`, the production `LineMatcher` backed by `re2js`. It compiles every pattern with no flags (never `RE2JS.LOOKBEHINDS`), maps re2js syntax errors to `MatcherCompileError` with the pattern index, and reports each named group's span in UTF-16 units (`undefined` for a group that took no part). `defaultLineMatcher` is a shared instance, exported through the job-widgets barrel for later wiring; it is still not registered in `builtin/index.ts`.
- `packages/coding-agent/test/job-widgets/`: the P1 table tests run once per engine (re2 and the RegExp fake) through `describeEachMatcher`; `re2-matcher.test.ts` adds span, compile-rejection (lookaround, numbered and named backreferences, syntax errors) and linear-time (`^(a+)+$` on 50k vs 250k `a…ab` lines, both above re2js's BitState cutoff so both run on its NFA/DFA path) coverage.

### Why

- Widget patterns are model-written, so a backtracking engine could stall on one line (ReDoS). RE2 semantics match in time linear in the line.

### Why an extension could not handle it

- It is a new file in the job-widgets builtin directory; nothing outside it changes.

### Expected merge conflict zones

- None: every path is new and fork-only.

## 2026-10-28 - Job widgets: spec, validator and local derivation (P1)

### What changed

- `packages/coding-agent/src/core/extensions/builtin/job-widgets/`: new pure modules, not registered in `builtin/index.ts` and not wired to any session yet. They hold the declarative widget spec (`spec-types.ts`), the respond-tool JSON schema (`spec-schema.ts`), structural parsing with local repairs (`spec-parse*.ts`, `spec-repair.ts`), the validator and its dry run against sample lines (`spec-validate.ts`, `spec-dry-run.ts`), a `LineMatcher` port with `MatcherCompileError` (`matcher.ts`), and the deterministic derivation runtime: the source line reader (partial lines, CR and CRLF, ANSI strip, 4,096-char cut, torn-gap skip), bounded per-field and keyed series with the ten aggregations, and view building into the `job_widget_state` v1 contract (`line-reader.ts`, `field-state.ts`, `rule-match.ts`, `view-build.ts`, `runtime.ts`, `view-types.ts`).
- Every field keeps at most 256 keys (oldest first-seen dropped; keys the spec names are pinned), so a grid keyed per test or per path stays bounded for the life of a job.
- The validator rejects lookaround, every backreference/recursion/conditional spelling (`\\1`, `\\k<n>`, `\\k{n}`, `\\g…`, `(?P=n)`, `(?P>n)`, `(?R)`, `(?1)`, `(?&n)`, `(?(1)…)`, `(*VERB)`), patterns over 400 characters, more than 12 rules and more than 4 blocks before any engine sees a pattern, and hands the engine `(?<name>…)` for both `(?P<name>…)` and `(?<name>…)`. No production matcher ships here: the linear-time engine adapter comes in a follow-up once its dependency is approved.
- Ported and adapted from oh-my-pi commit 9df0457b31 (`packages/coding-agent/src/job-widgets/{spec,runtime,format,types,text-tap}.ts`), MIT-licensed, Copyright Can Boluk et al. ([`oh-my-pi`](https://github.com/can1357/oh-my-pi)). Adaptations: the native matcher became a port, the view follows the senpi v1 contract (states pending, live, done, skipped, fallback; seven tones; bars and grid cells keyed by display key), the missing-value text is `-`, and a missing `agg` on bars or meter blocks defaults to `last` instead of costing a retry.

### Why

- Long background jobs print numbers nobody reads until they end. This is the engine half of the job-widgets plan: once a spec exists, every update is computed locally from new output, with no model call.

### Why an extension could not handle it

- It is a new builtin extension directory; nothing outside it changes.

### Expected merge conflict zones

- None: every path is new and fork-only.

## 2026-10-27 - Kimi recommendations and the look-at chain move to K3.1 Pro (senpi#4443)

### What changed

- `packages/coding-agent/src/core/extensions/builtin/recommended-models/index.ts`: the Kimi rung of `RECOMMENDED_DEFAULT_MODELS` is `kimi-k3.1-pro` at `max` (was `kimi-k3`); `canonicalModelId` maps Kimi Code's bare `k3.1-pro` to `kimi-k3.1-pro` as it maps `k3` to `kimi-k3`.
- `packages/coding-agent/src/core/extensions/builtin/look-at/model-selector.ts`: `DEFAULT_LOOK_AT_CHAIN` ends at `kimi-k3.1-pro` (was `kimi-k3`).

### Why

- Kimi K3.1 Pro replaces K3 as Moonshot's flagship (senpi#4441); implicit Kimi picks should land on it.

### Why an extension could not handle it

- These are the builtin extensions' own shipped defaults.

### Expected merge conflict zones

- LOW: the `RECOMMENDED_DEFAULT_MODELS` table and `DEFAULT_LOOK_AT_CHAIN`.

## 2026-10-26 - vertex-garden ambient auth carries a resolved project (senpi#4339)

### What changed

- `packages/coding-agent/src/core/extensions/builtin/vertex-model-garden/auth.ts`: the ambient resolver resolves the target project (process env, then the sibling google-vertex stored profile env) and returns it in the ambient `AuthResult.env`; availability still tracks the ADC chain alone (no return of the reverted env-only gate, 9a497be00).

### Why

- `packages/coding-agent/src/core/extensions/builtin/vertex-model-garden/auth.ts`: with a plain ADC login, no env vars and no quota project, the first garden request threw "Vertex AI requires a project ID" while google-vertex worked off the same login.

### Why an extension could not handle it

- `packages/coding-agent/src/core/extensions/builtin/vertex-model-garden/auth.ts`: needs the new `storedProviderEnv` input plus `AuthResult.env` flow through `ambientApiKeyAuth` — both core-owned.

### Expected merge conflict zones

- LOW: `resolveVertexModelGardenAmbient` body.

## 2026-10-23 - show_html_page points at the visualize skill again (senpi#2869)

### What changed

- `packages/coding-agent/src/core/extensions/builtin/html-render/tool.ts`: the `show_html_page` description gains one sentence, "Load the visualize skill before building the page." The guidelines are unchanged, so the pointer appears once.

### Why

- The 2026-10-06 entry removed the pointer until the skill shipped. The `visualize` skill now ships in released omo (oh-my-openagent#9702), so the description names it without restating its content.

### Why an extension could not handle it

- `show_html_page` is this builtin's own tool; its description is defined here.

### Expected merge conflict zones

- LOW: the `description` string of `showHtmlPageTool` in `html-render/tool.ts`.

## 2026-10-21 - The TPS notice uses the shared generation-window rule (senpi#3879)

### What changed

- `packages/coding-agent/src/core/extensions/builtin/tps.ts`: `reasonedBeforeFirstDelta` and `STREAMED_DELTA_TYPES` now come from `@earendil-works/pi-agent-core` (`packages/agent/src/response-timing.ts`); the local copies are gone. Behavior is unchanged.

### Why

- The persisted response timing (senpi#3879) and the TPS notice must measure the same window; one shared rule keeps them from drifting (review of senpi#3884).

### Why an extension could not handle it

- It is an extension already; the change only removes a duplicated helper.

### Expected merge conflict zones

- LOW: the imports and helper block at the top of `tps.ts`.

## 2026-10-21 - Handoff estimates do not use cumulative context (omo#10792)

### What changed

- `packages/coding-agent/src/core/extensions/builtin/handoff-hint/index.ts`: the first-reply size estimate prefers an explicit request context measurement, skips an unknown one, and retains the prompt-only calculation for legacy usage.

### Why

- `packages/coding-agent/src/core/extensions/builtin/handoff-hint/index.ts`: cumulative billing must not inflate the estimated fresh-session size. The request snapshot's input preserves the prompt-only estimate without subtracting cumulative output.

### Why an extension could not handle it

- `packages/coding-agent/src/core/extensions/builtin/handoff-hint/index.ts`: this is the builtin's own usage reader.

### Expected merge conflict zones

- LOW: `packages/coding-agent/src/core/extensions/builtin/handoff-hint/index.ts`, `promptTokensOfFirstReply`.

## 2026-10-21 - Deliver a resumed question's answer as a user message (senpi#3864)

### What changed

`packages/coding-agent/src/core/extensions/builtin/ask-user/tool.ts` passes `deliver: "user-message"` for a question resumed after a restart, as it already did for an async question; only a live blocking question passes `tool-result`.

### Why

`packages/coding-agent/src/core/extensions/builtin/ask-user/tool.ts`: a resumed question's answer is delivered by `deliverAnswer`, whose question-input release reports it as human input. The RPC adapter reports `tool-result` answers itself, so the option must say which path delivers the answer or one answer counts twice.

### Why an extension could not handle it

`packages/coding-agent/src/core/extensions/builtin/ask-user/tool.ts`: the builtin owns answer delivery for every surface, while lifecycle accounting belongs to the engine.

### Expected merge conflict zones

`packages/coding-agent/src/core/extensions/builtin/ask-user/tool.ts`: the `deliver` member of the question dialog options in `startQuestion`.

## 2026-10-21 - Declare lifecycle wake-source obligation kinds (senpi#3864)

### What changed

`packages/coding-agent/src/core/extensions/builtin/monitor-state-event.ts`: `WakeSourceStateEvent` accepts an optional `children` or `background` kind. Publishers without it retain background semantics.

### Why

Child work must remain distinct from monitors and background jobs in lifecycle accounting.

### Why an extension could not handle it

The shared cross-package event contract is engine-owned.

### Expected merge conflict zones

`packages/coding-agent/src/core/extensions/builtin/monitor-state-event.ts`: `WakeSourceStateEvent`.

## 2026-10-21 - Distinguish human question answers from automatic timeouts (senpi#3853)

### What changed

`packages/coding-agent/src/core/extensions/builtin/ask-user/tool.ts`: Routes actual answered/comment-submitted outcomes through the engine-owned question-input capability; automatic outcomes keep sendUserMessage and remain held.

### Why

`packages/coding-agent/src/core/extensions/builtin/ask-user/tool.ts`: A question timeout must not release an unattended hold, while a real answer must.

### Why an extension could not handle it

`packages/coding-agent/src/core/extensions/builtin/ask-user/tool.ts`: The builtin owns the canonical outcome and sends the answer for every surface; generic extensions cannot assert a human origin.

### Expected merge conflict zones

`packages/coding-agent/src/core/extensions/builtin/ask-user/tool.ts`: deliverAnswer; the rest of question persistence and formatting is unchanged.

## 2026-10-21 - Optional launch-gated Fable recommendation (senpi#3893)

### What changed

- `packages/coding-agent/src/core/extensions/builtin/recommended-models/index.ts`: the Fable recommendation uses the launch id only when both `FABLE55_LAUNCH.released` and `promoteDefaults` are true. Both are false in this draft, so today's list is unchanged. Effort remains xhigh, provider ranking remains unchanged, and Opus 5.5 remains the first recommendation.
- This change and its four-case flag-matrix test are their own commit (82547134f3), which no later commit touches, so it reverts cleanly. Launch-day support can land without this commit; keeping it still requires an explicit promotion flip in the central launch block.

### Why

- `packages/coding-agent/src/core/extensions/builtin/recommended-models/index.ts`: release readiness and the decision to recommend a new Fable release are independent. No unreleased model should become a default.

### Why an extension could not handle it

- `packages/coding-agent/src/core/extensions/builtin/recommended-models/index.ts`: the recommendation list belongs to this builtin.

### Expected merge conflict zones

- `packages/coding-agent/src/core/extensions/builtin/recommended-models/index.ts`: import and Fable slot in `RECOMMENDED_DEFAULT_MODELS`.

## 2026-10-19 - Suggest a fresh session with a handoff when a large session's cache has expired (senpi#3230)

### What changed

- `packages/coding-agent/src/core/extensions/builtin/handoff-hint/` (new): after a human-started turn settles, arms a timer for the prompt cache's expiry (last request, warm pings included, plus the model's TTL). When it fires on an idle session at or above `handoffHint.minContextTokens`, below the compaction trigger, with no active goal, and a fresh session would save at least `handoffHint.minSavingUsd` on the next reply (priced from the model's cost card), it sets one `handoff-hint` widget line with two choices: `/handoff` (opens a linked new session whose first entry is a deterministic brief: goal, open todos, last request and answer, touched files, old session path; no model call, no turn) and `/handoff keep` (hides it for the session, persisted as a `handoff-hint` custom entry). Once per threshold crossing; never for `worker` sessions, print/JSON mode, or extension-started turns. Emits `handoff_hint` on the event bus for shown, accepted and dismissed.
- `handoff-hint/` (review follow-up): a session opened with history arms from its last assistant reply's timestamp, so a resumed session whose cache already expired gets the hint before its first reply; `accepted` is emitted only after `newSession` returns not cancelled (a cancelled switch keeps the hint); `/handoff <other>` notifies instead of starting a session; the brief lists at most 20 open todos, each capped at 200 characters.
- `packages/coding-agent/src/core/extensions/builtin/index.ts`: registers `handoff-hint` after `cache-keepalive`.

### Why

Measured over 7 days of real sessions, the first reply after the cache expired cost a median $2.33 at 400k-600k tokens against $0.46 for a fresh session, and 82% of returns after a 5-60 minute break were cold. Nothing told the user (senpi#3230).

### Why an extension could not handle it

It is an extension; this records the new builtin.

### Expected merge conflict zones

- LOW: `builtin/index.ts` import block and the `builtinExtensions` entry after `cache-keepalive`.

## 2026-10-17 - /files lists the whole active path after a reopen (senpi#3519)

### What changed

- `packages/coding-agent/src/core/extensions/builtin/files.ts`: `/files` reads `ctx.sessionManager.getFullBranch()` instead of `getBranch()`.

### Why

- A reopened compacted session keeps only its latest compaction window in memory (#3519), so `getBranch()` covers only that window; `/files` promises the files of the whole session.

### Why an extension could not handle it

- This is the builtin extension itself; the fix is the call it makes.

### Expected merge conflict zones

- LOW: `packages/coding-agent/src/core/extensions/builtin/files.ts`, the branch read at the top of the handler.

## 2026-10-15 - TPS is timed from the first streamed token to the last (senpi#3393)

### What changed

- `packages/coding-agent/src/core/extensions/builtin/tps.ts`: the rate divides the output of assistant messages that actually streamed by their first-to-last delta time (`text_delta`, `thinking_delta`, `toolcall_delta` from `message_update`). No tok/s is shown when nothing streamed or the streamed time is under 0.5 s. The rest of the notice (cache hit, elapsed message time) is unchanged. A message that reasoned before its first delta (its usage reports reasoning tokens, or it carries a thinking block, redacted included, whose text never streamed: Bedrock and omitted-display thinking report no reasoning count) is timed from its own start instead; thinking that streamed as `thinking_delta` keeps the first-to-last-delta window: reasoning can be hidden, or only summarised after it finished, so the first delta comes after most of it was generated. Aborted, errored and zero-output messages add nothing to the rate.

### Why

- Timing from `message_start` to `message_end` made a non-streamed reply read thousands of tok/s (`12853.9 tok/s ... 0.0s` on 5.1.30), and counted time-to-first-token for streamed ones. Regression: `test/suite/tps-extension.test.ts` (#3393 cases).

### Why an extension could not handle it

- This is the extension.

### Expected merge conflict zones

- LOW: the `message_update` handler and the rate line in `agent_end`.
## 2026-10-14 - vertex-model-garden provider extension

### What changed

- `packages/coding-agent/src/core/extensions/builtin/index.ts`: registers the new `vertex-model-garden` builtin after `cursor-cli-oauth`.
- `packages/coding-agent/src/core/extensions/builtin/vertex-model-garden/transport.ts`: keeps the URL builder private; the SDK-wire test owns the global endpoint contract without a duplicate helper test or test-only export.
- `packages/coding-agent/src/core/extensions/builtin/vertex-model-garden/` (fork-only): registers only `vertex-garden` for Model Garden open models through `.../locations/global/endpoints/openapi` (`openai-completions`). It wraps the builtin API stream, injects an ADC bearer token plus `x-goog-user-project`, and is gated on the ADC credential chain through `ambientAuth` (`auth.ts`, composed by `provider-composer.ts`), so the lane is available while ADC is present without counting as a configured provider and never takes the automatic default over one the user configured (senpi#2327). The target project comes from `GOOGLE_CLOUD_PROJECT`/`GCLOUD_PROJECT`, else the ADC quota project, else `getProjectId()`; the API-key slot is never read, so a stored secret cannot reach the request URL. The starter catalog is exactly `deepseek-ai/deepseek-v4.1-flash-maas` (1,000,000-token context from the existing `deepseek-v4-1-flash` catalog data) and `zai-org/glm-5.2-maas`, priced at the model card's published MaaS list prices — DeepSeek V4.1 Flash $0.30/$1.20 per 1M tokens with a $0.03 cache hit, GLM 5.2 $1.40/$4.40 with a $0.14 cached input rate (https://cloud.google.com/gemini-enterprise-agent-platform/generative-ai/pricing, "Deepseek's models" and "GLM's models"; DeepSeek V4.1 Flash is listed at no charge through 2026-10-16). Both models declare reasoning with every thinking level marked unsupported, so no level is offered that these endpoints cannot steer. Claude registration, catalog, rawPredict transport and tests are removed.

### Why

- Vertex Model Garden open models previously needed a hand-written models.json and a token script.
- Marketplace partner models, including Claude and Grok, are excluded because they are card-billed and promotional credits do not apply.

### Why an extension could not handle it

- It is an extension; only the one-line registration in `builtin/index.ts` sits outside it.

### Expected merge conflict zones

- LOW: one import and one `builtinExtensions` entry.
## 2026-10-12 - Retire Codex app-server compatibility (senpi#3167)

### What changed

Remove the retired mode from recommendation policy and update the shared async-answer ownership comment. Existing mode behavior and model provenance checks stay intact.

- `packages/coding-agent/src/core/extensions/builtin/ask-user/tool.ts`
- `packages/coding-agent/src/core/extensions/builtin/recommended-models/index.ts`

### Why

The executable Codex compatibility layer is being removed. Shared Native runtime behavior and historical records must remain independent of that layer.

### Why an extension could not handle it

These host contracts, import paths and build or verification targets belong to the repository; an extension cannot retire them.

### Expected merge conflict zones

The listed paths, especially command dispatch, mode unions and process identity imports. Keep the supported runtime branches and the shared utility behavior.

## 2026-10-13 - tps: per-run stats notify is TUI-only (senpi#3236)

### What changed

- `packages/coding-agent/src/core/extensions/builtin/tps.ts`: the `agent_end` handler returns early when `ctx.mode !== "tui"`, so the TPS/cache-hit notice is sent only to the TUI footer. Message text, timing accumulation, and the `output > 0`/`elapsedMs > 0` guards are unchanged.
- `packages/coding-agent/test/suite/tps-extension.test.ts`: the ctx mock carries `mode: "tui"`, matching `ExtensionContext`.
- `packages/coding-agent/test/suite/regressions/3236-tps-notify-tui-only.test.ts` (new): a TUI ctx still receives exactly one unchanged notice; rpc/app-server/json/print ctxs receive none.

### Why

In RPC mode `ctx.ui.notify` becomes an `extension_ui_request`, and the desktop rendered each one as an info warning row ("Work Log") once per agent run. The notice is a TUI footer nicety and has no RPC-mode consumer; the desktop now drops the string server-side (omo-desktop-app #2327), and this change stops the engine from emitting it outside the TUI in the first place.

### Why an extension could not handle it

It is an extension — the guard lives inside the existing `tps` builtin, whose notify call site is the only emitter of this string.

### Expected merge conflict zones

- LOW in `tps.ts` around the `agent_end` early-return block; LOW in `tps-extension.test.ts` around the ctx mock shape.

## 2026-10-11 - Restore shipped defaults and cache-preserving search policy (senpi#3125 delta)

### What changed

- `server-search-fallback.ts` separates fallback from disabled metadata and preserves the original hook on cache-retaining summaries.
- Anthropic and OpenAI native injectors restore main's direct API/Claude OAuth and OpenAI/Azure defaults. Both consult failure memory using the request model, not the selected session model.
- Server-tool exclusion preserves client search declarations and omits empty tools arrays.

### Why

- New opt-in routes must not remove shipped defaults or invalidate the main-turn cache prefix.

### Why an extension could not handle it

- These are corrections to the existing built-in injection and fallback extensions.

### Expected merge conflict zones

- Capability predicates, payload filters and request-model failure lookup.

## 2026-10-11 - Preserve search fallback schemas and keepalive prefixes (senpi#3122 review)

### What changed

- `server-search-fallback.ts`: session/model failure memory is shared by native injectors and standalone search; suppression markers are request-local and never serialized.
- `cache-keepalive/index.ts`: explicitly requests the main-turn server-search prefix rather than using the search-disabled auxiliary default.
- Native search extensions preserve provider-built function declarations after a failure and require opt-in on unverified routes.

### Why

- Schema normalization and a stable cache prefix must survive native-search fallback without adding duplicate tools or another failed request per prompt.

### Why an extension could not handle it

- These are coordinated changes to existing built-in extensions.

### Expected merge conflict zones

- Fallback metadata, native injector hooks, and keepalive request preparation.

## 2026-10-11 - Classify the Moonshot server-search echo tool (senpi#3122)

### What changed

- `moved-path-guard/tool-classes.ts` classifies `$web_search` as `none`: it echoes server-generated arguments and performs no filesystem access.

### Why

- The native-first search extension registers this additional tool; the full-load regression requires every built-in tool to carry an explicit moved-path class.

### Why an extension could not handle it

- The moved-path guard owns the built-in tool classification table.

### Expected merge conflict zones

- `moved-path-guard/tool-classes.ts`: the path-free search tool entries.

## 2026-10-08 - moved-path-guard: folder check follows only a legacy-root symlink (senpi#2898)

### What changed

- `packages/coding-agent/src/core/extensions/builtin/moved-path-guard/walk.ts`, `resolve.ts`, `resolve-async.ts`, `breadcrumb-trust.ts`: the breadcrumb folder step follows a symlink (`stat`) only when the folder is, by text, a legacy data root directly under a home spelling; anywhere else it uses `lstat`, so a symlinked folder is untrusted.

### Why

The seventh-review delta check reproduced a race on the `stat` fix: another local user could repoint a symlink of theirs between the breadcrumb read (through a shared folder) and the folder check (now naming a folder the user owns), so a planted breadcrumb was trusted. A link inside the user's own home cannot be repointed by anyone else, so following only there keeps the LOW-B fix for a symlinked `~/.t3`.

### Why an extension could not handle it

It is an extension.

### Expected merge conflict zones

- Fork-only directory.

## 2026-10-08 - moved-path-guard: seventh review fixes (senpi#2898)

### What changed

- `packages/coding-agent/src/core/extensions/builtin/moved-path-guard/resolve.ts`, `resolve-async.ts`, `breadcrumb-trust.ts`: the breadcrumb folder check uses `stat` (follows a symlinked old root) instead of `lstat`.
- `known-moves.ts`, `walk.ts`: an old root's called spelling is registered only when it is, by text, a legacy data root (`.t3`, `.omo-app`) directly under one of the user's home spellings (`isLegacyRoot`).

### Why

Seventh review of PR #2900: with `~/.t3` a symlink and the path's canonicalization failing, `lstat` saw the symlink and the first call failed open; a same-named symlink elsewhere (`~/code/worktrees -> ~/.t3/worktrees`) registered `~/code` as an old-root spelling and refused live paths there on a step timeout.

### Why an extension could not handle it

It is an extension.

### Expected merge conflict zones

- Fork-only directory.

## 2026-10-08 - moved-path-guard: sixth review fixes (senpi#2898)

### What changed

- `packages/coding-agent/src/core/extensions/builtin/moved-path-guard/known-moves.ts`, `walk.ts`, `path-match.ts`: a trusted old root is also registered as the walk's caller spelled it (the called path minus the segments the canonical path has below the root), and every registered spelling is re-spelled under each home spelling; all spellings key their decisions by the realpath'd root. The walk documents that a remembered "re-used" answer does not expire by itself (accepted).
- `breadcrumb-trust.ts`, `walk.ts`, `resolve.ts`, `resolve-async.ts`: the fifth review's `nlink === 1` rule is removed; once a breadcrumb lists the path, the walk `lstat`s its folder and, on POSIX, trusts it only when this user owns the folder and nobody else can write it.
- `resolve.ts`: the `.git` step uses `accessSync`, `false` only for ENOENT/ENOTDIR and unknown otherwise, as the async probe does. `resolve-async.ts` reads the error code without `instanceof Error`.

### Why

Sixth review of PR #2900: a symlinked `~/.t3` still made the text fallback and ranking fail open; the nlink rule let a second hard link (another user, or a `cp -al`/`rsync --link-dest` backup) turn the guard off for its owner; the sync resolver still overwrote a remembered "re-used" on EACCES/ELOOP.

### Why an extension could not handle it

It is an extension.

### Expected merge conflict zones

- Fork-only directory.

## 2026-10-08 - moved-path-guard: fifth review fixes (senpi#2898)

### What changed

- `packages/coding-agent/src/core/extensions/builtin/moved-path-guard/known-moves.ts`: `knownMove` skips a listed prefix whose last `.git` answer in this process was "re-used"; a trusted old root is registered under every spelling of the user's home the walk resolved (`os.homedir()` and its realpath).
- `walk.ts`: passes the home spellings to `rememberTrustedBreadcrumb`.
- `breadcrumb-trust.ts`: on POSIX a trust file must have exactly one link (`nlink === 1`).
- `resolve-async.ts`: `pathExists` returns `false` only for ENOENT/ENOTDIR and `undefined` (unknown) for any other `access` error.

### Why

Fifth review of PR #2900: a timed-out breadcrumb read sent a re-used worktree to a text fallback that ignored the remembered re-used decision; with a symlinked `$HOME` the text fallback and the probe ranking compared `~` spellings against the realpath'd old root and allowed moved targets; a hard link of the user's breadcrumb passed the uid/mode checks; an unreadable `.git` overwrote a remembered "re-used".

### Why an extension could not handle it

It is an extension.

### Expected merge conflict zones

- Fork-only directory.

## 2026-10-08 - moved-path-guard: fourth review fixes (senpi#2898)

### What changed

- `packages/coding-agent/src/core/extensions/builtin/moved-path-guard/breadcrumb-trust.ts`: trust files are opened with `O_NONBLOCK` (and `O_NOFOLLOW`), so a FIFO named as a breadcrumb opens at once and `fstat` rejects it; without `O_NONBLOCK` (Windows) an `lstat` refuses non-regular files first. `movedTo` may lie under `os.homedir()` or its realpath.
- `walk.ts`, `resolve.ts`, `resolve-async.ts`: the home's realpath is one more yielded step (sync `realpathSync`, async memoized `realpath`); a `.git` check that cannot answer uses this process's last answer for the prefix, else "not re-used".
- `known-moves.ts`: remembers `.git` answers by `prefixKey`.
- `index.ts`: after any step timeout every target gets the text check; targets are probed in three tiers (known listed prefix, legacy root only, rest).

### Why

Fourth review of PR #2900: a planted FIFO hung the synchronous resolver and pinned threadpool threads; a symlinked home silently disabled the guard; timed-out breadcrumb and `.git` steps decided the opposite of the text fallback; unlisted legacy paths could push a re-used worktree into the text fallback.

### Why an extension could not handle it

It is an extension.

### Expected merge conflict zones

- Fork-only directory.

## 2026-10-08 - moved-path-guard: third review fixes (senpi#2898)

### What changed

- `packages/coding-agent/src/core/extensions/builtin/moved-path-guard/walk.ts`: a path whose canonicalization fails or times out is walked by its own spelling, so a moved prefix is still refused and an unrelated path still is not; the re-used (`.git`) decision is recorded before the breadcrumb is remembered, and a breadcrumb whose `movedTo` lies outside the user's home is ignored before that folder is touched.
- `resolve-async.ts`, `known-moves.ts`, `index.ts`: the probe records step timeouts (logged as `call_bound_reached {bound: "step"}`), clears every target under a re-used prefix (keyed by breadcrumb content, so every spelling of a root shares it), never text-refuses a cleared target, and stops all filesystem work at the call deadline.
- `breadcrumb-trust.ts`: trust is decided from `fstat` of an `O_NOFOLLOW` descriptor, and at most that size is read from the same descriptor.
- `guard-log.ts`: rotates once at 1 MiB, dedupes on the reason (not the count), and computes its path inside the write chain.
- `resolve.ts`: documents the synchronous bound.

### Why

Third review of PR #2900: the step deadline failed open silently; the text fallback refused re-used worktrees; trust was decided on a different open than the read; the log was unbounded; the probe kept working past the deadline; the sync open path could touch any `movedTo`.

### Why an extension could not handle it

It is an extension.

### Expected merge conflict zones

- Fork-only directory.

## 2026-10-08 - moved-path-guard: re-review fixes (senpi#2898)

### What changed

- `packages/coding-agent/src/core/extensions/builtin/moved-path-guard/walk.ts` (new): the one decision both resolvers drive; every filesystem step is yielded, and a failed or timed-out step answers "not moved". The listed-prefix match runs before the marker at `movedTo` is read. `resolve.ts` and `resolve-async.ts` only answer the steps.
- `breadcrumb-trust.ts`: a breadcrumb or marker counts only as a regular file (lstat, never followed) of at most 64 KiB, owned by the current uid and not group/world-writable on POSIX. `home-marker.ts`: a newer marker schema is untrusted and logged at warn level.
- `guard-log.ts` (new): asynchronous, ordered JSON-line log at `<agentDir>/logs/moved-path-guard.log`; no synchronous write on the tool-call path.
- `known-moves.ts` (new), `index.ts`: legacy-root and known-prefix targets are probed first; at most 64 paths get filesystem work within 2 s (500 ms per step); paths past either bound are refused by text against breadcrumbs trusted earlier in this process, and reaching a bound is logged.
- `command-paths.ts`: clustered short flags (`-xf/path`) and `@/path` are scanned; the mention-in-text over-block is documented.

### Why

Re-review of PR #2900: realpath errors escaped into tool calls and failed ordinary commands; a planted shared-folder breadcrumb was trusted; the call bounds failed open.

### Why an extension could not handle it

It is an extension.

### Expected merge conflict zones

- Fork-only directory.

## 2026-10-08 - moved-path-guard: review fixes (senpi#2898)

### What changed

- `packages/coding-agent/src/core/extensions/builtin/moved-path-guard/breadcrumb.ts`, `home-marker.ts` (new), `breadcrumb-trust.ts` (new), `resolve.ts`: a breadcrumb is trusted only when `movedTo` is absolute and normalized on the host's path rules, lies outside the breadcrumb's folder, and holds the desktop's ownership marker `omo-desktop-home.json` with the breadcrumb's `homeId`. Ignored breadcrumbs go to the debug log, not the terminal.
- `resolve-async.ts` (new), `index.ts`: tool calls are checked with an async probe that canonicalizes through `canonicalizeFilesystemPath`; at most `MAX_PATHS_PER_CALL` (64) paths and `CALL_DEADLINE_MS` (2 s) per call. A tool missing from the class table has every string argument scanned.
- `command-paths.ts`: anchored paths are found anywhere in the text (inline code, glued flags, quote-split words); relative words resolve against the latest `cd` in the same text.
- `tool-classes.ts`: `eval` (its `code`) and `tool_search` are classified.

### Why

Review of PR #2900: an untrusted breadcrumb could redirect writes, embedded or `cd`-relative paths bypassed the command guard, an unclassified tool was allowed, and the per-call check did unbounded synchronous I/O on the session loop.

### Why an extension could not handle it

It is an extension.

### Expected merge conflict zones

- Fork-only directory.

## 2026-10-08 - moved-path-guard: guard and resolve paths the OmO desktop moved (senpi#2898)

### What changed

- `packages/coding-agent/src/core/extensions/builtin/moved-path-guard/` (new): `breadcrumb.ts` vendors the `omo-desktop-moved.json` contract (writer: omo-desktop-app `packages/shared/src/appHomePrepare.ts`; a higher `schemaVersion` is ignored and logged); `path-match.ts` matches prefixes on a segment boundary, case-folded on darwin and win32, `/`/`\` equal and `\\?\` stripped on win32; `resolve.ts` exports `findMovedPath`/`resolveMovedPath` (realpath of the deepest existing ancestor, ancestor walk to `$HOME`'s parent or the root, up to three moves, a listed `worktrees/...` prefix that holds its own `.git` is not moved); `tool-classes.ts` classifies every builtin tool; `command-paths.ts` extracts path tokens from shell text; `index.ts` registers a filesystem policy (deny writes into a moved prefix; deny a read/enumerate of a moved path that is gone, with the new location) and a blocking `tool_call` handler for `apply_patch`, the shell tools and path-field tools.
- `packages/coding-agent/src/core/extensions/builtin/index.ts`: registers `moved-path-guard` right after `loop-guard`, ahead of hooks and the permission system.

### Why

After the OmO desktop moves its data home (omo-desktop-app#1829), session history still names absolute paths under the old root; `write` creates parents and `bash` can `mkdir -p`, so an agent reusing one silently re-creates the old worktree and writes outside the real one.

### Why an extension could not handle it

It is an extension; it is builtin so the guard runs in every session, CLI and desktop alike, without configuration.

### Expected merge conflict zones

- Fork-only directory. The `builtinExtensions` order in `index.ts`.

## 2026-10-06 — html-render writes its offline policy first in every page (#2846)

**What:** `html-render/bootstrap.ts` starts every written page with a UTF-8 byte order mark, `<!doctype html>` and the policy meta, and drops a page's own leading doctype only when it is printable ASCII. Tests: comment forms `<!-->`, `<!--->`, `--!>` and plain comments ahead of a doctype, and an ISO-2022-JP escape inside a doctype.

**Why:** the old placement skipped comments before a doctype, but browsers end a comment at `<!-->`, `<!--->` and `--!>`, so a page could run a script ahead of the policy and push the meta into `<body>`. Skipping a doctype that holds an ISO-2022-JP escape let a later `<meta charset>` decode the policy as text. The BOM fixes the encoding as UTF-8 for a file opened from disk.

**Must not break:** nothing the page wrote may precede the preamble; mirrors desktop `packages/shared/src/htmlRenderBootstrap.ts`.

## 2026-10-06 — show_html_page hands the page to the host in its details

**What:** `html-render/tool.ts` caps `html` at 512,000 characters (the desktop html_render input limit) and returns the page as written in `details.html`. The model-visible `content` is unchanged and never carries it. Tests: the page is in details and absent from content; a 512,001-character page fails the schema; inlined images past 25 MiB throw the cap error and write nothing.

**Why:** the desktop publishes a completed `show_html_page` call into the thread itself (omo-desktop-app#1724). OmO sessions do not get the desktop's MCP `html_render`, so this is the OmO path to an inline page.

**Must not break:** `details.html` stays out of `content`; the desktop re-applies its own caps and snapshot policy before publishing.

## 2026-10-06 — show_html_page points at nothing unshipped

**What:** the `show_html_page` description and guidelines drop the "load the bundled visualize skill" pointer.

**Why:** that skill ships in a later PR; until then the line points the agent at something that does not exist.

**Must not break:** the PR that ships the visualize skill adds the pointer back in the same change.

## 2026-10-06 — html-render pages are offline snapshots

**What:** `html-render/bootstrap.ts` puts a Content-Security-Policy meta at the start of every page `show_html_page` writes (after a doctype, ahead of everything the page wrote): `default-src 'none'`, inline and data:/blob: scripts, styles, images, fonts and media only, `connect-src`/`frame-src`/`form-action`/`base-uri` `'none'`. Mirrors the desktop's `packages/shared/src/htmlRenderBootstrap.ts` (omo-desktop-app#1724).

**Why:** the tool tells the agent the viewer blocks network access; this makes it true wherever the written file is opened, so a page cannot reach the reader's local network or call home.

**Must not break:** the policy stays the document's first element; a page's own policy can only narrow it.

The `show_html_page` description and guideline now say it plainly ("No network: inline every script, style and image (data: URIs)"), so an agent does not ship a CDN `<script src>` that leaves the page blank, and no longer point at a `preview_html_page` tool that senpi does not register.

## 2026-10-06 - HTML page rendering for standalone senpi (omo-desktop-app#1724)

### What changed

- `packages/coding-agent/src/core/extensions/builtin/html-render/`: new builtin extension registering `show_html_page`. `bootstrap.ts` injects the theme bootstrap (theme variables + base stylesheet) at the start of the document head, mirroring the desktop's `packages/shared/src/htmlRender.ts`; `images.ts` inlines absolute-path local images as data URIs only after a magic-byte/SVG-root check (a renamed secret is refused) and enforces the 10 MiB-per-image / 25 MiB-per-page caps, mirroring the desktop's `HtmlRender.ts`; `tool.ts` writes the prepared page to `.senpi/html-pages/` and returns the path with an open-in-desktop hint. Registered as `html-render` in `builtin/index.ts`. A desktop thread reaches the same capability through the desktop's MCP `html_render` instead; this tool is the standalone (TUI/local) path, where there is no inline frame, so the artifact is the file.

### Why

Q's port of upstream t3code #15968: an agent builds a self-contained HTML page and the reader sees it. The desktop thread shows it inline (PR omo-desktop-app#1733); a standalone senpi agent needs the same page-preparation rules so a TUI-written page is the same shape the desktop would store.

### Why an extension could not handle it

This is a builtin extension by design; the prepare logic (bootstrap injection, image byte check, size caps) must mirror the desktop port exactly.

### Expected merge conflict zones

- `packages/coding-agent/src/core/extensions/builtin/index.ts`: the import block and `builtinExtensions` array.

## 2026-10-01 - The compaction log no longer writes synchronously (senpi#2508)

### What changed

- `packages/coding-agent/src/core/extensions/builtin/compaction/log.ts`: lines are queued per log file and appended in order by one asynchronous writer; rotation is decided per line against the size cap, as before. Whatever is still queued or in flight at process exit is written synchronously then. Logging stays best-effort: `flushCompactionLogs()` resolves once every line logged so far was appended or its write failed (the first failure is reported once on stderr).

### Why

Every log line did a synchronous mkdir, stat, open, write and close on the UI thread; under disk load one write took 486 ms while background events were arriving, which froze typing.

### Why an extension could not handle it

The compaction extension's own logger.

### Expected merge conflict zones

- `packages/coding-agent/src/core/extensions/builtin/compaction/log.ts`: `writeLine`, `needsRotate`.

## 2026-10-01 - Builtin command argument audit (senpi#2479)

### What changed

- `packages/coding-agent/src/core/extensions/builtin/account/index.ts` and `packages/coding-agent/src/core/extensions/builtin/import-repro.ts`: explicitly require arguments.
- `packages/coding-agent/src/core/extensions/builtin/gpt-account.ts`, `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/account-command.ts`, `packages/coding-agent/src/core/extensions/builtin/btw/index.ts`, `packages/coding-agent/src/core/extensions/builtin/cursor-cli-oauth/account-command.ts`, `packages/coding-agent/src/core/extensions/builtin/look-at/commands.ts`, `packages/coding-agent/src/core/extensions/builtin/loop/command-registration.ts`, `packages/coding-agent/src/core/extensions/builtin/model-fallback/index.ts`, `packages/coding-agent/src/core/extensions/builtin/reasoning/index.ts` and `packages/coding-agent/src/core/extensions/builtin/service-tier.ts`: explicitly allow bare invocation.

### Why

Account lists, menus, toggles and bare loop invocation must run on the first picker Enter, while account/provider and import-reference input must wait.

### Why an extension could not handle it

These are metadata changes inside the existing builtin command registrations.

### Expected merge conflict zones

Command registration objects in the paths listed above.

## 2026-09-30 - Ultrafast reaches only OpenAI and ChatGPT Subscription (senpi#2410)

### What changed

- `packages/coding-agent/src/core/extensions/builtin/service-tier.ts`: the `before_provider_request` hook passes the resolved tier through `serviceTierForProvider`, removes a pre-populated `service_tier` when Ultrafast is disallowed, and emits the advisory for settings and models.json aliases as well as decorators.

### Why

- `packages/coding-agent/src/core/extensions/builtin/service-tier.ts`: the hook added the tier for any model on the Responses APIs, so gateways serving GPT-6 Astra received `service_tier: "ultrafast"`. codex and oh-my-pi never send it there.

### Why an extension could not handle it

- `packages/coding-agent/src/core/extensions/builtin/service-tier.ts`: this is the existing service-tier builtin; the change stays inside its request hook.

### Expected merge conflict zones

- `packages/coding-agent/src/core/extensions/builtin/service-tier.ts`: the import block and the final `addServiceTierToPayload` call in `before_provider_request`.

## 2026-09-29 - Explicit Astra Ultrafast request tier (senpi#2399)

### What changed

- `packages/coding-agent/src/core/extensions/builtin/service-tier.ts`: preserve Ultrafast model pins at session start, model switch, request composition, and /fast on/off.

### Why

- `packages/coding-agent/src/core/extensions/builtin/service-tier.ts`: Priority memory and the existing Fast toggle must not override a selected Ultrafast tier.

### Why an extension could not handle it

- `packages/coding-agent/src/core/extensions/builtin/service-tier.ts`: this is implemented within the existing service-tier builtin, using its current host capabilities.

### Expected merge conflict zones

- `packages/coding-agent/src/core/extensions/builtin/service-tier.ts`: applyFastMode and session_start/model_select/before_provider_request handlers.

## 2026-09-30 - Unrestorable resumed ask-user calls settle without pending UI (omo#9268)

### What changed

- `packages/coding-agent/src/core/extensions/builtin/ask-user/resume.ts`: a dangling ask-user call whose recorded arguments no longer parse into a valid question set is marked resumed and settled as `orphaned-after-restart` immediately (settlement entry plus the framed answer to the model), instead of being turned into a pending request with `questions: []`.
- `packages/coding-agent/src/core/extensions/builtin/ask-user/tool.ts`: `deliverAnswer` is exported so the resume path delivers that settlement through the same steer/follow-up and notification path as every other outcome.

### Why

- omo#9268: resume converted a parse failure into an empty request and registered it as pending; the widget showed "0 unanswered" and expanding it dereferenced a missing question and crashed the TUI. An unrestorable call cannot be answered after a restart, so it takes the existing orphan settlement instead of entering the UI.

### Why an extension could not handle it

- The ask-user feature is this builtin. Its resume hook owns dangling-call recovery, settlement records, and delivery to the model.

### Expected merge conflict zones

- LOW: `requestFromCall` and `settleUnrestorable` in `packages/coding-agent/src/core/extensions/builtin/ask-user/resume.ts`; the `deliverAnswer` export in `packages/coding-agent/src/core/extensions/builtin/ask-user/tool.ts`.

## 2026-09-30 - Hook trust reads no longer create the project config folder (senpi#2386)

### What changed

- `hooks/trust-storage.ts` `FileHookStateStorage.read()`: when no parseable snapshot exists and the state file's directory does not exist, it returns the empty trust state instead of creating that directory to take the writer lock. With a directory present, the locked re-read that closes the legacy-writer ABA (f9200fc1ab) is unchanged.

### Why

- senpi#2386: every session read the project scope, so every project gained an empty `<cwd>/.omo/` (or `.senpi/`) holding only a transient `hooks-state.json.lock`. With no directory there is no writer to exclude: writers create it before they lock.

### Why an extension could not handle it

- The fix is inside the builtin hooks extension's own storage.

### Expected merge conflict zones

- LOW: `read()` in `hooks/trust-storage.ts` between the snapshot fast path and the lock acquisition.

## 2026-09-24 - Pin the refreshed pi-* extension releases (senpi#2079)

### What changed

- `packages/coding-agent/src/core/extensions/builtin/external-versions.json`: every entry moves to the 2026-09-24 release (bash-timeout 0.1.2, gpt-apply-patch 0.1.3, todowrite 0.2.1, goal 0.3.1, websearch 0.4.0, webfetch 0.1.3, nested-agents-md 0.1.1, rules 0.2.0), and `anthropic-web-search` (pi-anthropic-web-search 0.1.1), `openai-web-search` (pi-openai-web-search 0.1.1) and `anthropic-bash` (pi-anthropic-bash 0.1.1) are recorded for the first time.
- `packages/coding-agent/scripts/sync-builtin-extensions.mjs`: the three single-file builtins join `MANUAL_PACKAGES`, so a manifest refresh keeps them.
- The three new entries need no code change. `anthropic-bash` matches upstream except the `ExtensionAPI` import. The web-search copies differ from upstream only where upstream loosens types for its `*` peer range (structural model records, `unknown` compat readers, bracket property access) and prefixes its status/widget keys; senpi reads the typed in-tree `Model` whose `compat` flags are schema-validated booleans, mirroring pi-ai's own `compat ?? endpoint` default, and keeps its unprefixed keys.
- Per-builtin ports are recorded in `rules/changes.md`, `websearch/changes.md`, `todotools/changes.md` and `goal/changes.md`; the in-sync builtins note it in their own tracker.

### Why

senpi#2079: the manifest is the record of which upstream release each vendored builtin corresponds to, and three vendored builtins were missing from it.

### Why an extension could not handle it

The manifest and sync script describe the builtin snapshots shipped in the binary.

### Expected merge conflict zones

- LOW in `external-versions.json` and `MANUAL_PACKAGES`.

## 2026-09-24 - Stop waits for background work that will wake the session (senpi#2077)

### What changed

- `packages/coding-agent/src/core/extensions/builtin/hooks/stop-lifecycle.ts` (new): owns the `Stop` dispatch that used to live in the `agent_end` handler of `hooks/index.ts`. It mirrors live `wake_source_state` counts off `pi.events` (every source except `ask-user`). An `agent_end` with a live source parks the built Stop input instead of dispatching it; a later `agent_start` drops the parked Stop (that turn's own end reports); when the live set drains to zero while the session is idle, a `STOP_DRAIN_GRACE_MS` (2 s, unref) timer dispatches the parked Stop unless a turn started or a message was queued in the meantime. `session_shutdown` drops everything. The Stop reentry tracker moved with it; `hooks/index.ts` calls `registerStopLifecycle` and `resetTurn()` on real user input.
- `packages/coding-agent/src/core/extensions/builtin/herdr/herdr-state.ts` / `herdr/index.ts`: the reporter subscribes to `wake_source_state` and folds every source into the state. `selectHerdrReport` reports `working` while any source is live and labels each one (`terminal-background-sessions`, `senpi-codemode`, `omo-dag`, `loop-guard-hard-stop` have friendly names; unknown sources render as `<count> <source>`); `terminal-monitors` and `senpi-task` are not relabelled because the monitor snapshot and the child-task count already carry them (the child count is the max of the polled records and the published count), and `ask-user` is left to the blocked state.
- `packages/coding-agent/test/suite/hooks-stop-background-work.test.ts` (new, real hooks.json + trust + child process): Stop held while a source is live and dispatched once on drain (fake `setTimeout` only around the drain, completion observed through the `entry_appended` stop-state entry); Stop at turn end when only `ask-user` is live; the wake turn's `agent_start` cancels the drain timer and that turn reports exactly one Stop; a wake turn that ends with the work still live keeps Stop held. `hooks-builtin-extension.test.ts` pins the new `agent_start` / `session_shutdown` registrations.
- `packages/coding-agent/test/suite/herdr-reporter-harness.ts` (extracted from `herdr-reporter.test.ts`, unchanged behavior) and `herdr-reporter-wake-sources.test.ts` (new): working through settlement with a live DAG run and idle on clear; stable multi-source message without double counting; ask-user ignored; malformed and repeated payloads ignored.
- `packages/coding-agent/test/suite/regressions/settled-idle-with-background-wake-source.test.ts`: pins that `ctx.isIdle()` still reads `true` at `agent_settled` while a wake source is live.

### Why

A user with a Stop-hook notifier, or many herdr panes, was told "the agent stopped" at every turn end, including turns that had just handed the session to a subagent, a DAG run, or a monitor - and on arrival there was nothing to do. `Stop` now means the session actually stopped. The drain timer exists because completion handlers publish their zero count and wake the session in the same tick in either order; without the grace the drain would fire Stop a moment before the wake turn fires it again. `ask-user` is the one source that means the user's turn, so it does not hold Stop, and the herdr reporter already shows it as `blocked`.

Two earlier shapes of this change were dropped: a `Notification` of `kind: "turn-settled"` fired at settlement while work was live added a ping at exactly the moment the user asked for silence and reached every bare `Notification` hook; and reporting `ctx.isIdle()` as false during `agent_settled` while a source was live postponed `config-reload`'s pending-reload flush and the `loop` builtin's deferred tick drain (both gate on `ctx.isIdle()` in their `agent_settled` handlers) for as long as any monitor stayed armed.

### Why an extension could not handle it

The Stop dispatch, its trust resolution and its reentry tracker are inside the hooks builtin, and the herdr reporter is the builtin that owns the pane's lifecycle report. Both already run in-process next to the bus the wake sources publish on; no core API changed.

### Expected merge conflict zones

- LOW in `packages/coding-agent/src/core/extensions/builtin/hooks/index.ts`: the removed `agent_end` block and the `registerStopLifecycle` / `resetTurn` wiring.
- LOW in `packages/coding-agent/src/core/extensions/builtin/herdr/index.ts` (one more subscription in `session_start`) and `herdr-state.ts` (new event variant, `selectHerdrReport` labels).
- LOW in `packages/coding-agent/CHANGELOG.md` under `## [Unreleased]` -> `### Changed`.

## 2026-09-24 - Recommended ladder reordered, provider lanes ranked per rung (senpi#2074)

### What changed

- `packages/coding-agent/src/core/extensions/builtin/recommended-models/index.ts`: `RECOMMENDED_DEFAULT_MODELS` is now `claude-opus-5-5` medium, `claude-fable-5-1` xhigh, `kimi-k3` max, `gpt-6-astra` xhigh, `gpt-6-sol` medium, `glm-5.3` max. `gpt-5.6-sol` and `glm-5.2` are no longer recommendations (both stay selectable). Each entry carries a third element, the ranked provider lanes (Claude `anthropic-subscription, anthropic, anthropic-api, github-copilot, opencode`; Kimi `kimi-coding, kimi-for-coding, moonshotai, opencode-go`; GPT `chatgpt-subscription, openai, github-copilot, opencode`; GLM `zai-coding-plan, opencode-go`), and `findAvailableRecommendation` picks the highest-ranked provider among the models whose canonical id matches. A shipped rung is served only by its ranked lanes; a `settings.recommendedModels` id outside the table has no ranking and any provider may serve it.

### Why

The product default is Claude first, then Kimi, then GPT, then GLM, and a machine holding both an Anthropic API key and the Claude subscription must land on the subscription lane rather than on whichever provider the registry happened to list first. Gateway aggregators (opengateway, openrouter, vercel-ai-gateway) and other resellers must never be pulled in by the default ladder; restricting a rung to its ranked lanes guarantees that, and tests pin both the gateway and the unranked-reseller case.

### Why an extension could not handle it

The shipped priority list is the binary default every session gets without a `settings.recommendedModels` override.

### Expected merge conflict zones

- MEDIUM in `packages/coding-agent/src/core/extensions/builtin/recommended-models/index.ts` around `RECOMMENDED_DEFAULT_MODELS` and `findAvailableRecommendation`: the entries are now 3-tuples.

## 2026-09-22 - Claude Opus 5.5 becomes the recommended Opus

### What changed

- `packages/coding-agent/src/core/extensions/builtin/recommended-models/index.ts`: `RECOMMENDED_DEFAULT_MODELS` carries `["claude-opus-5-5", "max"]` in the slot `["claude-opus-5", "xhigh"]` held (after `claude-fable-5-1`, before `glm-5.2`). Opus 5 stays a selectable model; it is no longer a recommendation.

### Why

Claude Opus 5.5 (2026-09-22) matches or beats Opus 5 at `high` while running at its own `medium`, and the product decision is to run it at `max` wherever Opus 5 ran at `xhigh`. A session that lands on an implicit Anthropic default should therefore pick 5.5 at `max` when it is authenticated.

### Why an extension could not handle it

The shipped priority list is the binary default every session gets without a `settings.recommendedModels` override.

### Expected merge conflict zones

- LOW in `packages/coding-agent/src/core/extensions/builtin/recommended-models/index.ts` around `RECOMMENDED_DEFAULT_MODELS`.

## 2026-09-22 - chatgpt-subscription provider id in the account and tier extensions (senpi#1989)

### What changed

- `packages/coding-agent/src/core/extensions/builtin/gpt-account.ts`: account commands resolve and label the provider under the new id.
- `packages/coding-agent/src/core/extensions/builtin/service-tier.ts`: the tier notices read "ChatGPT Subscription".
- `packages/coding-agent/src/core/extensions/builtin/oauth-login-interaction.ts`: the login interaction labels the provider by its new name.

### Why

The OpenAI subscription provider id was renamed from `openai-codex` to `chatgpt-subscription` (senpi#1989): the old id named a CLI rather than the thing a user signs in with. These modules resolve or display that provider id at runtime, so they move with it. The wire api id `openai-codex-responses` is deliberately NOT renamed - it names the dialect, not the provider - and neither are file names or module paths.

### Why an extension could not handle it

The provider id is resolved inside the package before any extension loads, and these call sites compare or render it while building requests and UI. An extension cannot rewrite an id the package has already used.

### Expected merge conflict zones

- `packages/coding-agent/src/core/extensions/builtin/gpt-account.ts`, against any other account-command change.

# Builtin extensions changes

## 2026-09-21 - Re-export the canonical question types from ask-user schema (#1931)

### What changed

- `packages/coding-agent/src/core/extensions/builtin/ask-user/schema.ts` re-exports `QuestionRequest` and `QuestionResponse` from `../../types.ts` instead of declaring textually identical local interfaces. `Question` and `QuestionOption` still derive from the imported `QuestionRequest`. Both `TODO(t3-merge)` markers are gone.

### Why

- One declaration of the question contract: the tool, the TUI dialog, the RPC bridge and every RPC client now read the same shape from the public extension API, and a future divergence is a type error rather than two silently different shapes. Type-only; no runtime diff.

### Why an extension could not handle it

- The duplicate lived inside this builtin's own module; only this builtin can stop declaring it.

### Expected merge conflict zones

- `packages/coding-agent/src/core/extensions/builtin/ask-user/schema.ts`: the removed interfaces at the top of the file.

## 2026-09-20 - Serve question card renderers without a registration (#1857 I4)

### What changed

- `packages/coding-agent/src/core/extensions/builtin/ask-user/render.ts` exports `askUserRenderers(toolName)`, the renderer pair for both question tool names, independent of whether the tools are registered.
- `packages/coding-agent/src/core/extensions/builtin/ask-user/tool.ts` gives the first attachment the full idle budget and a re-attachment only what the authoritative timer has left.
- Registration itself stays inside session-start synchronization: registering at load also activates a directly exposed tool, which would hand a `noTools` session a question tool it never asked for.

### Why

- A question card can stream while the registry holds no ask-user tools - during a reload, or in a session where ask-user is disabled - and would otherwise render as a raw argument dump. Its renderers do not depend on the registration, so the card no longer does either.

### Why an extension could not handle it

- This builtin owns the question tools and their renderers; no other extension can supply them for a card the host is already drawing.

### Expected merge conflict zones

- `packages/coding-agent/src/core/extensions/builtin/ask-user/render.ts`: renderer exports.
- `packages/coding-agent/src/core/extensions/builtin/ask-user/tool.ts`: attachment options.

## 2026-09-20 - Recover unsettled async questions after restart (#1857 I3)

### What changed

- `packages/coding-agent/src/core/extensions/builtin/ask-user/resume.ts` recovers accepted async calls without settlement evidence. It excludes durable terminal entries, delivered answer frames in older sessions, prior recovery records, and live pending registrations.
- `packages/coding-agent/src/core/extensions/builtin/ask-user/format.ts` exports the parser that inverts its answer formatter. Recovery and the answer chip consume the same grammar.

### Why

- An async tool result means acceptance, not completion. Recovery must distinguish unanswered requests from completed ones without replaying legacy answers.

### Why an extension could not handle it

- This builtin owns the session records and recovery dispatch. An outside extension would introduce competing registrations and delivery subscriptions.

### Expected merge conflict zones

- `packages/coding-agent/src/core/extensions/builtin/ask-user/resume.ts`: terminal-evidence scan and recovery dispatch.
- `packages/coding-agent/src/core/extensions/builtin/ask-user/format.ts`: shared answer-frame parser.

## 2026-09-20 - Report question reattachment failures (#1857 I2)

### What changed

- `packages/coding-agent/src/core/extensions/builtin/ask-user/tool.ts` turns a missing, throwing, or rejecting reload bridge into one orphaned outcome and one UI notice.

### Why

- Cancelling a failed reattachment silently leaves the model expecting an answer that can no longer arrive.

### Why an extension could not handle it

- The builtin owns the bridge promise and the single framed delivery; outside observers cannot safely settle it.

### Expected merge conflict zones

- `packages/coding-agent/src/core/extensions/builtin/ask-user/tool.ts`: fail and attach.

## 2026-09-20 - Preserve pending questions across reload (#1857 I1)

### What changed

- `packages/coding-agent/src/core/extensions/builtin/ask-user/extension.ts` detaches pending UI bridges on reload and reattaches them on session start.
- `packages/coding-agent/src/core/extensions/builtin/ask-user/registry.ts` retains the reattachment operations and draft options.
- `packages/coding-agent/src/core/extensions/builtin/ask-user/tool.ts` preserves the pending object, deadline, draft, and request ID while replacing the runner used for delivery. Old bridge responses cannot settle the replacement.
- `packages/coding-agent/src/core/extensions/builtin/ask-user/notify.ts` declares a terminal settlement entry. The lifecycle records async outcomes, including silent cancellations, for restart recovery.
- `packages/coding-agent/src/core/extensions/builtin/ask-user/resume.ts` leaves delivery to the pending lifecycle and avoids a second delivery subscription for a live request.
- A request that expires without a bound runner becomes terminal immediately, resolves its completion, leaves the pending registry, and notifies the live UI. Its outcome waits in memory for the next bound runner rather than using a torn-down API.

### Why

- Reload is a UI ownership change, not a dismissal. Recreating a pending question would reset its timeout and duplicate its arrival metadata.

### Why an extension could not handle it

- This is the builtin extension that owns the pending registry and answer delivery; an external extension cannot transfer that ownership.

### Expected merge conflict zones

- `packages/coding-agent/src/core/extensions/builtin/ask-user/extension.ts`: lifecycle handlers.
- `packages/coding-agent/src/core/extensions/builtin/ask-user/registry.ts`: pending entry interface.
- `packages/coding-agent/src/core/extensions/builtin/ask-user/tool.ts`: startQuestion bridge and completion ownership.
- `packages/coding-agent/src/core/extensions/builtin/ask-user/notify.ts`: settlement entry export.
- `packages/coding-agent/src/core/extensions/builtin/ask-user/resume.ts`: single-owner delivery.

## 2026-09-13 - Retain question headers for transcript replay (senpi#1645)

### What changed

- `packages/coding-agent/src/core/extensions/builtin/ask-user/notify.ts` declares the UI-only `ask-user:question` entry `{ requestId, headers }`. `ask-user/tool.ts` appends it once at fresh registration, after the existing-ID guard. It is ordinary custom-entry metadata, not an LLM message or a new question transport field.

### Why

- Existing timeout and dismissal answer frames omit their headers. Retaining a small display record lets the compact answer chip label those outcomes after restart without changing any model-facing text.

### Why an extension could not handle it

- The builtin owns the canonical request ID/header association at registration; the replay renderer only has persisted entries after the pending state is gone.

### Expected merge conflict zones

- `packages/coding-agent/src/core/extensions/builtin/ask-user/notify.ts`: event/entry exports; `packages/coding-agent/src/core/extensions/builtin/ask-user/tool.ts`: registration. `ask-user/format.ts` is unchanged, and tests prove custom metadata is absent from model context.

## 2026-09-13 - Publish per-request ask-user deadlines (senpi#1645)

### What changed

- `packages/coding-agent/src/core/extensions/builtin/monitor-state-event.ts` adds optional `WakeSourceStateItem.deadlineAtMs`. `packages/coding-agent/src/core/extensions/builtin/ask-user/tool.ts` publishes each authoritative pending deadline and re-emits wake state after async UI progress touches the idle timer.

### Why

- A pending count alone cannot tell the goal monitor which request expires first or that typing extended a deadline.

### Why an extension could not handle it

- The ask-user builtin owns the pending state machine and its progress callback; outside consumers do not have those authoritative deadlines.

### Expected merge conflict zones

- `packages/coding-agent/src/core/extensions/builtin/monitor-state-event.ts`: WakeSourceStateItem; `packages/coding-agent/src/core/extensions/builtin/ask-user/tool.ts`: emitWake and onProgress. Goal-side handling is tracked in `goal/changes.md`.

## 2026-09-13 - Fresh question arrivals and exactly-once blocked lifetime (senpi#1645)

### What changed

- `packages/coding-agent/src/core/extensions/builtin/ask-user/notify.ts` declares `ask-user:asked`; `ask-user/tool.ts` emits it and `herdr:blocked` after registration, reuses an existing per-session request ID, and emits the inactive signal from its guarded settlement path in both wait modes.
- `packages/coding-agent/src/core/extensions/builtin/ask-user/resume.ts` routes recovered disk calls through that same pending lifecycle, including orphaned outcomes, while retaining its original one-message delivery path and persisted recovery marker. Restart UI errors become explicit orphaned responses carrying the error, rather than losing it.
- `packages/coding-agent/src/core/extensions/builtin/hooks/index.ts` maps arrival and settlement bus events into distinct Notification kinds. Existing settlement-hook fixtures still assert every prior settlement payload; they now distinguish arrival commands and await outstanding handlers before teardown. Real arrival-command tests cover both wait modes.

### Why

- Every consumer needs one blocked lifetime per request, independent of whether a TUI, RPC or app-server resolves it. Replaying an existing request must not produce another arrival or a competing pending timer.

### Why an extension could not handle it

- The builtin already owns registration, authoritative timeout and answer delivery. Notification and status consumers cannot safely recreate those lifetimes from UI frames or final tool results.

### Expected merge conflict zones

- `packages/coding-agent/src/core/extensions/builtin/ask-user/tool.ts`: startQuestion registration/finish; `ask-user/resume.ts`: recovery dispatch; `ask-user/notify.ts`: event exports; `hooks/index.ts`: Notification subscriptions.

## 2026-09-13 - Expose authoritative ask-user idle deadlines (senpi#1645)

### What changed

- `packages/coding-agent/src/core/extensions/builtin/ask-user/registry.ts` adds the optional `QuestionDialogOptions.getDeadlineAtMs` getter. `packages/coding-agent/src/core/extensions/builtin/ask-user/tool.ts` supplies it from the pending state machine, so TUI countdowns display rather than own the idle timeout.

### Why

- Recreating a widget or expanding a request must not restart a separate competing timeout.

### Why an extension could not handle it

- These files implement the builtin's existing pending-state-to-UI handoff. The additive option keeps QuestionRequest and transport frames unchanged.

### Expected merge conflict zones

- `packages/coding-agent/src/core/extensions/builtin/ask-user/registry.ts`: QuestionDialogOptions; `packages/coding-agent/src/core/extensions/builtin/ask-user/tool.ts`: startQuestion options.

## 2026-09-11 - Partial ask-user answers resolve consistently

### What changed

- `packages/coding-agent/src/core/extensions/builtin/ask-user/pending.ts` accepts a non-empty
  partial answer map as `answered` and preserves the unanswered question ids.
- `packages/coding-agent/src/core/extensions/builtin/ask-user/format.ts` renders unanswered
  question headers for `answered` responses as well as comment-submitted responses.

### Why

- RPC previously kept a partial selection pending while app-server and desktop already allowed it,
  so the same user action had different outcomes depending on the connected surface.

### Why an extension could not handle it

- The pending state machine and result formatter are the builtin's shared contract used by every
  transport; an external extension cannot change their terminal resolution semantics.

### Expected merge conflict zones

- LOW in `ask-user/pending.ts` submit resolution and `ask-user/format.ts` status formatting.

## 2026-09-10 - Account display-name commands and generated-ID-only post-login naming (senpi#1495)

### What changed

- `packages/coding-agent/src/core/extensions/builtin/account-display-name.ts`: shared `rename <id> <display name...>` / `clear-name <id>` command handling plus optional naming after a committed-account receipt. Naming is offered only when the receipt reports `origin: "generated"`, so a provider flow that already prompted for the slot ID (Claude) does not produce a second name prompt. Blank or cancelled naming leaves login usable; invalid naming is reported separately from login success.
- `packages/coding-agent/src/core/extensions/builtin/account/index.ts` and `packages/coding-agent/src/core/extensions/builtin/gpt-account.ts`: expose the new actions and render safe `displayName (name)` labels while pin/remove remain ID-based. OpenAI add captures the login receipt rather than inspecting credentials or account ordering.

### Why

- `packages/coding-agent/src/core/extensions/builtin/account-display-name.ts`, `packages/coding-agent/src/core/extensions/builtin/account/index.ts` and `packages/coding-agent/src/core/extensions/builtin/gpt-account.ts`: multi-account users need readable labels without changing the identifiers responsible for routing and continuity, and must not be asked to name the same account twice in one login.

### Why an extension could not handle it

- `packages/coding-agent/src/core/extensions/builtin/account-display-name.ts`, `packages/coding-agent/src/core/extensions/builtin/account/index.ts` and `packages/coding-agent/src/core/extensions/builtin/gpt-account.ts` ARE the extension implementation over shared core storage and receipt APIs; no new core command registry behavior was added.

### Expected merge conflict zones

- LOW: `packages/coding-agent/src/core/extensions/builtin/account-display-name.ts` is new; command argument hints, list formatting and add/login handling in `packages/coding-agent/src/core/extensions/builtin/account/index.ts` and `packages/coding-agent/src/core/extensions/builtin/gpt-account.ts`.

## 2026-09-10 - A settled question aborts its dialog with the resolved status

### What changed

- `packages/coding-agent/src/core/extensions/builtin/ask-user/tool.ts`: `startQuestion`'s `finish()` now calls `controller.abort(response.status)` instead of a bare `controller.abort()`. The dialog controller is the only channel a still-waiting UI bridge has once the extension-side idle timer (`pending.ts`) settled the question, so the abort now names the terminal status - notably `timed_out`.

### Why

- The RPC bridge maps a bare abort onto `cancel()`, so an idle timeout was broadcast to every connection as `question_resolved{outcome:"cancelled"}` even though the tool result and the framed notice carried the timeout text. Making the extension's timer the authoritative one requires it to hand its outcome to the surface it aborts.

### Why an extension could not handle it

- This IS the builtin: the pending-question state machine and the dialog controller both live in `ask-user/tool.ts`.

### Expected merge conflict zones

- LOW: the tail of `finish()` in `ask-user/tool.ts`.

## 2026-09-10 - Async question delivery belongs to the ask-user builtin

### What changed

- `packages/coding-agent/src/core/extensions/builtin/ask-user/tool.ts`: for `waitForAnswer:false` questions `startQuestion` now attaches a delivery handler to the completion promise (it is still never awaited in `execute`, which keeps returning the acceptance result). When the question settles the new `deliverAnswer` helper sends `formatUserMessage(response, requestId, questions)` through `pi.sendUserMessage` with `deliverAs: "steer"` while a turn runs and `"followUp"` when `ctx.isIdle()` - a follow-up always triggers a turn, which is what wakes the model on the `timed_out` message. A `cancelled` response (dismissed, superseded, aborted, ask-user disabled, session closed) delivers nothing.

### Why

- Only the interactive TUI delivered async answers. The RPC and app-server question bridges ignore `opts.deliver`, so an answer - or the idle-timeout message - given over those surfaces was dropped and never reached the model. Owning delivery in the extension makes it surface-independent: a bridge only has to RESOLVE the question, and no surface can deliver it twice.

### Why an extension could not handle it

- The ask-user feature IS this builtin: the pending-question lifecycle, the framed-message formatter, and the completion promise all live in `ask-user/tool.ts`, and the delivery needs `pi.sendUserMessage` plus `ctx.isIdle()` from the extension runtime.

### Expected merge conflict zones

- LOW: `ask-user/tool.ts` - the new `deliverAnswer` helper above `emitWake` and the last statement of `startQuestion`.

## 2026-09-10 - Resume dangling question calls

### What changed

- `packages/coding-agent/src/core/extensions/builtin/ask-user/resume.ts` walks the current branch tail on `session_start` `resume`/`reload` for the newest `ask_user_question`/`request_user_input` tool call without a matching tool result. When `ctx.ui.question` exists it re-presents the original questions with a fresh idle timeout and delivers the answer as a framed user message; otherwise it delivers the `orphaned-after-restart` text once. `pi.appendEntry("ask-user:resumed", { toolCallId })` records the call so a later resume is a no-op.
- `packages/coding-agent/src/core/extensions/builtin/ask-user/extension.ts` invokes the resume hook from the existing `session_start` handler after tool-set sync, without awaiting the UI so later session_start handlers are not blocked.

### Why

- Pending question timers are not persisted. A process restart leaves a dangling tool call in the session JSONL; the model needs the question re-shown or an explicit orphaned result rather than a silent hang.

### Why an extension could not handle it

- The dangling call lives in the session the builtin already owns. Re-presenting it requires the same `ctx.ui.question` bridge and `ask-user:resumed` custom entry as the rest of the ask-user extension.

### Expected merge conflict zones

- LOW: new `resume.ts`. `extension.ts` `session_start` handler body.

## 2026-09-10 - Builtin question tool

### What changed

- `packages/coding-agent/src/core/extensions/builtin/index.ts` registers ask-user immediately after gpt-apply-patch.
- `packages/coding-agent/src/core/extensions/builtin/ask-user/{index,extension,family,tool,render,registry}.ts` adds family selection, direct tool definitions, blocking and async execution, cancellation and timeout guards, renderers, and a session-keyed pending registry. UI bridges own async user-message delivery and RPC capability decisions. The builtin registers `--no-ask-user` for CLI validation. Print/json and missing question bridges deactivate the tools; other modes delegate to the supplied bridge regardless of the legacy `hasUI` flag.

### Why

- `packages/coding-agent/src/core/extensions/builtin/index.ts` makes material clarification available by default with exactly one model-family variant active. The ask-user modules reuse the canonical schema, formatter, and pending state machine rather than duplicating their contracts.

### Why an extension could not handle it

- The feature is implemented as an extension. `packages/coding-agent/src/core/extensions/builtin/index.ts` must register it to ship by default; UI transports separately implement the existing optional question API.

### Expected merge conflict zones

- LOW: new ask-user modules. `packages/coding-agent/src/core/extensions/builtin/index.ts` import and ordered registry entry; no public extension type changes.

## 2026-09-10 - Extension logins own their abort controller (#1542)

### What changed

- `packages/coding-agent/src/core/extensions/builtin/oauth-login-interaction.ts`: `createExtensionLoginInteraction` no longer captures `ctx.signal` (the active run's abort signal). It creates its own `AbortController`, hands `controller.signal` to `modelRuntime.login` and binds every dialog to it (combined with the per-prompt `AuthPrompt.signal`). The login is cancelled only when the user dismisses one of its own dialogs (the controller aborts with `Error("Login cancelled")`) or when a later login for the same `providerId` supersedes it via a module-level pending-login map. A dialog released by the provider's own `AuthPrompt.signal` (callback server won the race) still rejects with `Login cancelled` without cancelling the login. `ExtensionLoginInteractionOptions` gains optional `providerId`.
- `packages/coding-agent/src/core/extensions/builtin/gpt-account.ts`: `/gpt-account add` passes `providerId: "openai-codex"`.

### Why

- Issue #1542: a `/gpt-account add` started while a response streamed was bound to that turn's controller, so Esc/steer/timeout on the response killed the browser login and surfaced it as a login failure.

### Why an extension could not handle it

- The interaction is the builtin account commands' own seam into `modelRuntime.login`; the signal it captures is decided here.

### Expected merge conflict zones

- LOW: both files are fork-only.

## 2026-09-08 - Shared monitor telemetry contract

### What changed

- `packages/coding-agent/src/core/extensions/builtin/monitor-state-event.ts`: state entries gain optional command/filter/persistent/deadlineMs/fireCount/lastFiredAtMs fields, and the new `terminal_monitor_ended` event has a shared payload type and boundary guard.

### Why

- `packages/coding-agent/src/core/extensions/builtin/monitor-state-event.ts` is the wire contract for observers rendering monitor details and retaining ended watches. Optional state fields preserve mixed-version consumers.

### Why an extension could not handle it

- `packages/coding-agent/src/core/extensions/builtin/monitor-state-event.ts` defines the shared seam, while the terminal builtin owns the actual registry and event emissions.

### Expected merge conflict zones

- LOW: `packages/coding-agent/src/core/extensions/builtin/monitor-state-event.ts` event constants, entry fields, and ended payload guard.

## Account commands relay OAuth login prompts through the extension UI (2026-09-08)

### What changed

- `packages/coding-agent/src/core/extensions/builtin/oauth-login-interaction.ts` (new): `createExtensionLoginInteraction(ctx, { providerLabel, openBrowser? })` builds the `AuthInteraction` an account command hands to `modelRuntime.login`. `select` prompts go to `ctx.ui.select` over the option labels and the chosen label is mapped back to the option id; `text`, `secret` and `manual_code` prompts go to `ctx.ui.input` with the provider's placeholder; every dialog carries the command signal combined with the per-prompt `AuthPrompt.signal`, and a dismissed or aborted dialog rejects with `Login cancelled`. `auth_url` events open the browser when `ctx.mode === "tui"` and always print the URL plus the provider's instructions; `device_code` events print the verification URL together with `Enter code: <userCode>`; `info` events print their links.
- `packages/coding-agent/src/core/extensions/builtin/gpt-account.ts`: `addAccount` uses the shared interaction instead of relaying every prompt to `ctx.ui.input(prompt.message)`; the factory accepts an optional `GptAccountExtensionDeps` (`openBrowser`) so tests can observe the browser launch.

### Why

- code-yeongyu/senpi#1485: `/gpt-account add` rendered `Select OpenAI Codex login method:` as an empty text input because the provider's `select` prompt was relayed as text, so the two login methods were never shown and an empty Enter reached the provider as `Unknown OpenAI Codex login method:`. The device-code flow printed the verification URL without the user code, and the browser flow told the user "A browser window should open" without opening one. `/login` already routes these prompts correctly (`core/auth-storage.ts` `handleLegacyPrompt`, `modes/rpc/login-prompts.ts`); the account commands now share one relay with the same rules.

### Why an extension could not handle it

- The commands live in the builtin registry and the relay sits between `modelRuntime.login` and the provider flow, a seam no user extension can interpose on.

### Expected merge conflict zones

- LOW: `gpt-account.ts` is fork-only; `oauth-login-interaction.ts` is new.

## Plugin-root containment resolves against the filesystem (2026-09-07)

### What changed

- `packages/coding-agent/src/core/extensions/builtin/hooks/safety.ts`: the two calls that build the plugin-root containment decision (`realTarget`, `realRoot`) resolve through `realpathSync.native`.
- `packages/coding-agent/src/core/extensions/builtin/hooks/plugin-manifest.ts`: the same for `resolveContainedPath`'s `realPath` and its `pluginRoot` comparand.
- The lexical pre-gates in both files are deliberately unchanged: they are syntactic checks over the declared path and are correct at that job.

### Why

- Node's JS-implemented `realpathSync` collapses a `..` inside a symlink target lexically, before following the symlink that segment sits behind. A hook target that walked back up through a symlinked directory inside the plugin root therefore resolved to a location reported as contained while the kernel opened a file outside the root, and the containment check accepted it. Measured on Linux and macOS: `realpathSync` answered `<root>/escape.mjs` while `readFileSync` on the same path returned the bytes of `<outside>/escape.mjs`. Corrective on Node; `dist/cli.js` is node-shebanged, so those are the default semantics on the CLI path. Behaviour-preserving on Bun, whose `realpathSync` already agrees with the kernel.

### Why an extension could not handle it

- The containment decision runs inside hook-manifest validation, before any extension can observe or veto a hook target, and it is the check that decides whether an extension's hook loads at all.

### Expected merge conflict zones

- LOW: two `realpathSync` lines in each validator; one-line changes with no signature or control-flow edits.

## Preserve explicit fast variants at session start (2026-09-05)

### What changed

- `packages/coding-agent/src/core/extensions/builtin/service-tier.ts`: when session startup receives a compatible `-fast` catalog variant, it still swaps to the base model but preserves the selected thinking level with a session-scoped setter and keeps fast mode enabled. Remembered tier derivation remains unchanged for non-`-fast` starts.

### Why

- Selecting a `-fast` model at startup previously lost both the requested thinking level and the priority service tier when the extension normalized the variant to its base model.

### Why an extension could not handle it

- The startup model normalization and session fast-mode state are owned by this built-in extension's `session_start` handler.

### Expected merge conflict zones

- LOW: `packages/coding-agent/src/core/extensions/builtin/service-tier.ts` and its focused regression tests.

## Recommend GPT-6 Astra ahead of GPT-5.6 Sol (2026-09-05)

### What changed

- `packages/coding-agent/src/core/extensions/builtin/recommended-models/index.ts`: insert `["gpt-6-astra", "high"]` immediately before `["gpt-5.6-sol", "medium"]` in `RECOMMENDED_DEFAULT_MODELS`. Astra is the new OpenAI flagship recommendation; Sol stays as the fallback. `canonicalModelId` is unchanged, so `gpt-6-astra-fast` still strips to `gpt-6-astra`.

### Why

- Sessions that land on an implicit OpenAI default should prefer GPT-6 Astra at thinking level `high` when `openai-codex/gpt-6-astra` (or a `-fast` variant) is authenticated, instead of stopping at GPT-5.6 Sol/`medium`. `packages/coding-agent/src/core/extensions/builtin/recommended-models/index.ts` is the shipped priority list for that auto-switch.

### Why an extension could not handle it

- The shipped default lives in `packages/coding-agent/src/core/extensions/builtin/recommended-models/index.ts`. A user extension or `settings.recommendedModels` override can change one machine, not the binary default every session gets without an override.

### Expected merge conflict zones

- LOW in `packages/coding-agent/src/core/extensions/builtin/recommended-models/index.ts` around `RECOMMENDED_DEFAULT_MODELS`. Keep `["gpt-6-astra", "high"]` immediately before `["gpt-5.6-sol", "medium"]`; do not reorder the other entries.

## Hooks trust-state reads fail open when the lock directory is not writable (2026-09-04)

### What changed

- `packages/coding-agent/src/core/extensions/builtin/hooks/trust-storage.ts`: `FileHookStateStorage.read()` still
  parses the on-disk snapshot lock-free. When that parse is empty or malformed and lock acquisition then fails with
  `EPERM`, `EACCES`, or `EROFS`, the reader now returns the same fail-open empty state already used for `ELOCKED`.
  `update()` is unchanged and still throws on permission errors.

### Why

- Sandboxed or read-only children (macOS seatbelt `deny file-write*`, bwrap `--ro-bind`, a read-only HOME) cannot
  mkdir the `hooks-state.json.lock` directory. That error used to propagate out of the tool_call hook and fail every
  tool call. A reader that cannot take a lock must not break tool execution; writers must still fail closed.

### Why an extension could not handle it

- The hooks builtin owns this persistence path and calls `storage.read()` on session_start, input, tool_call, and
  tool_result before any user extension can intercept the failure.

### Expected merge conflict zones

- LOW in `packages/coding-agent/src/core/extensions/builtin/hooks/trust-storage.ts` around `FileHookStateStorage.read`'s
  lock-acquisition catch. Keep `EPERM`/`EACCES`/`EROFS` fail-open on read only; writers must still throw.

## Loop-owned exposure for `schedule_wakeup` (2026-09-04)

### What changed

- `loop/tools.ts`: `registerLoopTools` registers `schedule_wakeup` with `exposure: "search"` and
  `allowLazyActivation: false`, so the tool is absent from the default active list and from the
  `tool_search` catalog. `SCHEDULE_WAKEUP_DESCRIPTION` keeps the clamp, idle-range, prompt-cache and
  fallback-heartbeat guidance and drops the monitor/`bash_output`/`kill_bash`/`task` waiting rule;
  `tick-prompt.ts`'s dynamic rule is that rule's single home.
- `loop/index.ts`: `syncScheduleWakeupActivation()` derives the wanted state from scheduler state
  (some `dynamic` entry whose phase is neither `ended` nor `suspended`) and calls `pi.setActiveTools`
  only when the active list disagrees. It runs at the top of `refreshStatus()` (every command,
  timer, tool, restore, and settle transition already ends there) and again in `dispatchTick`
  before `sendUserMessage`, so the tool is active before the tick turn reads its tool list.
- Tests: `loop-wakeup-tool.test.ts` pins the exposure contract and the trimmed description;
  `loop-extension.test.ts` pins activation on dynamic start, one entry across the tick lifecycle,
  retirement on stop, no activation for fixed loops, and re-activation on session restore;
  `regressions/3592-no-builtin-tools-keeps-extension-tools.test.ts` no longer lists the tool as
  resident.

### Why

- The tool is meaningful only inside a dynamic loop (every other call is a typed error), yet it
  shipped 234 o200k tokens of description on every turn of every session. Search exposure with
  loop-owned activation removes that cost without changing the loop contract: the dynamic tick
  prompt still names a callable tool.
- Lazy activation is disabled because a `tool_search` hit outside a loop would only activate a
  tool that errors; explicit `setActiveTools` from the loop extension is the one legitimate path.

### Why an extension could not handle it

- `loop` is a builtin registered for every session; the activation decision needs the loop
  scheduler's own state transitions (create, tick, settle, stop, suspend, restore), which only
  `loop/index.ts` observes. No public event exposes those transitions to a sibling extension.

### Expected merge conflict zones

- LOW: `loop/index.ts` around `refreshStatus`/`dispatchTick` and the `./tools.ts` import;
  `loop/tools.ts` description + registration object. Upstream has no `/loop` extension, so the
  zone is fork-only.

## OpenAI Codex OAuth account command (2026-09-03)

### What changed

- `gpt-account.ts` (new): `/gpt-account` is the dedicated OpenAI Codex OAuth account manager, mirroring the
  `/claude-account` action set. `add` runs an interactive `openai-codex` oauth login through
  `ctx.modelRegistry.modelRuntime.login` and emits `emitProviderAccountsChanged` so subscribed clients re-read the pool;
  `remove <name>`, `pin <name>` and `unpin` go through `credential-accounts.ts` (which emits on its own); the
  no-argument form lists every stored slot as `name | source | available|blocked` with the pin marked. Only names,
  sources and health are rendered, never key or token material.
- `index.ts`: registers `{ id: "gpt-account", factory: gptAccountExtension }` immediately after the provider-neutral
  `account` builtin, so the Codex lane keeps its own command name the way `claude-sdk-oauth` and `cursor-cli-oauth` do.

### Why

- The provider-neutral `/account` command lists, pins, unpins and removes accounts for any provider but has no `add`, so
  the only way to put a second `openai-codex` account into the pool was `/login openai-codex` - the shared write path
  that this same pass fixes for LAB-109. Codex users need the add/remove/pin surface that claude-sdk-oauth users already
  have from `/claude-account`, and keeping it in its own command leaves the Codex-specific login wiring (interactive
  prompt relay, auth-url notices) out of the provider-neutral command.

### Why an extension could not handle it

- The command has to exist for every session, which means being present in the `builtinExtensions` registry in
  `index.ts`; a user extension cannot insert itself there. It also drives `modelRuntime.login` and the coding-agent auth
  storage pool directly, and that login/persist seam is core state with no extension-visible hook between producing a
  credential and writing it.

### Expected merge conflict zones

- LOW: the import block and the `builtinExtensions` array in `index.ts`, where every new provider lane adds a line.
  `gpt-account.ts` itself is new and fork-only.

## Shared eval-only routing predicate for prompt surfaces (2026-09-03)

### What changed

- `eval-only-routing.ts` (new): `isEvalOnlyRouting(pi)` returns whether the session registry holds an `eval` tool, which is the session's own condition for withholding `bash`, `powershell`, `workflow` and `monitor` from the model's direct tool list. `terminal/extension.ts` and `bash-timeout/index.ts` both consume it when rendering their system-prompt sections.

### Why

- Two builtins must render the same call form for the same tools, and each re-deriving the condition invites them to drift apart. One predicate keeps both surfaces on the session's actual arming rule, and keeps eval-less child agents (`explore`, `librarian`) on the direct forms they can really call.

### Why an extension could not handle it

- The consumers are builtins whose prompt sections are appended before the agent loop; a user extension cannot rewrite another builtin's section.

### Expected merge conflict zones

- LOW: the module is new and fork-only.

## Hooks trust-state snapshots publish atomically for same-account application state (2026-08-31)

### What changed

- `packages/coding-agent/src/core/extensions/builtin/hooks/trust-storage.ts`: complete trust-state snapshots remain on a
  lock-free read path. After any malformed or empty read, the reader boundedly acquires the exact writer lock and
  re-reads while excluding writers. It returns a complete exclusive reread, returns fail-closed empty state when the
  exclusive reread is still malformed, and also fails closed without surfacing `ELOCKED` when a live writer outlasts
  the bounded acquisition window.
- `packages/coding-agent/src/core/extensions/builtin/hooks/trust-state-json.ts`: snapshot JSON parsing now reports
  completeness separately from the fail-closed empty state, allowing storage to retry only incomplete reads without
  changing trust parsing behavior.
- Serialized writers create a same-directory temporary snapshot, apply an ordinary same-account destination's numeric
  POSIX mode (or `0600` for a new file) with `chmod` after creation so process umask cannot mask it, and atomically
  publish it with rename. Hooks state is internal application state at `<agentDir>/hooks-state.json` or
  `<cwd>/.senpi/hooks-state.json`; externally reassigned ownership, supplementary-group ownership, named POSIX/macOS
  ACLs, and custom Windows DACLs are outside this storage contract.
- Failed publication removes the temporary snapshot. Operation failures remain unchanged when lock release succeeds,
  release-only failures propagate unchanged, and simultaneous failures become a flat causal `AggregateError`. Existing
  publication+cleanup entries precede the release failure.

### Why

- Concurrent session startup only reads hook trust state and must not fail because another process temporarily owns the
  writer lock. New writers publish by rename, but mixed-version deployments still include legacy writers that truncate
  the destination under the same lock before rewriting it. Sampling lock absence before and after an incomplete read is
  ABA-vulnerable: a legacy writer can acquire, truncate, publish, and unlock between both samples. Acquiring the writer
  lock after an incomplete read establishes a writer-excluding revalidation interval, making that ABA harmless without
  making complete reads contend. Applying the numeric mode after creation keeps ordinary same-account existing modes
  and the private new-file mode independent of process umask without claiming preservation of external security
  metadata.
- Cleanup and lock-release failures must not mask the operation that caused them. Flattened causal ordering preserves
  the actionable primary failure while retaining every later cleanup failure.
- Lock acquisition intentionally inherits proper-lockfile's `stale: 10_000` and `update: stale / 2` defaults. An
  actively refreshed lease gets ten bounded acquisition attempts and then fails closed on `ELOCKED`; stale recovery is
  proper-lockfile's inherited crash-recovery behavior. A writer suspended beyond that stale threshold has no stronger
  guarantee in this contract.

### Why an extension could not handle it

- The hooks builtin is the extension that owns this persistence implementation. Atomic filesystem publication, file
  modes, writer-lock coordination, and failure propagation occur inside its storage boundary before any hook event can
  run, so no separate extension hook can intercept or replace them safely.

### Expected merge conflict zones

- LOW in `packages/coding-agent/src/core/extensions/builtin/hooks/trust-storage.ts` around `FileHookStateStorage.read`
  and `FileHookStateStorage.update`, and in `trust-state-json.ts` around snapshot completeness parsing. Upstream edits to
  hook trust persistence should retain lock-free complete reads, writer-excluding bounded revalidation for incomplete
  reads, fail-closed `ELOCKED` exhaustion, same-directory atomic publication, ordinary same-account numeric-mode
  retention/default `0600`, the explicit exclusion of custom ownership/ACL/DACL preservation, and flat causal
  operation/cleanup/release errors.

## service-tier: clear the fast indicator when the session leaves the Codex family (2026-08-28)

### What changed

- `service-tier.ts` `model_select`: when session fast mode is on and the incoming model's `api` is not
  `openai-codex-responses`, the extension now drops its session flag and calls `pi.setSessionFastMode(false)`.
  Codex -> Codex switches are untouched, and the per-model `liveMemoryTier`/`liveMemoryKey` re-derivation that already
  ran on every switch is unchanged.

### Why

- `service_tier` is an OpenAI-family request field, so `before_provider_request` already refused to emit it after a hop
  to (for example) `anthropic/claude-opus-5`. The session flag, however, still fed `AgentSession.isFastModeActive()`,
  and through it the RPC `get_state.fastMode`, `effectiveServiceTier`, the `service_tier_changed` event, and the TUI
  lightning indicator - so the UI kept claiming fast for a model whose requests can never carry the tier. Fast mode
  stays a session intent across Codex models, and an incoming Codex model's remembered `"auto"` is still honored on the
  wire by `liveMemoryTier` rather than by clearing the display flag (clearing it there would also clear the session's
  inherited catalog `priority`, which `fast-mode-persistence.test.ts` pins as observable state).
- Coverage: `test/suite/regressions/stale-fast-mode-after-model-switch.test.ts` (Codex `/fast on` -> Anthropic
  `claude-opus-5` on a faux provider clears model/provider identity, `isFastModeActive()`, RPC `fastMode`,
  `effectiveServiceTier`, the last `service_tier_changed.fastMode`, and leaves the payload untouched; plus a control
  that a Codex sibling with no remembered preference keeps the indicator on).

### Why an extension could not handle it

- `service-tier` IS the builtin extension that owns the `/fast` session flag; the stale indicator originates in its own
  `model_select` handler, and only it knows whether the flag came from a session intent.

### Expected merge conflict zones

- LOW in `service-tier.ts` at the end of the `model_select` handler (one guard appended after the live-memory
  re-derivation); no other production file changes.

## Repository audit baseline for the builtin extensions tracker (2026-08-17)

### What changed

- This entry is the canonical inventory for the repository-wide changes.md audit (`scripts/audit-changes-md.mjs`, pin
  `914cf1472e715297caa30db4b9535d534a9eb718`). The audited production paths whose exact nearest tracker is this file:
  `packages/coding-agent/src/core/extensions/builtin/import-repro.ts` and
  `packages/coding-agent/src/core/extensions/builtin/redraws.ts` (both renamed out of upstream `.pi/extensions/`).
- Every other builtin extension and shared module in this directory is fork-only (absent from the pinned upstream
  tree) and exempt from the audit; their per-feature history lives in the dated entries below and in each extension's
  own `changes.md`.

### Why

- The audit requires every upstream-owned production divergence to be covered by one entry with all four canonical
  sections in its exact nearest tracker. The pre-existing entries below use flat bullets without canonical section
  headings, so both renamed paths were reported uncovered; this inventory closes that gap without rewriting accurate
  history.

### Why an extension could not handle it

- Tracker coverage is repository and release policy, not runtime behavior; it is enforced by repository scripts before
  any extension loader exists.

### Expected merge conflict zones

- NONE: this tracker is fork-only (upstream has no counterpart file); the inventory names pin-relative paths so it
  stays valid as entries below change.

## /loop builtin extension registered (2026-08-18)

### What changed

- `packages/coding-agent/src/core/extensions/builtin/index.ts`: one registration entry adds the fork-only `/loop`
  builtin extension (recurring and self-paced scheduled prompts, ported from Claude Code) to the builtin factory
  list. The extension itself lives entirely under `builtin/loop/**`; its design is documented in
  `builtin/loop/AGENTS.md`. Both paths are fork-only at pin `914cf1472e715297caa30db4b9535d534a9eb718` (upstream has
  no `builtin/` registry file or loop tree), so the audit exempts them; this entry records the registration
  divergence as feature history.

### Why

- The loop extension must be registered for every session like the other builtins (goal, todo, terminal), and the
  registration list in `builtin/index.ts` is the only file outside `builtin/loop/**` this feature touches.

### Why an extension could not handle it

- It is an extension; builtin registration is the one hook the extension cannot provide for itself, and
  `builtin/index.ts` is the only place builtins are wired into the loader.

### Expected merge conflict zones

- NONE: `builtin/index.ts` is fork-only (upstream has no counterpart file); the change is one import and one
  factory-list entry on adjacent lines.

## /tui redraw diagnostic relocated in-tree (2026-08-17)

### What changed

- `redraws.ts`: upstream's `.pi/extensions/redraws.ts` project extension is now the in-tree builtin
  `packages/coding-agent/src/core/extensions/builtin/redraws.ts` (registered from `builtin/index.ts`), and its
  `ExtensionAPI` import resolves relatively via `../types.ts` instead of the published
  `@earendil-works/pi-coding-agent` package.
- Behavior is unchanged: `/tui` renders one custom UI frame to read `tui.fullRedraws`, then notifies
  `TUI full redraws: <count>` — the diagnostic for how many full redraws the TUI has performed.

### Why

- The fork does not carry upstream's `.pi` project-extension directory; as a builtin the diagnostic ships with the
  agent and is registered for every session instead of depending on project-local discovery.

### Why an extension could not handle it

- It already is an extension; the tracked divergence is the file's location and import style, which only the
  repository layout controls.

### Expected merge conflict zones

- LOW: the `redraws.ts` import header (upstream still ships the file under `.pi/extensions/`); the command body is
  upstream-owned.

## Upstream .pi prompt-url-widget and TPS extensions relocated in-tree (2026-08-17)

### What changed

- `.pi/extensions/prompt-url-widget.ts` (deleted at the pin) lives on as the fork builtin
  `packages/coding-agent/src/core/extensions/builtin/prompt-url-widget.ts`, resolved through the global default
  extension factory fast path rather than `.pi` discovery; `DynamicBorder` now imports from the interactive-mode
  component (`../../../modes/interactive/components/dynamic-border.ts`) instead of the published package, and the
  GitHub security-advisory draft branch of the upstream widget was dropped (PR/issue prompt patterns remain).
- `.pi/extensions/tps.ts` (deleted at the pin) lives on as the fork builtin
  `packages/coding-agent/src/core/extensions/builtin/tps.ts`: assistant elapsed time is accumulated per
  `message_start`/`message_end` pair on the monotonic `performance.now()` clock, so a wall-clock jump backward can no
  longer suppress a valid TPS notice, and the turn notification uses the concise cache-hit form (entries below:
  2026-08-06, 2026-07-31).

### Why

- The fork does not carry upstream's `.pi` project-extension directory, and both widgets are expected in every
  session; the in-tree builtin/global-default surface keeps them pinned to the fork's runtime instead of drifting
  with a project-local checkout.

### Why an extension could not handle it

- Both already are extensions; the tracked divergence is the relocation of upstream-owned paths (deletion of
  `.pi/extensions/prompt-url-widget.ts` and `.pi/extensions/tps.ts` plus fork-only destination files), which only the
  repository layout controls.

### Expected merge conflict zones

- NONE in-tree: the destination files are fork-only. Upstream continues to evolve the `.pi` originals; on sync, port
  deliberate upstream fixes into the builtin copies rather than restoring the `.pi` files.

## Missing apply_patch extension seams (2026-08-17)

### What changed

- Records as tracker inventory the seams the `gpt-apply-patch` builtin compensates for because the host provides no
  extension hook there: there is no builtin-extension seam between app-server projection of a completed `apply_patch`
  result and its persistence into the session transcript, so completed-result retention is a fixed documented budget
  inside the tool (complete unified patches retained only up to 16 KiB per file; omission instead of an invalid
  partial diff — `gpt-apply-patch/changes.md`, 2026-08-02).
- Core consumers instead learned the tool's shape: compaction's `extractFileOpsFromMessage()` recognizes `apply_patch`
  calls and records patched paths as edited (compaction tracker, 2026-08-17), because no extension seam exposes a
  builtin tool's file mutations to core file-operation accounting.

### Why

- `apply_patch` deliberately replaces `edit`/`write` in the active tool set for eligible wire modes; host surfaces
  that assumed those core tools (projection, persistence, file-op extraction) need either a new seam or an explicit
  in-tool contract. The fork chose documented fixed contracts over host seams that would exist for exactly one
  builtin.

### Why an extension could not handle it

- These are seams the host would have to provide — a post-projection pre-persistence hook and core file-operation
  extraction; an extension cannot insert itself into a pipeline position the runner never dispatches.

### Expected merge conflict zones

- NONE: documents contracts in fork-owned builtin files (`gpt-apply-patch/`) and cross-references sibling trackers; no
  upstream file changes.

## cursor-cli-oauth: register the Cursor CLI fallback lane (2026-08-17)

- `index.ts` imports the `cursor-cli-oauth` extension and registers it in `builtinExtensions` beside `claude-sdk-oauth`, one `BuiltinExtensionFactory` entry: `{ id: "cursor-cli-oauth", factory: cursorCliOauthExtension }`.
- Registration is unconditional and probing-free: the factory registers the provider immediately with an offline static model catalog (the probe-backed catalog replaces it asynchronously) and reports executable/auth state through its oauth `check`, so the registry itself never blocks on, waits for, or conditions the entry on the external `cursor-agent` binary.
- Why beside `claude-sdk-oauth`: both are provider-lane extensions whose only ordering requirement is "present before model-catalog feeders observe them"; neither mutates another extension's state, so their relative order is not load-bearing (same slot as the existing entry).
- Positioning (plan addendum): the native Cursor provider (`cursor`, api2.cursor.sh protobuf transport shipped in v2026.8.16) stays the first-party primary path; this lane is the documented fallback for when the native path does not work well or Cursor's own agent harness is explicitly wanted.
- Why an extension boundary could not avoid this edit: `builtinExtensions` is a core-owned array with no self-registration hook - a builtin provider cannot join the registry from outside this file. This one entry is the lane's entire footprint here; all behavior lives under `cursor-cli-oauth/` (see that directory's `changes.md`/`AGENTS.md`; the display-name row is recorded in `core/changes.md`).
- Expected merge conflict zones: MEDIUM in `index.ts` at the import cluster and the registry array — every new builtin lane edits the same two hunks.

## service-tier: per-model /fast persistence across sessions (2026-08-16)

- `/fast [on|off]` now persists the choice per model in settings `modelServiceTiers` (global scope, nested-key write so concurrent sessions merge safely), so fast mode survives a restart instead of dying with the session. No-arg `/fast` keeps the established toggle UX; argument completions are `on` and `off`.
- `on` writes `${provider}/${id}: "priority"`; `off` writes an explicit `"auto"` — never a deleted key, because deletion silently re-inherits a catalog/`-fast` priority tier that the user just turned off.
- A `-fast` catalog variant and its base model are one choice to the user, so both read and write ONE key: `-fast` is normalized onto its base model through the existing `findBaseModel` helper, so `model` and `model-fast` can never hold contradictory preferences.
- `session_start` reads the memory (instead of unconditionally resetting to false): for `openai-codex-responses` models the flag is `remembered === "priority" || (remembered === undefined && ctx.serviceTier === "priority")` — a remembered `"auto"` wins over a catalog-inherited priority tier, and a model that is already served at priority (models.json entry, scoped pin) with nothing remembered starts fast. The flag is derived from the POST-swap model, so a `-fast` catalog variant is judged on the base model the user ends up on. Malformed/garbage values read back as `undefined` (never throw at startup). The existing `-fast` -> base model swap on start is unchanged.
- Tier precedence (request side): explicit scoped/favorite `:priority` pin > catalog compat `serviceTier` > `openai.serviceTier` (still applied in the non-Codex path). The per-model memory is not a step in `_resolveServiceTier`; it reaches the wire only for `openai-codex-responses` models via fast mode (session-start default, plus the `"auto"` suppression of a catalog-inherited priority). A pin is recognized as a priority tier the catalog does not explain (`ctx.serviceTier === "priority"` while `modelRegistry.getServiceTier(model) !== "priority"`), which covers favorite pins too — scanning `scopedModels` alone would miss them. Under a pin, `/fast off` notifies `Fast mode is fixed by the active model selection's priority tier.` and writes nothing. Non-Codex models keep `Fast mode is only available for OpenAI Codex models.`
- The memory is applied in the extension layer (it owns the fresh settings read) rather than cached in `AgentSession._resolveServiceTier`: caching there would survive a same-session `/fast off` (no model switch to re-resolve) and leak an inherited priority onto the wire. `AgentSession.setSessionFastMode(false)` instead clears the cached priority tier for codex-response models when that priority is INHERITED from the catalog (never when it is a `:priority` pin), so a same-session `/fast off` takes effect immediately on both the badge and the wire; `_resolveServiceTier` itself is unchanged apart from its doc. The extension additionally tracks the live memory tier (per base key, RE-DERIVED on `model_select` for the incoming model — read that model's own memory rather than dropping the previous model's, so switching away and back in one session cannot resurrect a catalog-inherited priority the user turned off) to suppress a CATALOG-EXPLAINED priority in `before_provider_request` after `/fast off`; the suppression requires `modelRegistry.getServiceTier(model) === "priority"` so a config-time `:priority` pin (resolved before `session_start`, hence live alongside a remembered `"auto"`) still reaches the wire — the same pin-vs-catalog discriminator `applyFastMode` uses to refuse `/fast off`.
- Exports a single reusable entry point `applyFastMode(ctx, enabled)` (plus `getRememberedServiceTier` / `resolveServiceTierMemoryModel` / `CODEX_RESPONSES_API`); todo 11's RPC `set_fast_mode` will call the same function so persistence and normalization exist once.
- Coverage: new `test/suite/fast-mode-persistence.test.ts` (16 cases — restart on/off, on->restart->off->restart->on, same-session off wire effect, no-arg toggle, bad argument, completions, `-fast` normalization to one key, explicit-auto beats catalog priority (+ control), config-time pin keeps the wire tier despite a remembered auto, remembered auto survives a switch away and back, malformed memory, stale memory, scoped-pin block, favorite-pin block, non-Codex, nested-key concurrent write) and `test/suite/fast-mode-manual-qa.test.ts` (real-handler manual-QA probe writing `task-10-manual-qa.txt`). `test/suite/service-tier-extension.test.ts`: "drops on restart" became "carries into a new session, drops only on `/fast off`"; the old "catalog flex wins over session fast" case now asserts the memory-over-catalog precedence (`/fast on` outranks a catalog `flex`), with an un-toggled control keeping `flex`. Regression fences: `test/model-runtime-catalog-service-tier.test.ts`.
- Expected merge conflict zones: LOW in `service-tier.ts` (session_start + handler rewrite + before_provider_request); LOW in `agent-session.ts` at `setSessionFastMode` (clear-on-off) — `_resolveServiceTier` itself is untouched.

## reasoning: capability-aware /reasoning and /efforts commands (2026-08-16)

- New builtin `reasoning/` registers `/reasoning [on|off]` (the on/off axis) and `/efforts [minimal|low|medium|high|xhigh|max]` (the effort ladder). Registered next to `service-tier`: both are read-the-active-model command surfaces that only notify, so their relative order is not load-bearing.
- Behavior branches on `classifyReasoningCapability(model)` (`core/thinking-levels.ts`), never on model ids or `thinkingFormat`. Each invocation re-classifies `ctx.model`, so a mid-session model switch is honored immediately and no capability is cached:
  - `none` — `/reasoning on` and both `/efforts` forms answer `Model <provider/id> does not support reasoning.`; `/reasoning off` is an idempotent `Reasoning: off.`
  - `always-on` — `/reasoning off` answers `Reasoning cannot be disabled for <provider/id>.`
  - `on-off` — `/efforts` answers `Reasoning effort is not configurable for <provider/id>; this model supports on/off only. Use /reasoning on or /reasoning off.`
  - `graded` — the full ladder, with `xhigh`/`max` offered only when the catalog says the model has them.
- `/reasoning on` restores, in order: this model's persisted `modelLastOnThinkingLevels` entry, a legacy non-off `modelThinkingLevels` entry, the global `defaultThinkingLevel`, then `medium` — always clamped to a supported non-off level. `/reasoning off` persists the effective `off` state without erasing the companion level, so the same off/on sequence restores identically before and after restart; no session-scoped fallback map remains.
- No-arg forms notify status only and never open a selector, so both commands work headless and over RPC. No `/thinking` alias is registered.
- Effort completions are dynamic: the ladder is read from the live model (tracked via `session_start`/`model_select`, since completion callbacks receive only a prefix) and suppressed entirely for non-graded models.
- Coverage: `test/suite/reasoning-commands.test.ts` (41 cases) pins every user-facing string verbatim across all four capability classes, plus malformed input (wrong case, extra args, unicode, whitespace-only, `off` as an effort) and a mid-session model switch.
- Expected merge conflict zones: LOW in `builtin/index.ts` at the import block and the registration array entry after `service-tier`.

## loop-guard: hard escalation uses the existing pre-tool and system-abort APIs (2026-08-17)

- Loop-guard moved to the first builtin slot and now combines its
  `tool_execution_start` observation with the existing vetoable `tool_call`
  hook. Two ignored identical-loop reminders arm blocking after the current
  turn; three blocked repeats claim a shared wake-source lease, show a
  transcript/UI warning, and interrupt with a system abort. Settlement then
  triggers a hidden recovery message as a fresh provider user-role turn and
  releases the lease when that turn starts. Similar/cycle warnings remain
  non-blocking.
- The implementation stays extension-only: no `types.ts`, runner, agent-loop,
  or public extension API changes. Existing error-result and system-abort
  contracts preserve active Goals; shared wake-source plus continuation-hold
  events prevent immediate and timer-driven duplicate Goal recovery.
- Why the registration move is required: `ExtensionRunner.emitToolCall`
  returns on the first blocker. Repeated calls must be stopped before
  settings-configured PreToolUse hooks and permission prompts repeat their own
  work.
- Coverage: focused loop-guard hard-escalation and Goal-isolation suites,
  saturation detector coverage, package TypeScript, and real CLI QA.
- Expected merge conflict zones: MEDIUM in `builtin/index.ts` at the first
  registration slot; LOW in the loop-guard directory and focused tests; NONE
  in public APIs or Goal production code.

## import-repro: guard /ir against mid-run and mid-compaction dispatch (2026-08-09)

- Extension commands now dispatch immediately inside `AgentSession.prompt()` (immediate-extension-commands plan), including while a run is streaming and while compaction is active. `/ir` replaces the live session through `ctx.switchSession()`, which aborts the in-flight turn without confirmation and — during compaction — fire-and-forget aborts the compaction task and disposes the session while that task is still unwinding (`agent-session-runtime.ts` `teardownCurrent` -> `abort()` -> `dispose()`).
- The `/ir` handler now refuses with a warning notification (`/ir is unavailable while the agent is working`) when `ctx.isIdle()` is false or `ctx.isCompacting?.()` is true; idle behavior is unchanged, and the guard sits above argument validation so no fetch/write/switch work starts.
- Why a per-handler guard instead of a core gate: the mid-turn audit of all builtin commands found only session-replacing `/ir` unsafe under immediate dispatch; the rest are read-only/UI, append-only (`appendCustomEntry` does not bump the message revision and survives compaction as a branch ancestor), host-guarded (`ctx.reload()` vetoes streaming and compaction), or defended by core design (model and tool-set changes invalidate/abort compaction deliberately). Verdict table: `.omo/evidence/task-3-immediate-extension-commands.md`.
- Coverage: `test/suite/import-repro-builtin-extension.test.ts` asserts the notify+return path while streaming and while compacting, plus an idle passthrough control.
- Expected merge conflict zones: LOW in `import-repro.ts` at the top of the `/ir` handler; LOW in `import-repro-builtin-extension.test.ts` around the new probe helpers.

## tps: concise turn cache-hit notice (2026-08-06)

- The turn-completion TPS notification now renders
  `TPS <rate> tok/s. Cache hit <rate>%, <seconds>s` instead of repeating raw
  output, input, cache-read/write, and total-token counters.
- Cache hit is aggregated across every assistant message completed in the
  agent turn, using the same denominator as the lower footer:
  `cacheRead / (input + cacheRead + cacheWrite)`. A turn notice should describe
  the whole turn, rather than only the last assistant message within it.
- Why an extension change: `tps.ts` already owns the transient notification,
  receives the complete turn's messages through `agent_end`, and can compute
  the metric without widening the public extension context or changing the
  persistent footer.
- Coverage: `test/suite/tps-extension.test.ts` pins a multi-message 70.0% hit
  rate, a zero-read 0.0% edge, monotonic elapsed time, and exclusion of
  tool/permission waits.
- Expected merge conflict zones: LOW in `tps.ts` around the usage aggregation
  and notification string; LOW in `tps-extension.test.ts`.

## notice: shared transcript notice kit (2026-08-04)

- New internal module `src/core/extensions/notice/` (`spec.ts`, `box.ts`, `adapters.ts`) owns the loop-guard visual family as a shared widget: a `NoticeSpec` contract (title/tone/why/extra/expandedLine), `buildNoticeBox`, and `noticeMessageRenderer`/`noticeEntryRenderer` adapters.
- loop-guard, goal cache-warm, and the shared rule-activation renderer (project-rules + ttsr activations) now delegate to the kit with visual parity; their existing renderer suites pass unmodified.
- Reconciled with the concurrent rule-activation work below: this branch initially added a dedicated `ttsr-injection` entry renderer, but rule-activation records already give ttsr interventions a durable box, so that duplicate was dropped and `rule-activation/renderer.ts` now renders through the kit instead.
- Interactive fallback transitions (`retry_fallback_*`, `server_fallback_aborted`) render through `buildNoticeBox` via `InteractiveMode.showNoticeBox`, which sanitizes every line with `sanitizeTuiErrorMessage` (preserving the OSC/control-strip invariant the exhausted-error path relied on).
- Why not an extension API addition: the kit is an internal module imported like `retry-fallback/*` helpers; `types.ts` is untouched. Expected merge conflict zones: LOW (new directory plus one import per consumer).

## rule-activation: shared project-rules and TTSR notices (2026-08-04)

- Added `rule-activation/` as a presentation-only builtin module with a typed discriminated activation contract, defensive persisted-data parser, custom-entry append/registration helpers, and a compact/expandable Box/Text renderer.
- Project-rules and TTSR both register the same renderer so either extension still works when loaded alone. Project-rules records successful dynamic tool-path matches; TTSR records committed remediation while preserving its separate persistence entry and hidden model nudge.
- Why shared code is required: the two engines retain incompatible discovery, matching, deduplication, and remediation semantics, but the TUI needs one stable durable-entry contract instead of engine-specific raw transcript text.
- Coverage: `test/rules-before-agent-start.test.ts`, `test/ttsr/extension-wiring.test.ts`, and `test/suite/rule-activation-renderer.test.ts`.
- Expected merge conflict zones: the new `rule-activation/` directory and the small registration/append seams in `rules/index.ts` and `ttsr/index.ts`. Do not fold engine policy into the shared module during conflict resolution.

## service-tier: enable fast mode for Codex API extension providers (2026-08-03)

- `/fast` now checks the model's `openai-codex-responses` API capability instead
  of requiring the built-in `openai-codex` provider id. Extension providers
  such as `codex-pool` can therefore use the same session-level
  `service_tier: "priority"` path without shadowing the stock command.
- Non-Codex providers remain unchanged and still receive the existing warning.
- Coverage: `test/suite/service-tier-extension.test.ts` registers a
  `codex-pool` model on the Codex responses API, toggles `/fast` on and off,
  and verifies both the session indicator and the corresponding addition and
  removal of `service_tier: "priority"` in the emitted request payload.
- Expected merge conflict zones: LOW in `service-tier.ts` at the two Codex
  eligibility guards; LOW in `service-tier-extension.test.ts`.

## tps: monotonic elapsed-time source for assistant intervals (2026-07-31)

- `tps.ts` now derives assistant-message elapsed time from the monotonic
  `performance.now()` clock instead of wall-clock `Date.now()`. A wall-clock
  jump backward (NTP skew or manual time change) between `message_start` and
  `message_end` previously produced a non-positive `Date.now() - start`
  interval, which the `> 0` guard dropped, suppressing a valid TPS notice.
- Preserved: the stream-open start timestamp is still recorded at
  `message_start`; `finishActiveAssistantTiming` still runs at every
  `message_start`/`message_end`/`agent_end` so tool and permission waits stay
  excluded; the output numerator, notification text, and the `agent_start`
  reset behavior are unchanged.
- Coverage: `test/suite/tps-extension.test.ts` adds a deterministic regression
  where one second of fake monotonic time elapses but wall time is moved
  backward between `message_start` and `message_end`; the existing lockstep
  fake-timer case still pins TPS/token/elapsed text.
- Expected merge conflict zones: LOW in `tps.ts` around the two
  `performance.now()` call sites; NONE in the public extension API.

## loop-guard: tool-call loop detection with steered reminders (2026-07-31)

- New builtin extension `loop-guard` (registered before `config-reload`; MCP stays last)
  that watches the pure `tool_execution_start` stream and steers a
  `<system-reminder>` CustomMessage into the running turn on three loop shapes:
  identical calls (trailing run >= 3 of byte-identical tool+canonical-args),
  near-identical same-tool runs (>= 5 calls at mean adjacent bigram-Dice >= 0.85),
  and cyclic rotations (period 2..6 repeated >= 3 times). Each kind gets its own
  reminder prompt; a shared gate re-fires only at 2x the last notified count and
  resets on `session_start` / real user input.
- TUI notice via `pi.registerMessageRenderer("loop-guard:notice", ...)` in the goal
  cache-warm Box style. Threshold rationale (gemini-cli / OpenHands prior art plus a
  400-session local corpus) is recorded in `loop-guard/changes.md` and `policy.ts`.
- Tests: `test/suite/loop-guard-detectors.test.ts` and
  `test/suite/loop-guard-extension.test.ts` (fake-pi harness, zero tokens).
- Expected merge conflict zones: LOW in `builtin/index.ts` (one import + one array
  entry before `config-reload`); NONE in `types.ts` (no public API change).

## service-tier: mirror the Codex fast toggle into the session indicator (2026-07-31)

- The session toggle added on 2026-07-31 lived only inside this extension, so no host surface could
  tell that fast mode was on. It now calls `pi.setSessionFastMode()` on every toggle and clears the
  flag on `session_start`, which is what lights the TUI footer's lightning indicator.
- `test/suite/service-tier-extension.test.ts` asserts `session.isFastModeActive()` across the
  toggle and the `session_start` reset.
- Expected merge conflict zones: LOW in `service-tier.ts` around the no-variant toggle branch and
  the `session_start` handler.

## service-tier: `/fast` toggles a session priority tier on subscription Codex models (2026-07-31)

- Fixes issue #545 and reverses the conclusion of the 2026-07-30 entry below. `/fast`
  on an `openai-codex` model has no `-fast` catalog sibling to switch to, and the
  previous change turned that into a "priority tier is not available on a ChatGPT
  subscription" notice. That premise was wrong.
- Measured with a live ChatGPT Pro token:
  `chatgpt.com/backend-api/codex/models?client_version=0.145.0` (originator
  `codex_cli_rs`) advertises
  `service_tiers: [{ id: "priority", name: "Fast", description: "1.5x speed, increased usage" }]`
  and `additional_speed_tiers: ["fast"]` for gpt-5.6-sol/terra/luna, gpt-5.5 and
  gpt-5.4 (empty for gpt-5.4-mini and gpt-5.3-codex-spark). The first-party Codex
  CLI 0.145.0, routed through a logging proxy on subscription OAuth, sends
  `service_tier: "priority"` in the `POST /backend-api/codex/responses` body.
- The earlier "served at normal tier" reading came from the SSE echo, which is not
  a confirmation channel: `response.created` reports `auto` and
  `response.completed` reports `default` whether `priority` was sent or nothing was.
- The no-variant branch now toggles a session-scoped priority tier that the
  existing `before_provider_request` handler injects, so `/fast` reports
  `Fast mode enabled: <model>` and the next Codex request carries
  `service_tier: "priority"`. The tier is session-only (never persisted) and
  resets on `session_start`; an explicit model/scoped tier still wins.
- `test/suite/service-tier-extension.test.ts` replaces the "clear no-op" case with
  the toggle assertion on the payload, and covers a mid-session switch to another
  Codex model keeping the tier, a hop to a non-OpenAI model dropping it,
  explicit-tier precedence, and the `session_start` reset.
- Expected merge conflict zones: LOW in `service-tier.ts` around the
  `sessionFastMode` flag, the no-variant branch, and the
  `before_provider_request` tier resolution.

## service-tier: explain why `/fast` is unavailable on a subscription (2026-07-30)

- Fixes the misleading notice reported in issue #499. `/fast` is registered only
  for `openai-codex`, but `generate-models.ts` emits `-fast` priority variants
  only for the direct `openai` provider, so no Codex model ever has a target and
  the command could only ever answer "Fast mode is not supported for
  openai-codex/<model>" — which reads as a per-model gap rather than a
  plan-level limitation.
- Generating the missing Codex variants would be wrong. Measured against
  `chatgpt.com/backend-api/codex/responses` with a live ChatGPT Pro
  subscription: `service_tier: "priority"` and `"default"` both return HTTP 200
  and the response echoes `"auto"`, while `"auto"`, `"flex"` and `"scale"` are
  rejected with HTTP 400 `Unsupported service_tier`. The backend allowlists
  `priority` but serves it at normal tier, and
  `getServiceTierCostMultiplier()` would still bill it at 2.5x for gpt-5.5
  (2x elsewhere) — so synthesising variants would inflate reported cost for
  unchanged service.
- The no-variant branch now states that priority tier is unavailable on a
  ChatGPT subscription and that it requires API-key billing on the `openai`
  provider, where `-fast` variants already exist and `/fast` works.
- `test/suite/service-tier-extension.test.ts` asserts the notice explains the
  subscription limitation and no longer blames the model.
- Expected merge conflict zones: LOW in `service-tier.ts` around the
  `FAST_UNAVAILABLE_ON_SUBSCRIPTION` constant and the no-variant branch.

## service-tier: add `/fast` for OpenAI Codex (2026-07-29)

- `service-tier.ts` registers `/fast` only for the `openai-codex` provider.
  Enabling resolves the active model's compatible `-fast` catalog sibling,
  switches the current session to it, and derives priority mode from that
  selected model's `upstreamModelId` plus `serviceTier` metadata.
- Disabling restores the compatible base catalog model. `session_start` also
  restores the base model when a session opens on a fast variant, so the command
  remains session-scoped and never rewrites persisted model defaults.
- Models without a compatible priority variant and non-Codex providers receive
  clear no-op notifications.
- The shared service-tier payload injector now covers
  `openai-codex-responses`; explicit payload tiers remain authoritative.
- `test/suite/service-tier-extension.test.ts` covers session reset, both model
  switches, upstream request model plus priority tier, provider/model gating,
  non-Codex payloads, and explicit-tier preservation.
- Expected merge conflict zones: MEDIUM in `service-tier.ts` around the command
  and `before_provider_request` handler.

## resumption channels + goal: source-keyed liveness contract (2026-08-08, supersedes 2026-07-28)

- New `resumption-channel-event.ts` defines the internal `resumption_channel_state` pi-event as a full snapshot for one open-set `source`: `{source, activeCount, channels?}`. Sources are strings rather than an enum so terminal monitors, background bash, detached evals, senpi tasks, and future producers can share the contract without central registration.
- Goal stores one count per source and writes each incoming snapshot to that key. Legacy `terminal_monitor_state` and generalized `resumption_channel_state` emissions both write `"terminal-monitor"`, making dual emission idempotent: a count of two remains two and is never summed to four.
- Immediate-versus-delayed continuation, system-abort recovery, timer eligibility, wait labels, and stall context use the total across source keys. Timer cancellation and toolless-streak reset occur only when that total transitions from positive to zero; one source draining while another remains live has no zero-transition side effect.
- Goal subscribes at extension factory/construction scope rather than inside `session_start`, and keeps both subscriptions until disposal. `start()` clears prior-session counts. Every emitter must therefore publish transitions while live and re-emit its full current snapshot on `session_start` after Goal has reset, so the new session cannot inherit stale counts or miss live channels.
- Scheduled/resumed pi-events and `goal-cache-warmup` entries retain backward-compatible `activeMonitorCount` (terminal monitors only) and add `channelCounts` for the source-keyed snapshot. No public `ExtensionContext` or RPC protocol type changed.
- Expected merge conflict zones: emitters in sibling-owned terminal/task/eval modules; LOW in Goal continuation telemetry and wait presentation; NONE in `extensions/types.ts`.

## bash-timeout: beyond-max routing to run_in_background + monitor (2026-07-28)

- `bash-timeout/timeout.ts` `buildBashTimeoutPrompt()`: the beyond-max bullet no longer teaches
  "run them in the background via tmux or a similar mechanism" — it now routes to
  `run_in_background: true` with the decisive output watched via `monitor`. The old advice
  directly contradicted TERMINAL_PROMPT_SECTION ("do NOT use tmux"), which is appended to the
  same system prompt immediately after this section (builtin #11 → #12), and contradictions
  destabilize instruction following more than missing detail.
- `test/suite/bash-timeout-extension.test.ts`: the "references tmux as the escape hatch" pin is
  replaced by the new contract (run_in_background + monitor present, tmux absent).
- Expected merge conflict zones: LOW — fork-owned `timeout.ts` prompt string and its test.

## Remove the /sessions session-observer HUD (2026-07-26)

- Deleted the `session-observer/` builtin (11 files: `index`, `loader`, `overlay`, `overlay-format`, `scanner`, `text`, `transcript`, `transcript-entries`, `transcript-format`, `types`) and its three vitest suites (`session-observer-picker`, `session-observer-overlay`, `session-observer-scanner`).
- `builtin/index.ts`: dropped the `sessionObserverExtension` import and the `{ id: "session-observer", factory: sessionObserverExtension }` entry from `builtinExtensions`.
- `core/keybindings.ts`: removed the `app.sessions.observe` keybinding (interface entry, the `ctrl+s` default binding, and the `observeSessions` alias). `ctrl+s` is freed and intentionally not rebound.
- `modes/interactive/interactive-mode.ts`: removed the `app.sessions.observe` -> `/sessions` action handler and the `/hotkeys` row that advertised "Observe session transcripts".
- `AGENTS.md` and the root `README.md` extension table: dropped the `session-observer` row and renumbered the subsequent entries (26 -> 25 in-tree extensions).
- `docs/keybindings.md`: dropped the `app.sessions.observe` row.
- `utils/changes.md`: corrected the stale `shortenPath()` note that claimed it backed the `/sessions` HUD picker; `shortenPath()` itself stays (other consumers remain).
- Neo (the Go TUI) shipped a native port of the same HUD; it was removed in lockstep to satisfy the repo-wide "no /sessions HUD source" contract: `internal/ui/builtinext/{observer,observer_overlay,observer_viewer,observer_test,transcript,transcript_decode,transcript_render}.go`, the `ResolveSessionsCommandOutcome` resolver and its tests, the `app.sessions.observe` keybinding definition/scope/migration/registry-test entries, the qaharness `observer` scenario, the welcome-menu entry that advertised it, the `/sessions` command in the bridge `get_commands` testdata, and the `task-14-session-observer-tail` visual-claims manifest entry plus its triplet.
- Why: user-requested cleanup. The HUD duplicated `/resume`'s session-picking surface and the `ctrl+s` chord collided with the more useful `app.session.toggleSort` / `app.models.save` chords that already bind `ctrl+s` in other scopes.

## 2026-10-17 - /account marks a slot of the other login kind as unused (#3486)

### What changed

- `packages/coding-agent/src/core/extensions/builtin/account/index.ts`: `statusOf` shows `unused (other login kind; switch with /login)` for an account summarized as unused.

### Why

- `packages/coding-agent/src/core/extensions/builtin/account/index.ts`: the list showed a never-used API key slot under an OAuth login as available (#3486 review).

### Why an extension could not handle it

- `packages/coding-agent/src/core/extensions/builtin/account/index.ts` is the built-in `/account` command.

### Expected merge conflict zones

- `packages/coding-agent/src/core/extensions/builtin/account/index.ts`: `statusOf`.
