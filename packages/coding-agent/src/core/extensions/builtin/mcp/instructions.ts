import type { McpService } from "./service.ts";

const MAX_INSTRUCTIONS_CHARS = 4000;

/**
 * Rebuilds the instructions block a session's system prompt carries from the servers that session declares
 * (senpi#3001), so one session never sees a peer's server instructions. Without a session id, the merged view.
 */
export function refreshMcpInstructionsForSession(service: McpService, sessionId?: string): void {
	service.setMcpInstructions(buildMcpInstructionsBlock(service, sessionId), sessionId);
}

export function injectMcpInstructions(
	service: McpService,
	systemPrompt: string,
	sessionId?: string,
): string | undefined {
	const instructions = service.getMcpInstructions(sessionId);
	if (instructions.length === 0) return undefined;
	if (systemPrompt.includes(instructions)) return undefined;
	return `${systemPrompt}\n\n${instructions}`;
}

function buildMcpInstructionsBlock(service: McpService, sessionId: string | undefined): string {
	const blocks: string[] = [];
	for (const snapshot of service.getServerSnapshots(sessionId)) {
		const connection = service.getConnection(snapshot.name);
		const instructions =
			connection?.state === "connected"
				? connection.client.getInstructions()
				: service.getCachedInstructions(snapshot.name);
		if (instructions === undefined || instructions.length === 0) continue;
		blocks.push(formatInstructionsBlock(snapshot.name, instructions));
	}
	return blocks.join("\n\n");
}

function formatInstructionsBlock(serverName: string, instructions: string): string {
	const escapedServerName = escapeXml(serverName);
	const cappedInstructions = instructions.slice(0, MAX_INSTRUCTIONS_CHARS);
	const escapedInstructions = escapeXml(cappedInstructions);
	return `<mcp_instructions server="${escapedServerName}">\n${escapedInstructions}\n</mcp_instructions>`;
}

function escapeXml(value: string): string {
	return value
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/"/g, "&quot;")
		.replace(/'/g, "&apos;");
}
