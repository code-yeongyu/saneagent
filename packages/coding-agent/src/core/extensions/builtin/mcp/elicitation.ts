// MCP elicitation for legacy (2025-11-25) connections.
//
// Forms and URL-mode consent use the same collectors as modern MRTR (modern/elicitation.ts,
// modern/url-elicitation.ts): every prompt names the requesting server, and the user can Decline as well as
// Cancel. Prompts go through sequential ctx.ui primitives (input/select; NEVER ctx.ui.custom, which is undefined
// in RPC mode). Without a UI (print mode) the request fails with a processing error, never a user refusal. Each
// request is bounded by a timeout that resolves to cancel so a wedged dialog can never wedge the tool-call pipeline.

import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import type { ExtensionUIContext } from "../../types.ts";
import { privateMcpForms } from "../../../mcp-form-types.ts";
import { legacyMcpCallerUi, legacyMcpOperation } from "./request-origin.ts";
import { collectMrtrForm } from "./modern/elicitation.ts";
import { isRecord, validateMrtrForm } from "./modern/form-schema.ts";
import {
	collectUrlConsent,
	MCP_ELICITATION_FORM_AND_URL,
	type McpInputResponse,
	parseElicitationUrl,
} from "./modern/url-elicitation.ts";
import { registerLegacyUrlConsent } from "./elicitation-url-required.ts";
import { createMcpLogger } from "./log.ts";
import { loadMcpSdkTypes } from "./sdk.lazy.ts";
import { safeTimer } from "./wrap.ts";

/** Private presenters show forms only (empty object: form mode); host UIs also show URL-mode consent. */
export function mcpClientCapabilities(elicitationEnabled = true, urlMode = true) {
	if (!elicitationEnabled) return {};
	return urlMode ? MCP_ELICITATION_FORM_AND_URL : { elicitation: {} };
}

const MCP_ELICITATION_TIMEOUT_MS = 5 * 60 * 1000;

type ElicitationUi = Pick<ExtensionUIContext, "input" | "select">;

export type McpElicitationUiProvider = (() => ElicitationUi | undefined) & {
	readonly eligible?: () => boolean;
	readonly enforced?: () => boolean;
	readonly subscribe?: (listener: () => void) => () => void;
};
export interface McpElicitationUiOwner {
	getMcpElicitationUi(): ElicitationUi | undefined;
}

// SDK request handlers must return an index-signature-compatible result.
export type ElicitationResponse = McpInputResponse & { [key: string]: unknown };

async function rejectElicitation(): Promise<never> {
	const { ErrorCode, McpError } = await loadMcpSdkTypes();
	throw new McpError(ErrorCode.InternalError, "Elicitation cannot be processed");
}

export function legacyMcpFormEligible(provider: McpElicitationUiProvider | undefined, enabled: boolean): boolean {
	if (!enabled) return false;
	if (provider?.eligible) return provider.eligible();
	const ui = provider?.();
	const binding = ui === undefined ? undefined : privateMcpForms(ui);
	return binding === undefined || binding.capture()?.ready() === true;
}

async function rejectPrivateElicitation(): Promise<never> {
	const { ErrorCode, McpError } = await loadMcpSdkTypes();
	throw new McpError(ErrorCode.InternalError, "Elicitation processing unavailable");
}

async function privateElicitation(
	client: Client,
	params: unknown,
	signal: AbortSignal,
	requestId: string | number,
	timeoutMs: number,
) {
	const operation = legacyMcpOperation(client);
	if (operation === "ambiguous") return rejectPrivateElicitation();
	const presenter = operation?.origin.privateForm;
	if (
		!isRecord(params) ||
		typeof params.message !== "string" ||
		(params.mode !== undefined && params.mode !== "form") ||
		!operation ||
		!presenter?.ready() ||
		!validateMrtrForm(params.requestedSchema)
	)
		return rejectPrivateElicitation();
	const outcome = await presenter.present({
		operationId: String(requestId),
		inputId: String(requestId),
		round: 0,
		server: { label: operation.origin.serverLabel, source: operation.origin.serverSource ?? "user" },
		message: params.message,
		schema: params.requestedSchema,
		operationSignal: AbortSignal.any([operation.signal, signal]),
		presentationSignal: presenter.signal,
		deadlineMs: timeoutMs,
	});
	if (outcome.kind !== "result" || operation.signal.aborted || !operation.origin.isCurrent())
		return rejectPrivateElicitation();
	return outcome.result;
}

/**
 * Wire the elicitation handlers onto a fresh client. Async because the request schema comes from the lazily
 * loaded SDK; the caller (`createMcpRequestClient`) awaits it before any connect, so a mid-call elicitation still
 * cannot race registration. `serverLabel` is the configured server name every prompt shows.
 */
