import { appendFileSync } from "node:fs";

export interface FixtureOptions {
	toolCount: number;
	slowStartMs: number;
	spawnCounterFile: string | undefined;
	callCounterFile: string | undefined;
	pidFile: string | undefined;
	pingCounterFile: string | undefined;
	fatalMissingToken: string | undefined;
	crashOnStart: boolean;
	crashAfterCalls: number | null;
	crashDuringToolCall: boolean;
	wedge: boolean;
	isErrorTool: boolean;
	hugeSchemaTool: boolean;
	hugeOutput: { bytes: number; lines: number } | null;
	binaryOutputTool: boolean;
	slowToolCallMs: number;
	cancelLogFile: string | undefined;
	emitListChanged: boolean;
	instructions: string | undefined;
	port: number;
	expireSession: boolean;
	expireFirstToolCall: boolean;
	requireListBeforeToolCall: boolean;
	alwaysExpireToolCalls: boolean;
	bearerToken: string | undefined;
	spawnGrandchild: boolean;
	/** Hold every tools/list reply until this file exists; each request is logged to `<path>.requests`. */
	listToolsGate: string | undefined;
	/** Append each request's Authorization header (`-` when absent) to this file, one line per request. */
	authLog: string | undefined;
	/** End tools/list with `nextCursor: null`, as some servers do instead of omitting it. */
	nullNextCursor: boolean;
	/** Serve this one URI template from resources/templates/list. */
	resourceTemplate: string | undefined;
	/** Append each request as one JSON line `{ method, params, clientInfo }` (clientInfo from initialize or modern `_meta`). */
	requestLog: string | undefined;
	/** A first request other than initialize silences the process for good (still logged), like Python mcp < 1.9.4. */
	muteAfterUnknownRequest: boolean;
	/** Number of resources resources/list returns (default 1). */
	resourceCount: number;
	/** Declare `completions` and answer completion/complete from `COMPLETION_TABLE` in sdk-server.ts. */
	completions: boolean;
	/** Declare `completions` but never answer completion/complete. */
	completionsNeverAnswer: boolean;
	/** Also list prompt `code_review(language, framework)`. */
	codeReviewPrompt: boolean;
	/** prompts/get returns text, embedded text resource, resource link and image messages. */
	richPromptContent: boolean;
	/** Add legacy tools whose input schemas use a recursive local, an external and a dangling $ref. */
	refTools: boolean;
	/** Leave the `logging` capability out of initialize. */
	noLogging: boolean;
	/** Before answering tools/call, send notifications/resources/updated for every subscribed URI. */
	emitResourceUpdated: boolean;
}

export function parseFixtureOptions(argv: readonly string[]): FixtureOptions {
	const options: FixtureOptions = {
		toolCount: readIntegerFlag(argv, "--tools", 1),
		slowStartMs: readIntegerFlag(argv, "--slow-start", 0),
		spawnCounterFile: readStringFlag(argv, "--spawn-counter-file"),
		callCounterFile: readStringFlag(argv, "--call-counter-file"),
		pidFile: readStringFlag(argv, "--pid-file"),
		pingCounterFile: readStringFlag(argv, "--ping-counter-file"),
		fatalMissingToken: readStringFlag(argv, "--fatal-missing-token"),
		crashOnStart: argv.includes("--crash-on-start"),
		crashAfterCalls: readOptionalIntegerFlag(argv, "--crash-after"),
		crashDuringToolCall: argv.includes("--crash-during-tool-call"),
		wedge: argv.includes("--wedge"),
		isErrorTool: argv.includes("--iserror-tool"),
		hugeSchemaTool: argv.includes("--huge-schema-tool"),
		hugeOutput: readHugeOutput(argv),
		binaryOutputTool: argv.includes("--binary-output-tool"),
		slowToolCallMs: readIntegerFlag(argv, "--slow-tool-call", 0),
		cancelLogFile: readStringFlag(argv, "--cancel-log"),
		emitListChanged: argv.includes("--emit-list-changed"),
		instructions: readStringFlag(argv, "--instructions"),
		port: readIntegerFlag(argv, "--port", 0),
		expireSession: argv.includes("--expire-session"),
		expireFirstToolCall: argv.includes("--expire-first-tool-call"),
		requireListBeforeToolCall: argv.includes("--require-list-before-tool-call"),
		alwaysExpireToolCalls: argv.includes("--always-expire-tool-calls"),
		bearerToken: readStringFlag(argv, "--bearer"),
		spawnGrandchild: argv.includes("--spawn-grandchild"),
		listToolsGate: readStringFlag(argv, "--list-tools-gate"),
		authLog: readStringFlag(argv, "--auth-log"),
		nullNextCursor: argv.includes("--null-next-cursor"),
		resourceTemplate: readStringFlag(argv, "--resource-template"),
		requestLog: readStringFlag(argv, "--request-log"),
		muteAfterUnknownRequest: argv.includes("--mute-after-unknown-request"),
		resourceCount: readIntegerFlag(argv, "--resources", 1),
		completions: argv.includes("--completions"),
		completionsNeverAnswer: argv.includes("--completions-never-answer"),
		codeReviewPrompt: argv.includes("--code-review-prompt"),
		richPromptContent: argv.includes("--rich-prompt-content"),
		refTools: argv.includes("--ref-tools"),
		noLogging: argv.includes("--no-logging"),
		emitResourceUpdated: argv.includes("--emit-resource-updated"),
	};
	validateArgs(argv, options);
	return options;
}

