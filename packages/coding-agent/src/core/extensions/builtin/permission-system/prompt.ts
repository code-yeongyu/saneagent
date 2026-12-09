import type { ExtensionContext, ExtensionUIDialogOptions, PermissionPromptRequest } from "../../types.ts";
import type { Reply, ReplyInput, Request } from "./types.ts";

/**
 * Ask the user about a permission request. `pendingRejectCount` is how many other requests of the session are
 * pending: a "Deny" refuses them too.
 */
export async function showPermissionPrompt(
	ctx: ExtensionContext,
	request: Request,
	signal?: AbortSignal,
	pendingRejectCount = 0,
): Promise<ReplyInput> {
	const permissionRequest = structuredRequest(request, pendingRejectCount);
	const displayTitle = `Permission required: ${request.permission}\n\n${formatRequestForDisplay(permissionRequest)}`;

	const wider = request.widerAlways;
	const options = ["Allow once", "Allow always", ...(wider ? [wider.label] : []), "Deny", "Deny with feedback"];

	// Clients bind the dialog to the call it approves by this id; with several calls of one tool in
	// flight (the engine prepares a message's calls before running them), nothing else says which.
	// The structured request lets them render it without parsing the title (senpi#2710).
	const call: ExtensionUIDialogOptions = {
		...(request.tool
			? {
					toolCallId: request.tool.callID,
					...(request.tool.parentCallID === undefined ? {} : { parentToolCallId: request.tool.parentCallID }),
				}
			: {}),
		permissionRequest,
	};
	if (signal !== undefined) call.signal = signal;
	const choice = await ctx.ui.select(displayTitle, options, call);

	if (choice === "Deny with feedback") {
		const feedback = await ctx.ui.input("Feedback", "Why are you denying this permission? (optional)", call);
		return {
			requestID: request.id,
			reply: "reject",
			message: feedback || undefined,
		};
	}

	if (wider !== undefined && choice === wider.label) {
		return { requestID: request.id, reply: "always", always: [...wider.patterns] };
	}

	const replyMap: Record<string, Reply> = {
		"Allow once": "once",
		"Allow always": "always",
		Deny: "reject",
	};

	return {
		requestID: request.id,
		reply: choice ? replyMap[choice] : "reject",
	};
}

const text = (value: unknown): string[] => (typeof value === "string" && value !== "" ? [value] : []);

/** What the call acts on, read from the request the way the title has always shown it. */
function targetOf(request: Request): PermissionPromptRequest["target"] {
	const meta = request.metadata || {};
	switch (request.permission) {
		case "edit":
			return { kind: "file", values: text(meta.filepath) };
		case "read":
			return { kind: "path", values: text(meta.filePath) };
		case "list":
			return { kind: "path", values: text(meta.path) };
		case "glob":
		case "grep":
			return { kind: "pattern", values: text(meta.pattern) };
		case "bash":
			return { kind: "command", values: text(meta.command) };
		case "websearch":
		case "codesearch":
			return { kind: "query", values: text(meta.query) };
		case "external_directory":
			// These are resolved targets, not approval globs. Caller metadata cannot name the
			// approved directory, and a literal '*' in a filename must survive (senpi#4316).
			return { kind: "directory", values: [...request.patterns] };
		default:
			return { kind: "tool", values: [request.permission] };
	}
}

/** The code or command the call runs, for the kinds that run one. */
function previewOf(request: Request): PermissionPromptRequest["preview"] {
	const meta = request.metadata || {};
	if (request.permission === "bash" && typeof meta.command === "string") {
		return { language: "bash", text: meta.command };
	}
	if (request.permission === "eval" && typeof meta.code === "string") {
		return { language: typeof meta.language === "string" ? meta.language : "", text: meta.code };
	}
	return undefined;
}

function structuredRequest(request: Request, pendingRejectCount: number): PermissionPromptRequest {
	const meta = request.metadata || {};
	const description = request.permission === "bash" ? text(meta.description)[0] : undefined;
	const preview = previewOf(request);
	return {
		permission: request.permission,
		patterns: [...request.patterns],
		always: [...request.always],
		...(request.widerAlways
			? { widerAlways: { label: request.widerAlways.label, patterns: [...request.widerAlways.patterns] } }
			: {}),
		target: targetOf(request),
		...(description === undefined ? {} : { description }),
		...(request.permission === "external_directory" && request.originalPaths?.length
			? { requestedPaths: [...request.originalPaths] }
			: {}),
		...(preview === undefined ? {} : { preview }),
		pendingRejectCount,
	};
}

const TARGET_LABEL: Record<PermissionPromptRequest["target"]["kind"], string> = {
	file: "File",
	path: "Path",
	pattern: "Pattern",
	command: "Command",
	query: "Query",
	directory: "Directory",
	tool: "Tool",
};

/** The title's body, written from the structured request so the two never disagree. */
function formatRequestForDisplay(request: PermissionPromptRequest): string {
	const parts: string[] = [];
	const { kind, values } = request.target;
	const label = TARGET_LABEL[kind];

	if (request.description !== undefined) parts.push(`Description: ${request.description}`);
	for (const value of values.length ? values : ["Unknown"]) {
		parts.push(kind === "command" ? `${label}: $ ${value}` : `${label}: ${value}`);
	}
	if (request.requestedPaths !== undefined) {
		parts.push(`Requested paths:\n${request.requestedPaths.map((p) => `  - ${p}`).join("\n")}`);
	}

	if (request.patterns.length > 0) {
		parts.push(`\nPatterns:\n${request.patterns.map((p) => `  - ${p}`).join("\n")}`);
	}

	return parts.join("\n");
}
