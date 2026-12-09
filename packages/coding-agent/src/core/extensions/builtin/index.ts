import type { ExtensionFactory } from "../types.ts";
import accountExtension from "./account/index.ts";
import acpExtension from "./acp/index.ts";
import anthropicBashExtension from "./anthropic-bash/index.ts";
import anthropicSubscriptionExtension from "./anthropic-subscription/index.ts";
import anthropicWebSearchExtension from "./anthropic-web-search/index.ts";
import askUserExtension from "./ask-user/index.ts";
import bashTimeoutExtension from "./bash-timeout/index.ts";
import btwExtension from "./btw/index.ts";
import stopExtension from "./stop/index.ts";
import cacheKeepAliveExtension from "./cache-keepalive/index.ts";
import chatReplyScrubExtension from "./chat-reply-scrub/index.ts";
import compactionExtension from "./compaction/index.ts";
import configReloadExtension from "./config-reload/index.ts";
import cursorCliOauthExtension from "./cursor-cli-oauth/index.ts";
import diffExtension from "./diff.ts";
import filesExtension from "./files.ts";
import goalExtension from "./goal/index.ts";
import gptAccountExtension from "./gpt-account.ts";
import gptApplyPatchExtension from "./gpt-apply-patch/index.ts";
import handoffHintExtension from "./handoff-hint/index.ts";
import helpExtension from "./help/index.ts";
import herdrExtension from "./herdr/index.ts";
import historySearchExtension from "./history-search/index.ts";
import hooksExtension from "./hooks/index.ts";
import imageGenExtension from "./imagegen/index.ts";
import killGuardExtension from "./kill-guard/index.ts";
import credentialProxyExtension from "./credential-proxy/index.ts";
import importReproExtension from "./import-repro.ts";
import jobWidgetsExtension from "./job-widgets/extension.ts";
import lookAtExtension from "./look-at/index.ts";
import loopExtension from "./loop/index.ts";
import loopGuardExtension from "./loop-guard/index.ts";
import mcpExtension from "./mcp/index.ts";
import modelFallbackExtension from "./model-fallback/index.ts";
import mistralSubExtension from "./mistral-sub/index.ts";
import movedPathGuardExtension from "./moved-path-guard/index.ts";
import nestedAgentsMdExtension from "./nested-agents-md/index.ts";
import openaiImageGenExtension from "./openai-image-gen/index.ts";
import openaiWebSearchExtension from "./openai-web-search/index.ts";
import permissionSystemExtension from "./permission-system/index.ts";
import promptPresetExtension from "./prompt-preset/index.ts";
import promptUrlWidgetExtension from "./prompt-url-widget.ts";
import reasoningExtension from "./reasoning/index.ts";
import recommendedModelsExtension from "./recommended-models/index.ts";
import redrawsExtension from "./redraws.ts";
import relocateSessionExtension from "./relocate-session/index.ts";
import repositoryIdentityExtension from "./repository-identity.ts";
import piRulesExtension from "./rules/index.ts";
import scheduleExtension from "./schedule/index.ts";
import serviceTierExtension from "./service-tier.ts";
import sessionLivenessExtension from "./session-liveness/index.ts";
import terminalExtension from "./terminal/index.ts";
import todowriteExtension from "./todotools/index.ts";
import toolPairGuardExtension from "./tool-pair-guard/index.ts";
import toolSearchExtension from "./tool-search/index.ts";
import tpsExtension from "./tps.ts";
import ttsrExtension from "./ttsr/index.ts";
import vertexModelGardenExtension from "./vertex-model-garden/index.ts";
import videoInExtension from "./video-in/index.ts";
import webfetchExtension from "./webfetch/index.ts";
import websearchExtension from "./websearch/index.ts";
import { globalDefaultExtensionIds } from "./global-default-extension-ids.ts";

export interface BuiltinExtensionFactory {
	id: string;
	factory: ExtensionFactory;
	/** Internal builtins this one needs; the loader loads them whenever this one is selected. */
	requires?: readonly string[];
	/**
	 * Not selectable: `enabledBuiltinExtensions` / `disabledBuiltinExtensions` never name it. It loads exactly when a
	 * selected builtin `requires` it, at its own position in this list.
	 */
	internal?: true;
}

export { globalDefaultExtensionIds };

export const globalDefaultExtensionFactories = {
	diff: diffExtension,
	files: filesExtension,
	"prompt-url-widget": promptUrlWidgetExtension,
	tps: tpsExtension,
} satisfies Record<(typeof globalDefaultExtensionIds)[number], ExtensionFactory>;