export async function configureMcpElicitation(
	client: Client,
	owner: McpElicitationUiOwner | McpElicitationUiProvider | undefined,
	timeoutMs: number = MCP_ELICITATION_TIMEOUT_MS,
	elicitationEnabled = true,
	serverLabel: string,
): Promise<void> {
	const { ElicitRequestSchema, ElicitationCompleteNotificationSchema, ErrorCode, McpError } = await loadMcpSdkTypes();
	if (!elicitationEnabled) {
		// The SDK requires an advertised capability for setRequestHandler.
		// Its public fallback handles unsolicited requests without claiming UI support.
		client.fallbackRequestHandler = async (request) => {
			if (request.method === "elicitation/create")
				return typeof owner === "function" && owner.enforced?.() ? rejectPrivateElicitation() : rejectElicitation();
			throw new McpError(ErrorCode.MethodNotFound, "Method not found");
		};
		return;
	}
	if (typeof owner === "function" && owner.enforced?.()) {
		// Private validation prevents SDK error.data from echoing malformed form bodies.
		client.setRequestHandler(ElicitRequestSchema.omit({ params: true }).passthrough(), (request, extra) =>
			privateElicitation(client, request.params, extra.signal, extra.requestId, timeoutMs),
		);
		return;
	}
	const hostUi = (): ElicitationUi | "refuse" | undefined => {
		const caller = legacyMcpCallerUi(client);
		if (caller === "refuse") return "refuse";
		return caller !== undefined ? caller.ui : typeof owner === "function" ? owner() : owner?.getMcpElicitationUi();
	};
	const logger = createMcpLogger("elicitation");
	client.setNotificationHandler(ElicitationCompleteNotificationSchema, (notification) => {
		logger.debug("MCP URL elicitation completed", { server: serverLabel, id: notification.params.elicitationId });
	});
	registerLegacyUrlConsent(client, async (message, url) => {
		const ui = hostUi();
		return ui === "refuse" || ui === undefined || privateMcpForms(ui) !== undefined
			? undefined
			: runUrlConsent(ui, { serverLabel, message, url }, timeoutMs);
	});
	client.setRequestHandler(ElicitRequestSchema, async (request, extra) => {
		const params = request.params;
		const ui = hostUi();
		if (ui === "refuse") return rejectElicitation();
		if (ui !== undefined && privateMcpForms(ui) !== undefined)
			return privateElicitation(client, params, extra.signal, extra.requestId, timeoutMs);
		if (ui === undefined) return rejectElicitation();
		if (params.mode === "url") {
			const url = parseElicitationUrl(params.url);
			if (!url) throw new McpError(ErrorCode.InvalidParams, "Elicitation URL is not allowed");
			return runUrlConsent(ui, { serverLabel, message: params.message, url }, timeoutMs);
		}
		return runElicitationForm(
			ui,
			{ serverLabel, message: params.message, requestedSchema: params.requestedSchema },
			timeoutMs,
		);
	});
}

/** Drive one legacy form through the shared collector; a schema it cannot show faithfully is a processing error. */
export async function runElicitationForm(
	ui: ElicitationUi,
	request: { serverLabel: string; message: string; requestedSchema: unknown },
	timeoutMs: number = MCP_ELICITATION_TIMEOUT_MS,
): Promise<ElicitationResponse> {
	if (!validateMrtrForm(request.requestedSchema)) return rejectElicitation();
	return withElicitationTimeout(timeoutMs, (signal) =>
		collectMrtrForm({ ui, signal }, request.serverLabel, request, signal),
	);
}

function runUrlConsent(
	ui: ElicitationUi,
	request: { serverLabel: string; message: string; url: URL },
	timeoutMs: number,
): Promise<ElicitationResponse> {
	return withElicitationTimeout(timeoutMs, (signal) =>
		collectUrlConsent({ ui, signal }, request.serverLabel, request, signal),
	);
}

async function withElicitationTimeout(
	timeoutMs: number,
	collect: (signal: AbortSignal) => Promise<McpInputResponse>,
): Promise<ElicitationResponse> {
	const abort = new AbortController();
	let timer: NodeJS.Timeout | undefined;
	const timeout = new Promise<ElicitationResponse>((resolve) => {
		timer = safeTimer(
			"mcp.elicitation.timeout",
			timeoutMs,
			() => {
				abort.abort();
				resolve({ action: "cancel" });
			},
			{ logger: createMcpLogger("elicitation") },
		);
	});
	try {
		return await Promise.race([collect(abort.signal), timeout]);
	} finally {
		if (timer !== undefined) clearTimeout(timer);
		abort.abort();
	}
}
