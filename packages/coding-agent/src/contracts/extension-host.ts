/**
 * Contracts for hosting extensions outside a full session (senpi#7691): building an extension's `pi` exactly as the
 * engine does, the extension-event forwarding plane of split local/hand sessions, the command names an extension must
 * not shadow, the tool-search catalog rule, and the ask-user tool whose result shape question gates wrap.
 */
/** @public package entry `@code-yeongyu/senpi/extension-host`, read by an embedder (oh-my-openagent) */
export { loadExtensionFromFactory } from "../core/extensions/loader.ts";
/** @public package entry `@code-yeongyu/senpi/extension-host`, read by an embedder (oh-my-openagent) */
export { EXTENSION_EVENTS_PLANE, serveExtensionEvents } from "../core/extensions/two-sided-forwarding.ts";
/** @public package entry `@code-yeongyu/senpi/extension-host`, read by an embedder (oh-my-openagent) */
export { createLooplessHandScopes } from "../modes/rpc/remote-executor-scope.ts";
/** @public package entry `@code-yeongyu/senpi/extension-host`, read by an embedder (oh-my-openagent) */
export type { LooplessHand, LooplessHandOptions } from "../modes/rpc/remote-executor-scope.ts";
/** @public package entry `@code-yeongyu/senpi/extension-host`, read by an embedder (oh-my-openagent) */
export { BUILTIN_SLASH_COMMANDS, type BuiltinSlashCommand } from "../core/slash-commands.ts";
/** @public package entry `@code-yeongyu/senpi/extension-host`, read by an embedder (oh-my-openagent) */
export { BUILTIN_EXTENSION_COMMAND_NAMES } from "../core/extensions/builtin/command-names.ts";
/** @public package entry `@code-yeongyu/senpi/extension-host`, read by an embedder (oh-my-openagent) */
export { ToolSearchService } from "../core/extensions/builtin/tool-search/service.ts";
/** @public package entry `@code-yeongyu/senpi/extension-host`, read by an embedder (oh-my-openagent) */
export type { ToolInfo } from "../core/extensions/types.ts";
/** @public package entry `@code-yeongyu/senpi/extension-host`, read by an embedder (oh-my-openagent) */
export { type AskUserState, createAskUserTool } from "../core/extensions/builtin/ask-user/tool.ts";
/** @public package entry `@code-yeongyu/senpi/extension-host`, read by an embedder (oh-my-openagent) */
export type { AskUserVariant } from "../core/extensions/builtin/ask-user/schema.ts";
