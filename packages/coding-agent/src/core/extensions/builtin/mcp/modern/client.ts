import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { APP_NAME, APP_TITLE, VERSION } from "../../../../../config.ts";
import {
	type McpElicitationUiProvider,
	configureMcpElicitation,
	legacyMcpFormEligible,
	mcpClientCapabilities,
} from "../elicitation.ts";
import { loadMcpSdkClient } from "../sdk.lazy.ts";
import { mcpElapsedClock } from "../wrap.ts";
import { installModernRequestAdapter, type ModernProtocolState } from "./request.ts";
import type { ModernClientInfo } from "./wire.ts";

/** The running application as servers see it: `initialize` and every modern request carry this (D-37). */
export function mcpClientInfo(): ModernClientInfo {
	return { name: APP_NAME, title: APP_TITLE, version: VERSION };
}

export interface McpRequestClientOptions {
	readonly protocol: ModernProtocolState;
	readonly clientInfo: ModernClientInfo;
	readonly uiProvider: McpElicitationUiProvider | undefined;
	readonly readCredential?: () => string | undefined;
	readonly elicitationEnabled?: boolean;
	/** The configured server name, shown on elicitation prompts so the user knows who is asking. */
	readonly serverLabel: string;
}

export async function createMcpRequestClient(options: McpRequestClientOptions): Promise<Client> {
	const { protocol, uiProvider, readCredential = () => undefined, elicitationEnabled = true, serverLabel } = options;
	const { Client } = await loadMcpSdkClient();
	protocol.privateForms = uiProvider?.enforced?.() === true;
	const legacyEligible = legacyMcpFormEligible(uiProvider, elicitationEnabled);
	protocol.legacyFormEligible = legacyEligible;
	const client = new Client(options.clientInfo, {
		capabilities: mcpClientCapabilities(legacyEligible, !protocol.privateForms),
	});
	await configureMcpElicitation(client, uiProvider, undefined, legacyEligible, serverLabel);
	installModernRequestAdapter(client, protocol, mcpElapsedClock, readCredential);
	return client;
}
