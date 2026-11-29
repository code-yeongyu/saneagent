/**
 * MCP contracts an embedder depends on (senpi#7691): the rule that decides whether a server declaration loads, the
 * reader that defines a valid MCP config file, and the service whose attach lifecycle outlives `session_start`.
 */
export type { LoadMcpConfigOptions, ResolvedMcpConfig } from "../core/extensions/builtin/mcp/config-schema.ts";
export { validateMcpServerDeclaration } from "../core/extensions/builtin/mcp/config-schema.ts";
export { loadMcpConfig } from "../core/extensions/builtin/mcp/config.ts";
export { getMcpService, type McpService } from "../core/extensions/builtin/mcp/service.ts";
