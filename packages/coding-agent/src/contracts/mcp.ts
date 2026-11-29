/**
 * MCP contracts an embedder depends on (senpi#7691): the rule that decides whether a server declaration loads, the
 * reader that defines a valid MCP config file, and the service whose attach lifecycle outlives `session_start`.
 */
/** @public package entry `@code-yeongyu/senpi/mcp`, read by an embedder (oh-my-openagent) */
export type { LoadMcpConfigOptions, ResolvedMcpConfig } from "../core/extensions/builtin/mcp/config-schema.ts";
/** @public package entry `@code-yeongyu/senpi/mcp`, read by an embedder (oh-my-openagent) */
export { validateMcpServerDeclaration } from "../core/extensions/builtin/mcp/config-schema.ts";
/** @public package entry `@code-yeongyu/senpi/mcp`, read by an embedder (oh-my-openagent) */
export { loadMcpConfig } from "../core/extensions/builtin/mcp/config.ts";
/** @public package entry `@code-yeongyu/senpi/mcp`, read by an embedder (oh-my-openagent) */
export { getMcpService, type McpService } from "../core/extensions/builtin/mcp/service.ts";
