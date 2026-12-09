import { Text } from "@earendil-works/pi-tui";
import { type Static, Type } from "typebox";
import { redactResolvedReferenceValues } from "../../../config-reference-redaction.ts";
import type { ToolDefinition } from "../../types.ts";
import type { McpToolDetails } from "./expose/register.ts";
import { applyMcpOutputGuard } from "./guard/output-guard.ts";
import { noteMcpListAccess } from "./notifications.ts";
import type { McpResourceServer } from "./resources.ts";

const ListTemplatesParams = Type.Object({
	server: Type.Optional(Type.String({ description: "Restrict to one MCP server name." })),
});

export type McpResourceTemplatesTool = ToolDefinition<typeof ListTemplatesParams, McpToolDetails | undefined, unknown>;

export function createMcpResourceTemplatesTool(servers: () => readonly McpResourceServer[]): McpResourceTemplatesTool {
	return {
		name: "mcp_list_resource_templates",
		label: "List MCP resource templates",
		description:
			"List URI templates of resources exposed by connected MCP servers. Fill in a template's {variables} and read the URI with mcp_read_resource.",
		parameters: ListTemplatesParams,
		executionMode: "parallel",
		async execute(_id, params: Static<typeof ListTemplatesParams>) {
			const scoped = servers().filter((entry) => params.server === undefined || entry.server === params.server);
			for (const entry of scoped) noteMcpListAccess(entry.connection, ["resourceTemplates"]);
			const lines = scoped.flatMap((entry) =>
				entry.resourceTemplates.map((template) => {
					const label = template.title ?? template.name;
					const description = template.description ? `: ${template.description}` : "";
					const mime = template.mimeType ? ` (${template.mimeType})` : "";
					return `- ${entry.server} ${template.uriTemplate} - ${label}${mime}${description}`;
				}),
			);
			const text = lines.length === 0 ? "No MCP resource templates available." : lines.join("\n");
			const guarded = await applyMcpOutputGuard([{ type: "text", text: redactResolvedReferenceValues(text) }], {
				agentDir: scoped[0]?.agentDir,
				artifacts: scoped[0]?.artifacts,
				outputGuard: scoped[0]?.outputGuard,
				server: params.server ?? "*",
			});
			const guardedText = guarded
				.map((block) => ("text" in block && typeof block.text === "string" ? block.text : ""))
				.join("\n");
			return {
				content: [{ type: "text", text: guardedText }],
				details: {
					preview: `${lines.length} template(s)`,
					server: params.server ?? "*",
					tool: "mcp_list_resource_templates",
				},
			};
		},
		renderCall(args, theme) {
			return new Text(
				theme.fg("toolTitle", theme.bold(`mcp_list_resource_templates ${args.server ?? ""}`.trim())),
				0,
				0,
			);
		},
	};
}
