// Standalone OAuth 2.1 fixture identity provider + MCP protected resource.
// Spawned as a child process by the auth tests; prints a JSON readiness line
// {url, mcpUrl, pid}. Routing is thin; all OAuth logic lives in oauth-idp-core.ts.
import { randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { isInitializeRequest } from "@modelcontextprotocol/sdk/types.js";
import { MrtrScript } from "./mrtr-2026-server.ts";
import { type HttpReply, IdpState } from "./oauth-idp-core.ts";
import { parseIdpOptions } from "./oauth-idp-options.ts";
import { parseFixtureOptions } from "./options.ts";
import { createFixtureServer } from "./sdk-server.ts";

interface McpSession {
	server: ReturnType<typeof createFixtureServer>;
	transport: StreamableHTTPServerTransport;
}

let refreshGate:
	| {
			readonly entered: ReturnType<typeof Promise.withResolvers<void>>;
			readonly release: ReturnType<typeof Promise.withResolvers<void>>;
	  }
	| undefined;

// `--modern-state-round`: the first application request answers a state-only input_required (no human needed).
const modernScript = new MrtrScript(
	process.argv.includes("--modern-state-round") ? [{ resultType: "input_required", requestState: "state-1" }] : [],
);

async function main(): Promise<void> {
	const state = new IdpState(parseIdpOptions(process.argv.slice(2)));
	const mcpSessions = new Map<string, McpSession>();
	const server = createServer((req, res) => {
		void handle(req, res, state, mcpSessions).catch((error: unknown) => {
			if (!res.headersSent) writeReply(res, { status: 500, body: { error: String(error) } });
		});
	});
	await new Promise<void>((resolve, reject) => {
		server.once("error", reject);
		server.listen(0, "127.0.0.1", resolve);
	});
	const address = server.address();
	if (address === null || typeof address === "string") throw new Error("idp did not bind TCP");
	state.baseUrl = `http://127.0.0.1:${address.port}`;
	process.stdout.write(
		`${JSON.stringify({ url: state.baseUrl, mcpUrl: `${state.baseUrl}/mcp`, pid: process.pid })}\n`,
	);
	const close = (): void => {
		for (const session of mcpSessions.values()) void session.transport.close().catch(() => undefined);
		server.close();
	};
	process.once("SIGTERM", () => close());
	process.once("SIGINT", () => close());
}

async function handle(
	req: IncomingMessage,
	res: ServerResponse,
	state: IdpState,
	mcpSessions: Map<string, McpSession>,
): Promise<void> {
	const url = new URL(req.url ?? "/", state.baseUrl);
	const path = url.pathname;
	if (path === "/__refresh/hold") {
		refreshGate = { entered: Promise.withResolvers<void>(), release: Promise.withResolvers<void>() };
		return writeReply(res, { status: 200 });
	}
	if (path === "/__refresh/entered") {
		await refreshGate?.entered.promise;
		return writeReply(res, { status: 200 });
	}
	if (path === "/__refresh/release") {
		refreshGate?.release.resolve();
		refreshGate = undefined;
		return writeReply(res, { status: 200 });
	}
	if (path.startsWith("/.well-known/") && state.options.noDiscovery) {
		state.log({ method: req.method ?? "GET", path, note: "no-discovery" });
		return writeReply(res, { status: 404, body: { error: "not_found", path } });
	}
	// The same document at a path no discovery probes, for a configured metadata URL.
	// `/as-metadata-alt`: the same document at a second URL, to change only the configured URL.
	if (path === "/as-metadata" || path === "/as-metadata-alt") {
		return writeReply(res, state.authorizationServerMetadata("oauth"));
	}
	if (path === "/__access/revoke") {
		state.revokeAccessTokens();
		return writeReply(res, { status: 200 });
	}
	if (path.startsWith("/.well-known/oauth-protected-resource") || path === state.options.prmPath) {
		state.log({ method: req.method ?? "GET", path, note: "protected-resource-metadata" });
		const challengeOnly = state.options.prmPath !== undefined || state.options.noWellKnown;
		if (path !== state.options.prmPath && challengeOnly)
			return writeReply(res, { status: 404, body: { error: "not_found" } });
		return writeReply(res, state.protectedResourceMetadata(url.searchParams.get("resource") ?? undefined));
	}
	if (path.startsWith("/.well-known/oauth-authorization-server")) {
		return writeReply(res, state.authorizationServerMetadata("oauth"));
	}
	if (path.startsWith("/.well-known/openid-configuration")) {
		return writeReply(res, state.authorizationServerMetadata("oidc"));
	}
	if (path === "/cimd") return writeReply(res, state.clientMetadataDocument());
	if (path === "/authorize") return writeReply(res, state.authorize(url.searchParams));
	if (path === "/register") return writeReply(res, state.register(await readJson(req)));
	if (path === "/token") {
		const params = await readForm(req);
		if (params.get("grant_type") === "refresh_token" && refreshGate !== undefined) {
			const gate = refreshGate;
			gate.entered.resolve();
			await gate.release.promise;
		}
		return writeReply(res, state.token(params, req.headers.authorization));
	}
	if (path === "/__log") return writeReply(res, { status: 200, body: logSnapshot(state) });
	if (path === "/mcp") return handleMcp(req, res, state, mcpSessions);
	writeReply(res, { status: 404, body: { error: "not_found", path } });
}

function logSnapshot(state: IdpState): Record<string, unknown> {
	return {
		requests: state.requests,
		tokenHits: state.tokenHits,
		registerHits: state.registerHits,
		discoveryHits: state.discoveryHits,
		familyInvalidated: state.familyInvalidated,
		registrations: state.registrations,
		rejectedMcpMethods: state.rejectedMcpMethods,
	};
}

async function handleMcp(
	req: IncomingMessage,
	res: ServerResponse,
	state: IdpState,
	mcpSessions: Map<string, McpSession>,
): Promise<void> {
	const auth = req.headers.authorization;
	const token = typeof auth === "string" && auth.startsWith("Bearer ") ? auth.slice(7) : undefined;
	const metadataUrl = `${state.baseUrl}${state.options.prmPath ?? "/.well-known/oauth-protected-resource"}`;
	const body = await readJson(req);
	if (token !== undefined && revokesNow(state, body)) state.revokeAccessToken(token);
	if (token === undefined || !state.isAccessTokenValid(token)) {
		state.rejectedMcpMethods.push(typeof body.method === "string" ? body.method : "");
		// Only a request without credentials (a sign-in probe) is logged; a rejected token is not OAuth traffic.
		if (token === undefined) state.log({ method: req.method ?? "POST", path: "/mcp", authorization: "none" });
		const scope = state.options.challengeScope === undefined ? "" : `, scope="${state.options.challengeScope}"`;
		res.writeHead(401, {
			"content-type": "application/json",
			"www-authenticate": state.options.noDiscovery ? "Bearer" : `Bearer resource_metadata="${metadataUrl}"${scope}`,
		});
		res.end(JSON.stringify({ error: "invalid_token" }));
		return;
	}
	const stepUp = state.options.insufficientScope;
	const params = typeof body.params === "object" && body.params !== null ? body.params : {};
	if (
		stepUp !== undefined &&
		body.method === "tools/call" &&
		"name" in params &&
		params.name === stepUp.tool &&
		!state.accessTokenScope(token).includes(stepUp.scope)
	) {
		state.log({ method: "POST", path: "/mcp", rpcMethod: "tools/call", note: "insufficient_scope" });
		res.writeHead(403, {
			"content-type": "application/json",
			"www-authenticate": `Bearer error="insufficient_scope", scope="${stepUp.scope}", resource_metadata="${metadataUrl}"`,
		});
		res.end(JSON.stringify({ error: "insufficient_scope" }));
		return;
	}
	state.log({
		method: req.method ?? "POST",
		path: "/mcp",
		note: "authorized",
		rpcMethod: typeof body.method === "string" ? body.method : undefined,
	});
	if (state.options.modern) {
		if (body.id === undefined) return writeReply(res, { status: 202 });
		return writeReply(res, {
			status: 200,
			body: modernScript.reply(body as unknown as Parameters<MrtrScript["reply"]>[0]),
		});
	}
	const header = req.headers["mcp-session-id"];
	const sessionId = Array.isArray(header) ? header[0] : header;
	const existing = sessionId === undefined ? undefined : mcpSessions.get(sessionId);
	if (existing !== undefined) {
		await existing.transport.handleRequest(req, res, body);
		return;
	}
	if (!isInitializeRequest(body)) {
		writeReply(res, { status: 404, body: { error: "no session" } });
		return;
	}
	const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: () => `idp-${randomUUID()}` });
	const mcpServer = createFixtureServer(parseFixtureOptions([]));
	await mcpServer.connect(transport);
	await transport.handleRequest(req, res, body);
	if (transport.sessionId !== undefined) mcpSessions.set(transport.sessionId, { server: mcpServer, transport });
}

