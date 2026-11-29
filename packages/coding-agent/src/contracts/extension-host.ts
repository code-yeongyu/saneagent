/**
 * Contracts for hosting extensions outside a full session (senpi#7691): building an extension's `pi` exactly as the
 * engine does, the extension-event forwarding plane of split local/hand sessions, the command names an extension must
 * not shadow, the tool-search catalog rule, and the ask-user tool whose result shape question gates wrap.
 */
export { loadExtensionFromFactory } from "../core/extensions/loader.ts";
export { EXTENSION_EVENTS_PLANE, serveExtensionEvents } from "../core/extensions/two-sided-forwarding.ts";
export { createLooplessHandScopes } from "../modes/rpc/remote-executor-scope.ts";
export type { LooplessHand, LooplessHandOptions } from "../modes/rpc/remote-executor-scope.ts";
export { BUILTIN_SLASH_COMMANDS, type BuiltinSlashCommand } from "../core/slash-commands.ts";
export { BUILTIN_EXTENSION_COMMAND_NAMES } from "../core/extensions/builtin/command-names.ts";
export { ToolSearchService } from "../core/extensions/builtin/tool-search/service.ts";
export type { ToolInfo } from "../core/extensions/types.ts";
export { type AskUserState, createAskUserTool } from "../core/extensions/builtin/ask-user/tool.ts";
export type { AskUserVariant } from "../core/extensions/builtin/ask-user/schema.ts";
