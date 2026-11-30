import type {
	AuthorizationServerMetadata,
	OAuthClientInformationMixed,
} from "@modelcontextprotocol/sdk/shared/auth.js";
import { OAuthFlowError } from "./oauth-errors.ts";
import type { McpClientRegistration } from "./token-store.ts";

export interface ClientSelectionInput {
	readonly serverName: string;
	/** The authorization server metadata of the current discovery, when one exists. */
	readonly metadata: AuthorizationServerMetadata | undefined;
	/** The stored registration this flow may use (`registrationForFlow`). */
	readonly stored: McpClientRegistration | undefined;
	/** `oauth.clientMetadataUrl`, unless `clientRegistration` is `dcr`. */
	readonly documentUrl: string | undefined;
	readonly clientId?: string | undefined;
	readonly clientSecret?: string | undefined;
	readonly clientRegistration?: "auto" | "cimd" | "dcr" | undefined;
	/** The flow sends an authorize request (a new sign-in), as opposed to a refresh. */
	readonly requireRegisteredRedirect?: boolean | undefined;
}

export type ClientSelection =
	| { readonly kind: "configured"; readonly client: OAuthClientInformationMixed }
	| { readonly kind: "registration"; readonly client: McpClientRegistration | undefined };

// Registration priority (MCP client-registration): a configured client, then a client metadata document where the
// authorization server supports one, then a stored or new dynamic registration. An `undefined` client lets the SDK
// pick between the last two with the metadata it fetched.
export function selectClient(input: ClientSelectionInput): ClientSelection {
	const { metadata, stored, documentUrl, clientId, clientSecret } = input;
	if (clientId !== undefined) {
		if (clientSecret === undefined) return { kind: "configured", client: { client_id: clientId } };
		assertSecretAuthSupported(input.serverName, metadata?.token_endpoint_auth_methods_supported);
		return { kind: "configured", client: { client_id: clientId, client_secret: clientSecret } };
	}
	const documentSupported = metadata?.client_id_metadata_document_supported === true;
	if (input.clientRegistration === "cimd" && metadata !== undefined && !documentSupported) {
		throw clientError(
			input.serverName,
			"does not support client metadata documents (oauth.clientRegistration is cimd)",
		);
	}
	// A refresh keeps the client its grant was issued to; only a new authorization switches to the document.
	if (documentUrl !== undefined && documentSupported && input.requireRegisteredRedirect === true) {
		return { kind: "registration", client: stored?.client_id === documentUrl ? stored : undefined };
	}
	if (stored === undefined && metadata !== undefined && metadata.registration_endpoint === undefined) {
		throw clientError(input.serverName, "offers no dynamic client registration; configure oauth.clientId");
	}
	return { kind: "registration", client: stored };
}

// The SDK picks client_secret_basic, else client_secret_post, from this list; an absent list means basic.
function assertSecretAuthSupported(serverName: string, methods: string[] | undefined): void {
	if (methods === undefined || methods.includes("client_secret_basic") || methods.includes("client_secret_post")) {
		return;
	}
	throw clientError(
		serverName,
		`accepts no client secret at its token endpoint (supported methods: ${methods.join(", ") || "none listed"})`,
	);
}

function clientError(serverName: string, reason: string): OAuthFlowError {
	return new OAuthFlowError("needs_auth", `MCP server ${serverName} authorization server ${reason}.`, { serverName });
}
