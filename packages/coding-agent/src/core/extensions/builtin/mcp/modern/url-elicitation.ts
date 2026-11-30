import { stripVTControlCharacters } from "node:util";
import type { McpMrtrPresentation } from "../../../../mcp-mrtr-presentations.ts";
import { bindMcpFormPresented } from "../../../../mcp-form-types.ts";
import { openBrowser } from "../../../../../utils/open-browser.ts";
import type { MrtrInputResponse } from "./elicitation.ts";

export type UrlElicitationResponse = { action: "accept" | "decline" | "cancel" };
export type McpInputResponse = MrtrInputResponse | UrlElicitationResponse;
/** Declared only where a human-facing host can show both the form and the URL consent dialogs. */
export const MCP_ELICITATION_FORM_AND_URL = { elicitation: { form: {}, url: {} } } as const;

const MAX_URL_LENGTH = 2048;
const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);
const inert = (value: string) =>
	stripVTControlCharacters(value).replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, "");

/**
 * The only URLs senpi offers to open: https, or http on a loopback host, without userinfo and at most 2,048
 * characters. Returns the parsed URL whose ASCII `href` (punycode host) is what the user sees and what opens.
 */
export function parseElicitationUrl(value: unknown): URL | undefined {
	if (typeof value !== "string" || value.length > MAX_URL_LENGTH) return undefined;
	let url: URL;
	try {
		url = new URL(value);
	} catch {
		return undefined;
	}
	if (url.username !== "" || url.password !== "") return undefined;
	if (url.protocol === "https:") return url;
	return url.protocol === "http:" && LOOPBACK_HOSTS.has(url.hostname) ? url : undefined;
}

/**
 * URL-mode consent: shows the requesting server, its message, the full URL and its host, and opens the URL in the
 * system browser only after the user chooses Open. senpi never fetches the URL and never hands it to the model.
 */
export async function collectUrlConsent(
	presentation: Pick<McpMrtrPresentation, "ui" | "signal" | "admit" | "presented">,
	serverLabel: string,
	params: { message: string; url: URL },
	signal: AbortSignal,
): Promise<UrlElicitationResponse> {
	const combined = AbortSignal.any([signal, presentation.signal]);
	const opts = { signal: combined, ephemeral: true };
	bindMcpFormPresented(opts, presentation.presented);
	const prompt = [
		`MCP server: ${inert(serverLabel)}`,
		inert(params.message),
		`Open this URL in your browser: ${params.url.href}`,
		`Host: ${params.url.host}`,
	].join("\n");
	try {
		const chosen = combined.aborted
			? undefined
			: await presentation.ui.select(prompt, ["Open", "Decline", "Cancel"], opts);
		if (combined.aborted || chosen === undefined) return { action: "cancel" };
		presentation.admit?.();
		if (chosen === "Decline") return { action: "decline" };
		if (chosen !== "Open") return { action: "cancel" };
		openBrowser(params.url.href);
		return { action: "accept" };
	} finally {
		bindMcpFormPresented(opts, undefined);
	}
}
