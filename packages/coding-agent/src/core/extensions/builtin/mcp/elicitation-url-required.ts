import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { isRecord } from "./modern/form-schema.ts";
import { type McpInputResponse, parseElicitationUrl } from "./modern/url-elicitation.ts";
import { physicalMcpClient } from "./request-origin.ts";
import type { McpToolResult } from "./tool-contracts.ts";

type UrlConsent = (message: string, url: URL) => Promise<McpInputResponse | undefined>;

const URL_ELICITATION_REQUIRED = -32042;
const consents = new WeakMap<Client, UrlConsent>();

export function registerLegacyUrlConsent(client: Client, consent: UrlConsent): void {
	consents.set(client, consent);
}

/**
 * Answer a legacy `URLElicitationRequiredError` (-32042) from a tool call: show each requested URL through the
 * consent dialog, then tell the model the call needs a retry once the user finishes. Returns undefined when the
 * error is not a well-formed -32042 or no human can answer, so the caller keeps the original error.
 */
export async function answerUrlElicitationRequired(client: Client, error: unknown): Promise<McpToolResult | undefined> {
	if (!isRecord(error) || error.code !== URL_ELICITATION_REQUIRED || !isRecord(error.data)) return undefined;
	const consent = consents.get(physicalMcpClient(client));
	const entries = error.data.elicitations;
	if (!consent || !Array.isArray(entries) || entries.length === 0) return undefined;
	const requests: Array<{ message: string; url: URL }> = [];
	for (const entry of entries) {
		const url = isRecord(entry) && entry.mode === "url" ? parseElicitationUrl(entry.url) : undefined;
		if (!url || !isRecord(entry) || typeof entry.message !== "string") return undefined;
		requests.push({ message: entry.message, url });
	}
	for (const request of requests) {
		const answer = await consent(request.message, request.url);
		if (answer === undefined) return undefined;
		if (answer.action !== "accept")
			return toolText(
				"The MCP server needs the user to complete a step in the browser before this tool can run, and the user did not continue. The tool call did not run.",
			);
	}
	return toolText(
		"The MCP server needs the user to complete a step in the browser before this tool can run. The user was sent to complete it. Retry this tool call after the user confirms the step is done.",
	);
}

function toolText(text: string): McpToolResult {
	return { content: [{ type: "text", text }], isError: true };
}