/** Appends one `{ method, clientInfo }` JSON line for a request (clientInfo from initialize or modern `_meta`). */
export function logFixtureRequest(file: string | undefined, message: unknown): void {
	if (file === undefined || typeof message !== "object" || message === null) return;
	const request = message as { method?: unknown; id?: unknown; params?: Record<string, unknown> };
	if (typeof request.method !== "string" || request.id === undefined) return;
	const meta = request.params?._meta as Record<string, unknown> | undefined;
	const clientInfo =
		request.method === "initialize" ? request.params?.clientInfo : meta?.["io.modelcontextprotocol/clientInfo"];
	appendFileSync(file, `${JSON.stringify({ method: request.method, params: request.params, clientInfo })}\n`);
}

export function maybeWedge(options: FixtureOptions): boolean {
	if (!options.wedge) return false;
	process.stderr.write("fixture wedge enabled; accepting process lifetime without MCP replies\n");
	process.stdin.resume();
	setInterval(() => undefined, 60_000).unref();
	return true;
}

export async function delaySlowStart(options: FixtureOptions): Promise<void> {
	if (options.slowStartMs > 0) {
		await new Promise((resolve) => setTimeout(resolve, options.slowStartMs));
	}
}

function readIntegerFlag(argv: readonly string[], name: string, fallback: number): number {
	const value = readStringFlag(argv, name);
	return value === undefined ? fallback : parseNonNegativeInteger(name, value);
}

function readOptionalIntegerFlag(argv: readonly string[], name: string): number | null {
	const value = readStringFlag(argv, name);
	return value === undefined ? null : parseNonNegativeInteger(name, value);
}

function parseNonNegativeInteger(name: string, value: string): number {
	if (!/^\d+$/.test(value)) {
		throw new Error(`${name} must be a non-negative integer`);
	}
	return Number(value);
}

function readStringFlag(argv: readonly string[], name: string): string | undefined {
	const index = argv.indexOf(name);
	if (index < 0) return undefined;
	const value = argv[index + 1];
	if (value === undefined || value.startsWith("--")) {
		throw new Error(`${name} requires a value`);
	}
	return value;
}

function readHugeOutput(argv: readonly string[]): FixtureOptions["hugeOutput"] {
	const value = readStringFlag(argv, "--huge-output-tool");
	if (value === undefined) return null;
	const [bytesRaw, linesRaw] = value.split("/");
	return {
		bytes: parseNonNegativeInteger("--huge-output-tool bytes", bytesRaw ?? ""),
		lines: parseNonNegativeInteger("--huge-output-tool lines", linesRaw ?? "1"),
	};
}

function validateArgs(argv: readonly string[], options: FixtureOptions): void {
	const valued = new Set([
		"--tools",
		"--slow-start",
		"--spawn-counter-file",
		"--call-counter-file",
		"--pid-file",
		"--ping-counter-file",
		"--fatal-missing-token",
		"--crash-after",
		"--huge-output-tool",
		"--slow-tool-call",
		"--cancel-log",
		"--instructions",
		"--port",
		"--bearer",
		"--list-tools-gate",
		"--auth-log",
		"--resource-template",
		"--request-log",
		"--resources",
	]);
	const bare = new Set([
		"--wedge",
		"--crash-on-start",
		"--crash-during-tool-call",
		"--iserror-tool",
		"--huge-schema-tool",
		"--binary-output-tool",
		"--emit-list-changed",
		"--expire-session",
		"--expire-first-tool-call",
		"--require-list-before-tool-call",
		"--always-expire-tool-calls",
		"--spawn-grandchild",
		"--null-next-cursor",
		"--mute-after-unknown-request",
		"--completions",
		"--completions-never-answer",
		"--code-review-prompt",
		"--rich-prompt-content",
		"--ref-tools",
		"--no-logging",
		"--emit-resource-updated",
	]);
	for (let index = 0; index < argv.length; index++) {
		const arg = argv[index];
		if (valued.has(arg)) {
			index++;
			continue;
		}
		if (bare.has(arg)) continue;
		throw new Error(`unknown fixture argument: ${arg}`);
	}
	if (options.toolCount < 0) {
		throw new Error("--tools must be non-negative");
	}
}