let revoked = false;

/** `--revoke-on`: true once, for the first modern request that matches the trigger. */
function revokesNow(state: IdpState, body: Record<string, unknown>): boolean {
	const trigger = state.options.revokeOn;
	if (revoked || trigger === undefined || !state.options.modern) return false;
	const params = body.params as Record<string, unknown> | undefined;
	const matches = trigger === "continuation" ? params?.requestState !== undefined : body.method === trigger;
	if (matches) revoked = true;
	return matches;
}

function writeReply(res: ServerResponse, reply: HttpReply): void {
	if (reply.redirect !== undefined) {
		res.writeHead(reply.status, { location: reply.redirect });
		res.end();
		return;
	}
	res.writeHead(reply.status, { "content-type": "application/json", ...reply.headers });
	res.end(reply.body === undefined ? "" : JSON.stringify(reply.body));
}

function readBody(req: IncomingMessage): Promise<string> {
	return new Promise((resolve, reject) => {
		const chunks: Buffer[] = [];
		req.on("data", (chunk: Buffer) => chunks.push(chunk));
		req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
		req.on("error", reject);
	});
}

async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
	const raw = await readBody(req);
	if (raw.length === 0) return {};
	return JSON.parse(raw) as Record<string, unknown>;
}

async function readForm(req: IncomingMessage): Promise<URLSearchParams> {
	return new URLSearchParams(await readBody(req));
}

main().catch((error: unknown) => {
	process.stderr.write(`${error instanceof Error ? error.stack : String(error)}\n`);
	process.exit(1);
});