export const builtinExtensions: BuiltinExtensionFactory[] = [
	// Loop guard owns the first veto opportunity so repeated calls never re-run hooks or permission prompts.
	{ id: "loop-guard", factory: loopGuardExtension },
	// Ahead of hooks and permission-system: a path the desktop moved is refused before any hook runs or prompt asks.
	{ id: "moved-path-guard", factory: movedPathGuardExtension },
	// Beside moved-path-guard for the same reason: a signal it refuses never reaches a hook or a permission prompt.
	{ id: "kill-guard", factory: killGuardExtension },
	// Withholds declared credentials before any tool can spawn a child; the proxy starts at session start.
	{ id: "credential-proxy", factory: credentialProxyExtension },
	{ id: "hooks", factory: hooksExtension },
	{ id: "permission-system", factory: permissionSystemExtension },
	{ id: "gpt-apply-patch", factory: gptApplyPatchExtension },
	// Internal, required by herdr and todowrite. Ahead of every builtin that publishes liveness (ask-user is the
	// first), so its session_start fold is listening before any owner re-publishes its state there, whichever of
	// its consumers is selected; behind the guards and policy above, which keep the first veto.
	{ id: "session-liveness", factory: sessionLivenessExtension, internal: true },
	{ id: "ask-user", factory: askUserExtension },
	{ id: "herdr", factory: herdrExtension, requires: ["session-liveness"] },
	{ id: "imagegen", factory: imageGenExtension },
	// Follows imagegen so the native injector's bypass wiring observes the registered client tool.
	{ id: "openai-image-gen", factory: openaiImageGenExtension },
	{ id: "prompt-preset", factory: promptPresetExtension },
	// Follows prompt-preset (both key on the prompt surface) so later message_end handlers see the scrubbed reply.
	{ id: "chat-reply-scrub", factory: chatReplyScrubExtension },
	{ id: "todowrite", factory: todowriteExtension, requires: ["session-liveness"] },
	{ id: "redraws", factory: redrawsExtension },
	{ id: "anthropic-web-search", factory: anthropicWebSearchExtension },
	{ id: "anthropic-bash", factory: anthropicBashExtension },
	{ id: "openai-web-search", factory: openaiWebSearchExtension },
	{ id: "service-tier", factory: serviceTierExtension },
	// Sits beside service-tier: both are capability-aware model-control commands that only read
	// the active model and notify; neither mutates payloads, so relative order is not load-bearing.
	{ id: "reasoning", factory: reasoningExtension },
	{ id: "model-fallback", factory: modelFallbackExtension },
	{ id: "recommended-models", factory: recommendedModelsExtension },
	{ id: "bash-timeout", factory: bashTimeoutExtension },
	// Terminal follows bash-timeout so its injected default reaches the PTY bash, and follows
	// anthropic-bash so mutual-exclusion (companion step-aside) is evaluated after it registers.
	{ id: "terminal", factory: terminalExtension },
	// Beside terminal, the main host of its jobs; terminal reaches it only through the session registry, so order is not load-bearing.
	{ id: "job-widgets", factory: jobWidgetsExtension },
	{ id: "tool-pair-guard", factory: toolPairGuardExtension },
	{ id: "compaction", factory: compactionExtension },
	{ id: "history-search", factory: historySearchExtension },
	{ id: "help", factory: helpExtension },
	{ id: "import-repro", factory: importReproExtension },
	{ id: "repository-identity", factory: repositoryIdentityExtension },
	{ id: "websearch", factory: websearchExtension },
	{ id: "webfetch", factory: webfetchExtension },
	{ id: "video-in", factory: videoInExtension },
	{ id: "look-at", factory: lookAtExtension },
	{ id: "nested-agents-md", factory: nestedAgentsMdExtension },
	{ id: "rules", factory: piRulesExtension },
	{ id: "goal", factory: goalExtension },
	// One stop for everything the session owns (oh-my-openagent#14390); owners answer `session_stop`, so order is not load-bearing.
	{ id: "stop", factory: stopExtension },
	{ id: "loop", factory: loopExtension },
	// Durable counterpart of `loop`: writes job files a separate `senpi schedule run` fires later.
	{ id: "schedule", factory: scheduleExtension },
	{ id: "cache-keepalive", factory: cacheKeepAliveExtension },
	// After cache-keepalive: its warm pings move the cache expiry the hint waits for.
	{ id: "handoff-hint", factory: handoffHintExtension },
	// Asks the session's host to continue it on another computer; without a host it only answers "stay here".
	{ id: "relocate-session", factory: relocateSessionExtension },
	{ id: "ttsr", factory: ttsrExtension },
	{ id: "btw", factory: btwExtension },
	// Delegation tool beside btw: spawns an external ACP agent per call and returns its answer.
	{ id: "acp", factory: acpExtension },
	// Provider-neutral account listing; sits before the provider lanes so their
	// dedicated commands (claude-account, cursor accounts) keep their own names.
	{ id: "account", factory: accountExtension },
	{ id: "gpt-account", factory: gptAccountExtension },
	{ id: "claude-sdk-oauth", factory: anthropicSubscriptionExtension },
	// Registers unconditionally and reports executable/auth state through its oauth check, so it stays beside the other provider lane.
	{ id: "cursor-cli-oauth", factory: cursorCliOauthExtension },
	// Provider-only lane beside the other provider registrations; no hooks, so order is not load-bearing.
	{ id: "vertex-model-garden", factory: vertexModelGardenExtension },
	// Mistral Vibe subscription lane over vibe-acp; provider-only like vertex-model-garden.
	{ id: "mistral-sub", factory: mistralSubExtension },
	// Config reload follows settings-dependent builtins so reloads rebuild their resolved settings before catalog feeders observe them.
	{ id: "config-reload", factory: configReloadExtension },
	// Shared catalog wiring loads before MCP, which feeds its tools into the shared catalog as the final builtin.
	{ id: "tool-search", factory: toolSearchExtension },
	// Keep MCP last so its eventual provider-payload tap observes all co-resident builtin mutations.
	{ id: "mcp", factory: mcpExtension },
];
