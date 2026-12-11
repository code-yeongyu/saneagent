import { projectCwdMismatch } from "./project-expected-cwd.ts";
import { AnswererPresence } from "./answerer-presence.ts";
import {
	isHostOwnedToolRuntimeCapability,
	type ToolRuntimeKind,
	toolRuntimeCapabilities,
} from "../../cli/tool-runtime.ts";
import { messagePathProjectRoot, resolveMessagePath } from "../../core/message-path-resolution.ts";
import { startOpenTimer } from "../../core/open-timing.ts";
import { SessionDisposedError } from "../../core/session-read-errors.ts";
import { admitExternalMessage } from "./admit-external-message-command.ts";
import { commandErrorFields } from "./command-error-fields.ts";
import { apiKeyLoginCredential } from "./api-key-login-credential.ts";
import { verifyApiKeyRegionBaseUrl } from "./verify-api-key-region.ts";
import { clientFacingIdentity } from "./client-admission-record.ts";
import { displayDebugLogPath, recordExtensionFailure } from "../../core/extensions/error-notice.ts";
import type { ExtensionRpcRequestContext } from "../../core/extensions/rpc-context.ts";
import { extensionFailureFields } from "../../core/extensions/user-facing-error.ts";
import type { ExtensionOwner } from "./extension-owner.ts";
import { ExtensionOwnerLifetime } from "./extension-owner-lifetime.ts";
/**
 * Per-connection RPC handler.
 *
 * This is the transport-independent core extracted from `runRpcMode`. It owns
 * exactly one AgentSession runtime and speaks the JSONL RPC protocol over an
 * injected output sink and a caller-driven line feed. It knows nothing about
 * `process.stdout`, `process.stdin`, or process signals — those belong to the
 * host (classic single-connection stdio in `rpc-mode.ts` or another transport
 * adapter).
 *
 * Behaviour is byte-for-byte identical to the original `runRpcMode` command
 * loop: the same responses, the same event stream, the same extension-UI
 * bridge, the same backpressure discipline. The only difference is that writes
 * go to `sink.writeRaw` instead of `writeRawStdout`, and the caller decides how
 * (and whether) to end the process.
 */

import * as crypto from "node:crypto";
import { basename, dirname, extname } from "node:path";
import { type ImageContent, ModelsError, type OAuthLoginCallbacks } from "@earendil-works/pi-ai";
import type { OAuthProviderId } from "@earendil-works/pi-ai/compat";
import { APP_NAME, VERSION } from "../../config.ts";
import type { AgentAbortSource } from "../../core/agent-abort-provenance.ts";
import type { AgentSession } from "../../core/agent-session.ts";
import type { KeptPersonInput } from "../../core/stop-kept-person-input.ts";
import type { AgentSessionRuntime } from "../../core/agent-session-runtime.ts";
import { authMethodStatus, buildLoginProviderInfos } from "../../core/auth-providers.ts";
import { ContinueFromLeafError } from "../../core/continue-from-leaf.ts";
import { listCredentialAccounts, orderCredentialAccounts } from "../../core/credential-account-order.ts";
import { CredentialAccountNotFoundError, resetCredentialAccount } from "../../core/credential-account-reset.ts";
import { pinCredentialAccount, removeCredentialAccount, selectedOAuthAccount } from "../../core/credential-accounts.ts";
import { CredentialAccountRemoveError } from "../../core/credential-account-remove-error.ts";
import { LinkedSignInError } from "../../core/linked-sign-in.ts";
import { nextAccountAfterRemoval } from "./account-remove-next.ts";
import { AssistantEditError, SessionStreamingError } from "../../core/edited-assistant-message.ts";
import { UserEditError } from "../../core/edited-user-message.ts";
import {
	emitProviderAccountsChanged,
	subscribeProviderAccountEvents,
} from "../../core/extensions/builtin/anthropic-subscription/account-events.ts";
import {
	ProviderAccountTestError,
	testClaudeCliAccount,
} from "../../core/extensions/builtin/anthropic-subscription/claude-cli-account-test.ts";
import { takeClaudeCliLoginOutcome } from "../../core/extensions/builtin/anthropic-subscription/claude-cli-login-outcome.ts";
import {
	isMcpControlInventoryChanged,
	MCP_CONTROL_INVENTORY_CHANGED_EVENT,
	MCP_CONTROL_INVENTORY_REQUEST_EVENT,
	type McpControlInventoryRequest,
} from "../../core/extensions/builtin/mcp/control-inventory.ts";
import type { McpWireStatusServer, McpWireStatusSnapshot } from "../../core/extensions/builtin/mcp/service-types.ts";
import {
	applyFastMode,
	type FastModeContext,
	resolveServiceTierMemoryModel,
} from "../../core/extensions/builtin/service-tier.ts";
import type {
	ExtensionUIContext,
	ExtensionUIDialogOptions,
	ExtensionWidgetOptions,
	PermissionPromptRequest,
	WorkingIndicatorOptions,
} from "../../core/extensions/index.ts";
import { ExtensionRpcRequestNotFoundError, ObservableReadError } from "../../core/extensions/runner.ts";
import { attachMcpGrantPresentation } from "../../core/mcp-grant-presentations.ts";
import { describeUsageLimitEntry, describeUsageLimitMessage } from "../../core/retry-fallback/usage-limit.ts";
import { setSessionArchived } from "../../core/session-archived.ts";
import { parseSessionSettled, setSessionSettled, settledFields } from "../../core/session-settled.ts";
import { carryRecovery } from "../../core/session-recovery-identity.ts";
import { subscriptionLimits } from "../../core/subscription-limits/limit-store.ts";
import { storedKeyHint, verifyApiKey } from "../../core/verify-api-key.ts";
import { type Theme, theme } from "../interactive/theme/theme.ts";
import {
	automaticInputWouldBeHeld,
	holdAutomaticInput,
	ORIGIN_NOT_PERMITTED,
	ORIGIN_NOT_PERMITTED_CODE,
	personInput,
} from "./automatic-input-gate.ts";
import { DURABLE_CLIENT_MESSAGE_ID_CAPABILITY } from "./client-admission-record.ts";
import { ClientAdmissions } from "./client-admissions.ts";
import { admitInputChain } from "./chain-admission.ts";
import { handleClientInput } from "./client-input-handler.ts";
import { ConnectionQuestionBridge, degradeQuestion, sessionQuestionBridges } from "./connection-question-bridge.ts";
import { refusePromptAtMovedLeaf } from "./prompt-expected-leaf.ts";
import { type PromptPreflight, PromptPreflights } from "./prompt-preflights.ts";
import { remoteOriginDeclaration, remoteOriginField } from "./remote-origin.ts";
import { advertisedCompactCapabilities, sessionDeclaration } from "./compact-negotiation.ts";
import type { ConnectionOrigin } from "../../core/turn-origin.ts";
import { commandAuthority } from "./command-authority.ts";
import { runInRecordScope } from "../../core/turn-origin.ts";
import { recordTurnOrigin } from "./delegated-drive-origin.ts";
import { ConnectionRoles, DELEGATION_INCARNATION_STALE, roleConnection } from "./connection-roles.ts";
import {
	ABORT_KEEP_QUEUED_CAPABILITY,
	STOP_KEEP_PERSON_QUEUED_CAPABILITY,
	ACCOUNT_RESET_CAPABILITY,
	AUTH_KEY_VERIFY_CAPABILITY,
	AUTO_TITLE_SESSIONS_CAPABILITY,
	buildCustomUnsupportedRequest,
	CONTINUE_FROM_LEAF_CAPABILITY,
	DEFAULT_CUSTOM_EXTENSION_LABEL,
	DELIVERY_NOTICE_CAPABILITY,
	BACKGROUND_SET_CAPABILITY,
	EVAL_CELLS_CAPABILITY,
	EXTENSION_EVENTS_CAPABILITY,
	ENTRIES_TAIL_CAPABILITY,
	INLINE_HTML_CAPABILITY,
	INTERACTIVE_USER_CAPABILITY,
	MEDIA_PLACEHOLDERS_CAPABILITY,
	PERSON_INPUTS_CAPABILITY,
	PROVIDER_ACCOUNT_TEST_CAPABILITY,
	QUESTION_CAPABILITY,
	QUEUED_MESSAGE_REVISION_CAPABILITY,
	RESUME_SESSION_CAPABILITY,
	GUARDED_RESUME_CAPABILITY,
	RETRY_FALLBACK_COMMAND_CAPABILITY,
	SESSION_HELD_CAPABILITY,
	STREAM_START_TIMEOUT_STATE_CAPABILITY,
	TOOL_BARRIER_CAPABILITY,
	TASK_PARENT_CAPABILITY,
} from "./custom-capability.ts";
import type { EffectCommandContext } from "./effect-answers.ts";
import { runAbort, runGetEffectStatus, runQueuedInputChange, runSetThinkingLevel } from "./effect-commands.ts";
import { EffectLedger } from "./effect-ledger.ts";
import { EFFECT_LEDGER_CAPABILITY } from "./effect-record.ts";
import { handleModelCommand } from "./handlers-model.ts";
import { SET_PERMISSION_PRESET_CAPABILITY } from "./host-capabilities.ts";
import { runSetPermissionPreset } from "./permission-preset-command.ts";
import { createRpcEventOutputBuffer } from "./event-output-buffer.ts";
import { answeredUiRequestId, extensionUiProgressReply, refusedExtensionUiResponse } from "./extension-ui-response.ts";
import { answerExtensionUiResponse } from "./handlers-answer.ts";
import { SecretInputRequests, type SecretInputRoute } from "./secret-input-requests.ts";
import { answerGetEntries } from "./get-entries-command.ts";
import { COMPACT_TRANSPORT_METHODS, compactTransportDisabled } from "./compact-transport-refusal.ts";
import { runHoldInput } from "./held-input-commands.ts";
import { HostSessionControl } from "./host-session-control.ts";
import { createRpcLoginPromptCallbacks, type RpcUIContext } from "./login-prompts.ts";
import { answerMemoryReport } from "./memory-report-command.ts";
import {
	readProjectSettings,
	readProjectTrust,
	writeProjectSetting,
	writeProjectTrust,
} from "./project-workspace-commands.ts";
import { readProjectFile, writeProjectFile } from "./project-file-commands.ts";
import { getProjectMcpServers, setProjectMcpServers } from "./project-mcp-commands.ts";
import { readProjectSkillFile, writeProjectSkillFile } from "./project-skill-commands.ts";
import { readUserSkillFile, writeUserSkillFile } from "./user-skill-commands.ts";
import { protocolIdentity } from "./protocol-identity.ts";
import { loadedSurfacesFingerprint } from "./loaded-surfaces-fingerprint.ts";
import { buildRpcCommandsForSession, createCommandsChangedEvent, rpcCommandListDigest } from "./rpc-command-surface.ts";
import {
	rpcCommandPayloadError,
	rpcCommandShapeError,
	rpcMessageLengthError,
	sessionRetryFallbackError,
} from "./rpc-input-validation.ts";
import { buildRpcSessionState } from "./rpc-session-state.ts";
import { getSnapshot } from "./get-snapshot.ts";
import type { UiRequestChange } from "./snapshot-types.ts";
import { sessionUiAnswerLedger } from "./ui-answer-ledger.ts";
import type {
	RpcAuthProvider,
	RpcCommand,
	RpcBackgroundSetEvent,
	RpcExtensionEvent,
	RpcExtensionUIProgress,
	RpcExtensionUIRequest,
	RpcExtensionUIResponse,
	RpcLoadedExtension,
	RpcLoadedMcpServer,
	RpcMcpServerStatus,
	RpcResponse,
	RpcSessionReplacedEvent,
} from "./rpc-types.ts";
import {
	RPC_ERROR_EVAL_CELL_NOT_FOUND,
	RPC_ERROR_EVAL_CELLS_UNAVAILABLE,
	RPC_ERROR_INVALID_ARGUMENT,
	RPC_ERROR_INVALID_EVAL_CELL_REQUEST,
	RPC_ERROR_MEDIA_NOT_FOUND,
	RPC_ERROR_MODEL_NOT_FOUND,
	STEER_WHEN_IDLE_CAPABILITY,
	USER_ACTIVITY_CAPABILITY,
} from "./rpc-types.ts";
import { SESSION_MODEL_SCOPE_CAPABILITY } from "./rpc-session-command-types.ts";
import { runPauseForRun, runResumeForRun } from "./run-hold-commands.ts";
import { interruptRunningTurn } from "./session-control-actions-data.ts";
import { backgroundSetEvent, subscribeBackgroundSet } from "./background-set-events.ts";
import {
	registerSessionDialogBinding,
	SessionExtensionUiRequests,
	sessionDialogRequests,
} from "./session-extension-ui-requests.ts";
import { subscribeSessionRecords } from "./session-record-stream.ts";
import { RPC_ERROR_TOOLS_DISABLED, sessionToolsDisabled } from "./session-tools-disabled.ts";
import { subscribeStructuredSessionRecords } from "./structured-session-records.ts";
import { RpcSessionRelocation } from "./session-relocation.ts";
import {
	answerHostResponse,
	isHostResponse,
	type RelocationClientInfo,
	relocationChannel,
} from "./session-relocation-channel.ts";
import { extensionErrorEvent } from "./extension-error-event.ts";

export { buildRpcSessionState } from "./rpc-session-state.ts";

/** Additive per-connection options. Absent = classic default (byte-identical). */
export interface RpcConnectionOptions {
	/** Trusted capture supplied by the host binding, never by a public RPC command. */
	rpcOwner?: () => ExtensionOwner | undefined;
	retireRpcBinding?: () => void;
	/** Client capability flags from the handshake (e.g. custom_unsupported opt-in). */
	capabilities?: readonly string[];
	/** The host's per-connection role registry; a single-connection process keeps its own. */
	connectionRoles?: ConnectionRoles;
	/** Called instead of requesting process shutdown for a session-owned binding. */
	shutdownHandler?: () => void;
	/** Session registries own runtime disposal themselves. */
	disposeRuntime?: boolean;
	/** Shared workers flush synchronously into their bounded IPC credit channel. */
	eventFlushScheduler?: (flush: () => void) => void;
	/** Multi-session routing handle. Absent preserves classic wire output exactly. */
	sessionId?: string;
	/**
	 * A single-session `--mode rpc` process: it accepts `set_retry_fallback` and advertises it. A host's
	 * session connection leaves it off; a host session takes its chain from `open_session.retryFallback`.
	 */
	retryFallbackCommand?: boolean;
	/** A single-session `--mode rpc` process advertises its `--tool-runtime` as `tool_runtime:<value>`. */
	toolRuntime?: ToolRuntimeKind;
	/**
	 * Shared-session capability registry. A `set_client_info` carrying `capabilities`
	 * registers them for the connection that sent it; absent on a classic connection.
	 */
	clientInfo?: RelocationClientInfo & {
		/** `"stale"`: the host refused a declaration captured under a retired incarnation (omo-relay-daemon#307). */
		setCapabilities: (
			connectionId: string | undefined,
			capabilities: readonly string[],
			incarnation?: number,
		) => "stale" | void;
		hasCapability?: (connectionId: string, capability: string) => boolean;
		/** senpi#6443: keeps the name a connection declared, once this session accepted the declaration that carried it. */
		setClientId?: (connectionId: string | undefined, clientId: string) => void;
	};
	bindSecurityPresentation?: (
		session: AgentSessionRuntime["session"],
		ui: ExtensionUIContext,
	) => (() => void) | undefined;
	bindMcpForms?: (
		session: AgentSessionRuntime["session"],
		ui: ExtensionUIContext,
	) => (() => void) | undefined | Promise<(() => void) | undefined>;
	/** A worker's internal bridge is gated by its host's actual socket capabilities. */
	workerSecurityBridge?: boolean;
	secretInputRoute?: SecretInputRoute;
	grantDialogSettled?: (id: string) => void;
	/** A grant select was emitted on the connection in context; its non-presenters get a value-free notice (D11 S3-5). */
	grantDialogRaised?: (id: string, title: string) => void;
	/** Shared hosts dedupe `loaded_surfaces_changed` per connection by inventory digest; absent emits inline. */
	publishLoadedSurfacesChanged?: (previous: string | undefined, digest: string) => void;
}

/**
 * The output side of a connection. `writeRaw` receives already-serialized JSONL
 * text (LF-terminated). `waitForBackpressure` lets the host apply flow control
 * (stdout drain in classic mode, or the transport's own `drain` signal).
 */
export interface RpcConnectionSink {
	writeRaw(chunk: string): void;
	/** Shared bindings accept correlated records synchronously, before JSONL buffering. */
	writeRecord?(record: object): void;
	/** The internal structured lane (senpi#4272): seeded records and block controls, never a legacy destination. */
	writeStructured?(record: object): void;
	/** A structured record was lost (its projection or a receiver threw); the event's legacy delivery continues. */
	structuredFailed?(cause: unknown): void;
	waitForBackpressure(): Promise<void>;
	/** Tears the transport down once its event queue can no longer deliver (overflow, write failure). */
	close?(): void;
}

export interface RpcConnectionHandler {
	/**
	 * Resolves once the initial session bind completes. Awaiting it guarantees the
	 * extension UI context is installed (used by tests that drive ctx.ui directly).
	 */
	readonly ready: Promise<void>;
	/** Complete a prebuilt binding with the capabilities its opener supplied. */
	setClientCapabilities(capabilities: readonly string[]): void;
	/** senpi#7572: whether one of the run's designated answerers is attached (`answerer-presence.ts`). */
	setAnswererPresence(present: boolean): void;
	/**
	 * The bound session became durable without a rebind (a parked session's claim gives it its file): record its
	 * identity now, as the outgoing one a later replacement announces.
	 */
	sessionPersisted(): void;
	/** Feed one inbound JSONL line (command or extension_ui_response). */
	handleInputLine(line: string): Promise<void>;
	/**
	 * `prompt` calls this handler started that have not settled. The command answers before the
	 * prompt's preflight ends, so this is the only record of a prompt that has not started its run yet.
	 */
	pendingPrompts(): readonly Promise<unknown>[];
	/** The input preflights not yet answered; a draining host abandons each once it is overdue (senpi#8061, senpi#8514). */
	openPreflights(): readonly PromptPreflight[];
	/**
	 * True once an extension requested shutdown via the shutdown handler. The
	 * host polls this after each command and decides how to tear down.
	 */
	isShutdownRequested(): boolean;
	/** Cancel UI requests that can no longer be answered by this connection. */
	cancelPendingExtensionUiRequests(): void;
	/** A shared host's connection left this session; what it was offering ends. */
	connectionDetached(connectionId: string): void;
	/** Sends the extensions' current state to one receiver, as `extension_event` records. */
	replayExtensionEvents(receiver: (record: RpcExtensionEvent) => void): void;
	/** Sends the session's current background set to one receiver, as a `background_set` record (senpi#7862). */
	replayBackgroundSet(receiver: (record: RpcBackgroundSetEvent) => void): void;
	/**
	 * Tear down subscriptions and dispose the runtime. Never calls process.exit; `processExit` tells the runtime the
	 * caller exits right after (senpi#3711).
	 */
	dispose(options?: { readonly processExit?: boolean }): Promise<void>;
}

/** The tool call a dialog is about, as wire fields (absent when the dialog is not a permission request). */
function dialogCall(opts: ExtensionUIDialogOptions | undefined): {
	toolCallId?: string;
	parentToolCallId?: string;
	permissionRequest?: PermissionPromptRequest;
	audience?: "session";
} {
	const audience = opts?.audience === "session" ? { audience: "session" as const } : {};
	const permission = opts?.permissionRequest === undefined ? {} : { permissionRequest: opts.permissionRequest };
	if (opts?.toolCallId === undefined) return { ...permission, ...audience };
	return {
		toolCallId: opts.toolCallId,
		...(opts.parentToolCallId === undefined ? {} : { parentToolCallId: opts.parentToolCallId }),
		...permission,
		...audience,
	};
}

function loadedExtensionName(path: string): string {
	const synthetic = /^<(?:builtin|inline):([^>]+)>$/.exec(path);
	if (synthetic) return synthetic[1];
	const withoutExtension = basename(path, extname(path));
	if (withoutExtension !== "index") return withoutExtension;
	const parent = dirname(path);
	const parentName = basename(parent);
	return parentName === "src" || parentName === "dist" ? basename(dirname(parent)) : parentName;
}

function loadedExtensions(session: AgentSession): RpcLoadedExtension[] {
	return session.resourceLoader.getExtensions().extensions.map((extension) => ({
		name: loadedExtensionName(extension.path),
		path: extension.path,
		sourceInfo: extension.sourceInfo,
		enabled: true,
	}));
}

function loadedMcpStatus(server: McpWireStatusServer): RpcMcpServerStatus {
	if (server.status !== undefined) return server.status;
	if (server.serverInfo !== null) return "connected";
	if (server.authStatus === "notLoggedIn") return "needs_auth";
	return "enabled";
}

function loadedMcpServers(snapshot: McpWireStatusSnapshot): RpcLoadedMcpServer[] {
	return snapshot.servers.map((server) => ({
		name: server.name,
		toolCount: server.tools.length,
		status: loadedMcpStatus(server),
		authStatus: server.authStatus,
		...(server.lastError === undefined ? {} : { lastError: server.lastError }),
	}));
}

/**
 * The prior digest a startup-settled announcement reports: the session leaves its MCP startup window, whatever digest
 * the connection last recorded, so a shared host's per-connection dedupe never drops it as a no-op transition.
 */
const MCP_STARTUP_PENDING_DIGEST = "mcp-startup-pending";

/**
 * Locate one media block inside a tool result by `(toolCallId, contentIndex)`.
 *
 * Durable session entries are searched first: they survive the live message window
 * being compacted or trimmed away. The live `session.messages` cover the window
 * between `tool_execution_end` and persistence. Returns `undefined` unless the index
 * lands on an actual image block, so a text block or an out-of-range index is
 * reported as `media_not_found` rather than as a differently-shaped success.
 */
async function findToolResultMedia(
	session: AgentSession,
	toolCallId: string,
	contentIndex: number,
): Promise<ImageContent | undefined> {
	const fromContent = (content: unknown): ImageContent | undefined => {
		if (!Array.isArray(content)) return undefined;
		const block = content[contentIndex] as ImageContent | undefined;
		return block?.type === "image" ? block : undefined;
	};
	const matches = (message: unknown): message is { role: "toolResult"; toolCallId: string; content: unknown } => {
		const candidate = message as { role?: unknown; toolCallId?: unknown } | null;
		return candidate?.role === "toolResult" && candidate.toolCallId === toolCallId;
	};

	for await (const entry of session.sessionManager.entries()) {
		if (entry.type !== "message") continue;
		if (!matches(entry.message)) continue;
		const found = fromContent(entry.message.content);
		if (found) return found;
	}
	for (const message of session.messages) {
		if (!matches(message)) continue;
		const found = fromContent(message.content);
		if (found) return found;
	}
	return undefined;
}

/**
 * Create a per-connection RPC handler bound to one runtime host and one sink.
 *
 * This performs the initial `rebindSession()` and returns synchronously with a
 * handler whose `handleInputLine` is ready to use. Signal handling, stdin
 * wiring, and process exit are intentionally NOT done here.
 */
export function createRpcConnectionHandler(
	runtimeHost: AgentSessionRuntime,
	sink: RpcConnectionSink,
	options: RpcConnectionOptions = {},
): RpcConnectionHandler {
	let clientCapabilities = options.capabilities;
	let unsubscribeSecurityNotices: (() => void) | undefined;
	let detachGrantPresentation: (() => void) | undefined;
	let grantPresentationAbort = new AbortController();
	let securityBoundByHost = false;
	const connectionRoles = options.connectionRoles ?? new ConnectionRoles();
	const currentConnectionId = (): string => roleConnection(options.clientInfo?.connectionId());
	const hasRole = (role: string): boolean => connectionRoles.has(currentConnectionId(), role);
	const connectionOrigin = (): ConnectionOrigin =>
		connectionRoles.isDelegated(currentConnectionId()) ? "delegated" : "local";
	// senpi#6342: a turn follows this machine's own setting; only a device the forwarder did not state is the same account
	// counts as delegated for the permission rule.
	const turnOrigin = (): ConnectionOrigin =>
		connectionOrigin() === "delegated" && !connectionRoles.sameAccount(currentConnectionId()) ? "delegated" : "local";
	const routingSessionId = options.sessionId;
	// True only while THIS connection's own command drives a replacement; the issuer
	// already learns the new identity from its command response.
	let replacementIssuedHere = false;
	let session = runtimeHost.session;
	/** The bound session's identity, recorded when it was bound: what a replacement announces as the outgoing one. */
	let boundIdentity: { readonly sessionId: string; readonly sessionFile: string | undefined } | undefined;
	const rpcOwners = new ExtensionOwnerLifetime(
		options.sessionId === undefined,
		options.rpcOwner,
		options.retireRpcBinding,
	);
	let sessionControl: HostSessionControl | undefined;
	let relocation: RpcSessionRelocation | undefined;
	const promptCalls = new Set<Promise<unknown>>();
	const preflights = new PromptPreflights();
	// Set by the first command that asks this session for a turn; `set_retry_fallback` is refused after it.
	let turnRequested = false;
	let unsubscribe: (() => void) | undefined;
	let unsubscribeStructured: (() => void) | undefined;
	let unsubscribeBackpressure: (() => void) | undefined;
	let unsubscribeLoadedSurfaces: (() => void) | undefined;
	let unsubscribeExtensionEvents: (() => void) | undefined;
	let unsubscribeBackgroundSet: (() => void) | undefined;
	let mcpWireStatus: McpWireStatusSnapshot = { servers: [] };
	/** Abort owner of the last settled turn; `session.currentAbortSource` clears on settle. */
	let lastAbortSource: AgentAbortSource | undefined;
	let loadedSurfacesDigest: string | undefined;
	let rpcCommandsDigest: string | undefined;
	let suppressLoadedSurfaceEvents = false;
	let mcpStartupSettledPending = false;
	const eventOutput = sink.writeRecord
		? undefined
		: createRpcEventOutputBuffer(sink.writeRaw, options.eventFlushScheduler);

	const effectContext = (): EffectCommandContext => ({
		session,
		by: { connectionId: options.clientInfo?.connectionId() ?? "local" },
		...(routingSessionId === undefined ? {} : { sessionId: routingSessionId }),
	});

	const tagSessionRecord = <T extends object>(value: T): T | (T & { sessionId: string }) =>
		routingSessionId === undefined ? value : carryRecovery(value, { ...value, sessionId: routingSessionId });

	const output = (obj: RpcResponse | RpcExtensionUIRequest | object) => {
		const record = tagSessionRecord(obj);
		if (sink.writeRecord) sink.writeRecord(record);
		else eventOutput?.writeImmediate(record);
	};

	const outputEvent = (event: object) => {
		const record = tagSessionRecord(event);
		if (sink.writeRecord) sink.writeRecord(record);
		else eventOutput?.enqueueEvent(record);
	};

	const currentLoadedSurfaces = (): {
		data: { extensions: RpcLoadedExtension[]; mcpServers: RpcLoadedMcpServer[] };
		digest: string;
	} => {
		const extensions = loadedExtensions(session);
		const mcpServers = loadedMcpServers(mcpWireStatus);
		return {
			data: { extensions, mcpServers },
			digest: loadedSurfacesFingerprint(session, extensions, mcpServers),
		};
	};

	const recordLoadedSurfaces = (emitChange: boolean): ReturnType<typeof currentLoadedSurfaces> => {
		const current = currentLoadedSurfaces();
		const previous = loadedSurfacesDigest;
		const changed = previous !== undefined && previous !== current.digest;
		loadedSurfacesDigest = current.digest;
		if (emitChange && changed && !suppressLoadedSurfaceEvents) emitLoadedSurfacesChanged(previous, current.digest);
		return current;
	};

	const emitLoadedSurfacesChanged = (previous: string | undefined, digest: string): void => {
		if (options.publishLoadedSurfacesChanged) options.publishLoadedSurfacesChanged(previous, digest);
		else outputEvent({ type: "loaded_surfaces_changed" });
	};

	/** The one event that ends the MCP startup window, emitted even when the digest is unchanged (senpi#4828). */
	const announceMcpStartupSettled = (): void => {
		if (suppressLoadedSurfaceEvents) {
			mcpStartupSettledPending = true;
			return;
		}
		mcpStartupSettledPending = false;
		loadedSurfacesDigest = currentLoadedSurfaces().digest;
		emitLoadedSurfacesChanged(MCP_STARTUP_PENDING_DIGEST, loadedSurfacesDigest);
	};

	const requestMcpWireStatus = async (): Promise<void> => {
		let response: Promise<McpWireStatusSnapshot> | undefined;
		const request: McpControlInventoryRequest = {
			sessionId: session.sessionId,
			respond(snapshot) {
				response ??= snapshot;
			},
		};
		session.resourceLoader.emitExtensionEvent?.(MCP_CONTROL_INVENTORY_REQUEST_EVENT, request);
		mcpWireStatus = response === undefined ? { servers: [] } : await response;
	};

	const subscribeLoadedSurfaceEvents = (): void => {
		unsubscribeLoadedSurfaces?.();
		unsubscribeLoadedSurfaces = session.resourceLoader.onExtensionEvent?.(
			MCP_CONTROL_INVENTORY_CHANGED_EVENT,
			(data) => {
				if (!isMcpControlInventoryChanged(data) || data.sessionId !== session.sessionId) return;
				mcpWireStatus = data.snapshot;
				if (data.startupSettled === true) announceMcpStartupSettled();
				else if (!suppressLoadedSurfaceEvents) recordLoadedSurfaces(true);
			},
		);
	};

	const unsubscribeProviderAccountEvents = subscribeProviderAccountEvents((event) => {
		if (event.type === "accounts_changed") {
			outputEvent({ type: "auth_accounts_changed", provider: event.provider });
			return;
		}
		outputEvent({
			type: "account_failover",
			provider: event.provider,
			from: event.from,
			to: event.to,
			reason: event.reason,
		});
	});

	const waitForRpcBackpressure = async (): Promise<void> => {
		eventOutput?.flushEvents();
		await sink.waitForBackpressure();
	};

	const success = <T extends RpcCommand["type"]>(id: string | undefined, command: T, data?: unknown): RpcResponse => {
		if (data === undefined) {
			return { id, type: "response", command, success: true } as RpcResponse;
		}
		return { id, type: "response", command, success: true, data } as RpcResponse;
	};

	const error = (
		id: string | undefined,
		command: string,
		message: string,
		errorCode?: string,
		errorData?: unknown,
	): RpcResponse => {
		const details =
			errorData === undefined && (command === "edit_user_message" || command === "navigate_tree")
				? { leafId: session.sessionManager.getLeafId() }
				: errorData;
		return {
			id,
			type: "response",
			command,
			success: false,
			error: message,
			...(errorCode ? { errorCode } : {}),
			...(details === undefined ? {} : { errorData: details }),
		};
	};

	// `keepQueued` keeps the queue for the next turn, which `clearQueue` empties.
	const keepQueuedConflict = (id: string | undefined): RpcResponse =>
		error(
			id,
			"abort",
			"keep_queued_conflict: keepQueued cannot be combined with clearQueue",
			"keep_queued_conflict",
			{ reason: "clear_queue" },
		);

	// Pending extension UI requests waiting for response
	const uiRequestChanged = (change?: UiRequestChange): void => {
		session.refreshLifecycle();
		if (change && routingSessionId !== undefined) output(change);
	};
	const pendingExtensionRequests = new SessionExtensionUiRequests(uiRequestChanged);
	const grantRequests = new Map<string, string | undefined>();
	const dialogBinding = { dialogs: pendingExtensionRequests, grantRequests };
	let unregisterDialogBinding: (() => void) | undefined;
	const raiserOrigin = () => connectionRoles.originOf(options.clientInfo?.connectionId());
	const questions = new ConnectionQuestionBridge(
		output,
		uiRequestChanged,
		() => options.clientInfo?.connectionId(),
		raiserOrigin,
	);
	const answererPresence = new AnswererPresence(() => {
		questions.cancelAll();
		pendingExtensionRequests.cancelAll();
	});
	let secretHandshake = false;
	const secretOwners = new Map<string, { connection: string | undefined; cancel?: () => void }>();
	const secretCapable = (connection: string | undefined): boolean =>
		connectionRoles.has(connection, INTERACTIVE_USER_CAPABILITY) &&
		(connection === undefined
			? secretHandshake && clientCapabilities?.includes("secret_input_v1") === true
			: options.clientInfo?.hasCapability?.(connection, "secret_input_v1") === true);
	const secretRoute: SecretInputRoute = options.secretInputRoute ?? {
		presenter: (id) => secretOwners.get(id)?.connection,
		select: (id, cancel) => {
			const connection = options.clientInfo?.connectionId();
			if (!secretCapable(connection)) return "client_unsupported";
			secretOwners.set(id, { connection, cancel });
			return undefined;
		},
		accepts: (id) =>
			secretOwners.has(id) &&
			secretOwners.get(id)?.connection === options.clientInfo?.connectionId() &&
			secretCapable(secretOwners.get(id)?.connection),
		available: (id) => secretOwners.has(id) && secretCapable(secretOwners.get(id)?.connection),
		send: (_id, record) => output(record),
		settled: (id) => {
			const owner = secretOwners.get(id);
			if (owner) owner.cancel = undefined;
		},
		forget: (id) => {
			secretOwners.delete(id);
		},
	};
	const secretInputs = new SecretInputRequests(secretRoute, () => session.admitHumanAnswer());

	let shutdownRequested = false;

	// In-flight OAuth logins, keyed by provider. login_start registers one; the
	// login promise clears it on completion; login_cancel aborts it. The flow is
	// fire-command-then-subscribe: login_start responds immediately and the URL +
	// terminal result arrive as auth_login_url / auth_login_end events.
	const activeLogins = new Map<string, AbortController>();

	/** Helper for dialog methods with signal/timeout support */
	function createDialogPromise<T>(
		opts: ExtensionUIDialogOptions | undefined,
		defaultValue: T,
		request: Record<string, unknown>,
		parseResponse: (response: RpcExtensionUIResponse) => T,
	): Promise<T> {
		if (opts?.signal?.aborted) return Promise.resolve(defaultValue);

		const id = crypto.randomUUID();
		// Every dialog names the connection whose command raised it, as a question does (senpi#5703).
		const raised = {
			...request,
			raisedBy: options.clientInfo?.connectionId() ?? "agent",
			...remoteOriginField(raiserOrigin()),
		};
		return new Promise((resolve, reject) => {
			let timeoutId: ReturnType<typeof setTimeout> | undefined;

			const cleanup = () => {
				if (timeoutId) clearTimeout(timeoutId);
				opts?.signal?.removeEventListener("abort", onAbort);
				pendingExtensionRequests.delete(id);
				if (grantRequests.delete(id)) options.grantDialogSettled?.(id);
			};

			const onAbort = () => {
				cleanup();
				resolve(defaultValue);
			};
			opts?.signal?.addEventListener("abort", onAbort, { once: true });

			if (opts?.timeout) {
				timeoutId = setTimeout(() => {
					cleanup();
					resolve(defaultValue);
				}, opts.timeout);
			}

			pendingExtensionRequests.set(id, {
				frame: { type: "extension_ui_request", id, ...raised } as RpcExtensionUIRequest,
				resolve: (response: RpcExtensionUIResponse) => {
					cleanup();
					resolve(parseResponse(response));
				},
				reject,
			});
			if (request.grantSelect === true) grantRequests.set(id, options.clientInfo?.connectionId());
			output({ type: "extension_ui_request", id, ...raised } as RpcExtensionUIRequest);
			if (request.grantSelect === true && typeof request.title === "string")
				options.grantDialogRaised?.(id, request.title);
		});
	}
	const selectGrantDialog: ExtensionUIContext["select"] = (title, choices, opts) =>
		createDialogPromise(
			opts,
			undefined,
			{
				method: "select",
				title,
				options: choices,
				timeout: opts?.timeout,
				grantSelect: true,
			},
			(response) =>
				"cancelled" in response && response.cancelled
					? undefined
					: "value" in response
						? response.value
						: undefined,
		);

	/**
	 * Create an extension UI context that uses the RPC protocol.
	 */
	const createExtensionUIContext = (): RpcUIContext => ({
		// Read when asked: a later set_client_info can add or drop inline_html after the UI is bound.
		get capabilities() {
			const answerer = answererPresence.answerer();
			return {
				secretInput: true as const,
				...(clientCapabilities?.includes(INLINE_HTML_CAPABILITY) ? { inlineHtml: true as const } : {}),
				...(answerer === undefined ? {} : { answerer }),
			};
		},
		question: (request, opts) =>
			clientCapabilities?.includes(QUESTION_CAPABILITY)
				? questions.ask(request, opts)
				: degradeQuestion(createExtensionUIContext(), request, opts),
		select: (title, options, opts) =>
			createDialogPromise(
				opts,
				undefined,
				{
					method: "select",
					title,
					options,
					...(opts?.optionIds && { optionIds: opts.optionIds }),
					timeout: opts?.timeout,
					...dialogCall(opts),
				},
				(r) => ("cancelled" in r && r.cancelled ? undefined : "value" in r ? r.value : undefined),
			),

		confirm: (title, message, opts) =>
			createDialogPromise(
				opts,
				false,
				{ method: "confirm", title, message, timeout: opts?.timeout, ...dialogCall(opts) },
				(r) => ("cancelled" in r && r.cancelled ? false : "confirmed" in r ? r.confirmed : false),
			),

		input: (title, placeholder, opts) =>
			opts?.secret
				? secretInputs.input(title, placeholder, opts)
				: createDialogPromise(
						opts,
						undefined,
						{ method: "input", title, placeholder, timeout: opts?.timeout, ...dialogCall(opts) },
						(r) => ("cancelled" in r && r.cancelled ? undefined : "value" in r ? r.value : undefined),
					),

		notify(message: string, type?: "info" | "warning" | "error"): void {
			// Fire and forget - no response needed
			output({
				type: "extension_ui_request",
				id: crypto.randomUUID(),
				method: "notify",
				message,
				notifyType: type,
			} as RpcExtensionUIRequest);
		},

		onTerminalInput(): () => void {
			// Raw terminal input not supported in RPC mode
			return () => {};
		},

		setStatus(key: string, text: string | undefined): void {
			// Fire and forget - no response needed
			output({
				type: "extension_ui_request",
				id: crypto.randomUUID(),
				method: "setStatus",
				statusKey: key,
				statusText: text,
			} as RpcExtensionUIRequest);
		},

		setSubagentCost(costUsd: number | undefined): void {
			// Fire and forget, like setStatus: a client that renders the footer cost adds it there.
			output({
				type: "extension_ui_request",
				id: crypto.randomUUID(),
				method: "setSubagentCost",
				costUsd: costUsd !== undefined && Number.isFinite(costUsd) && costUsd >= 0 ? costUsd : undefined,
			} as RpcExtensionUIRequest);
		},

		setWorkingMessage(_message?: string): void {
			// Working message not supported in RPC mode - requires TUI loader access
		},

		setWorkingVisible(_visible: boolean): void {
			// Working visibility not supported in RPC mode - requires TUI loader access
		},

		setWorkingIndicator(_options?: WorkingIndicatorOptions): void {
			// Working indicator customization not supported in RPC mode - requires TUI loader access
		},

		setHiddenThinkingLabel(_label?: string): void {
			// Hidden thinking label not supported in RPC mode - requires TUI message rendering access
		},

		setWidget(key: string, content: unknown, options?: ExtensionWidgetOptions): void {
			// Only string-array widgets cross the wire; a component factory needs a TUI to render into.
			if (content === undefined || Array.isArray(content)) {
				output({
					type: "extension_ui_request",
					id: crypto.randomUUID(),
					method: "setWidget",
					widgetKey: key,
					widgetLines: content as string[] | undefined,
					widgetPlacement: options?.placement,
					...(content !== undefined && options?.actions !== undefined && options.actions.length > 0
						? { widgetActions: options.actions.map(({ label, command }) => ({ label, command })) }
						: {}),
				} as RpcExtensionUIRequest);
			}
		},

		setFooter(_factory: unknown): void {
			// Custom footer not supported in RPC mode - requires TUI access
		},

		setHeader(_factory: unknown): void {
			// Custom header not supported in RPC mode - requires TUI access
		},

		setTitle(title: string): void {
			// Fire and forget - host can implement terminal title control
			output({
				type: "extension_ui_request",
				id: crypto.randomUUID(),
				method: "setTitle",
				title,
			} as RpcExtensionUIRequest);
		},

		setProgramStatus(): void {
			// OSC 7501 is a terminal report; an RPC session owns no terminal, so it sends no frame.
		},

		async custom() {
			// Custom UI cannot be rendered in RPC mode. By default this returns
			// undefined synchronously with NO wire message — byte-identical to the
			// original behavior. ONLY when the client advertised the
			// "custom_unsupported" capability do we emit an additive notice request
			// so an opt-in client can render a "requires the classic TUI" dialog before
			// returning undefined. The name is best-effort: ctx.ui.custom carries no
			// extension identity, so a generic label is used.
			const request = buildCustomUnsupportedRequest(clientCapabilities, DEFAULT_CUSTOM_EXTENSION_LABEL);
			if (request) {
				output(request);
			}
			return undefined as never;
		},

		pasteToEditor(text: string): void {
			// Paste handling not supported in RPC mode - falls back to setEditorText
			this.setEditorText(text);
		},

		setEditorText(text: string): void {
			// Fire and forget - host can implement editor control
			output({
				type: "extension_ui_request",
				id: crypto.randomUUID(),
				method: "set_editor_text",
				text,
			} as RpcExtensionUIRequest);
		},

		getEditorText(): string {
			// Synchronous method can't wait for RPC response
			// Host should track editor state locally if needed
			return "";
		},

		// Like every other dialog: its signal and timeout settle it with `undefined` (senpi#5703).
		editor: (title, prefill, opts) =>
			createDialogPromise(opts, undefined, { method: "editor", title, prefill, ...dialogCall(opts) }, (r) =>
				"cancelled" in r && r.cancelled ? undefined : "value" in r ? r.value : undefined,
			),

		addAutocompleteProvider(): void {
			// Autocomplete provider composition is not supported in RPC mode
		},

		setEditorComponent(): void {
			// Custom editor components not supported in RPC mode
		},

		getEditorComponent() {
			// Custom editor components not supported in RPC mode
			return undefined;
		},

		get theme() {
			return theme;
		},

		getAllThemes() {
			return [];
		},

		getTheme(_name: string) {
			return undefined;
		},

		setTheme(_theme: string | Theme) {
			// Theme switching not supported in RPC mode
			return { success: false, error: "Theme switching not supported in RPC mode" };
		},

		getToolsExpanded() {
			// Tool expansion not supported in RPC mode - no TUI
			return false;
		},

		setToolsExpanded(_expanded: boolean) {
			// Tool expansion not supported in RPC mode - no TUI
		},
	});

	const refreshLoadedSurfacesAfter = async (operation: () => Promise<void>, resetMcp: boolean): Promise<void> => {
		const previousDigest = loadedSurfacesDigest;
		const wasSuppressed = suppressLoadedSurfaceEvents;
		suppressLoadedSurfaceEvents = true;
		if (resetMcp) mcpWireStatus = { servers: [] };
		let commandsChanged: ReturnType<typeof createCommandsChangedEvent>;
		try {
			await operation();
			await requestMcpWireStatus();
			loadedSurfacesDigest = currentLoadedSurfaces().digest;
			const commands = buildRpcCommandsForSession(session);
			commandsChanged = createCommandsChangedEvent(rpcCommandsDigest, commands);
			rpcCommandsDigest = rpcCommandListDigest(commands);
		} finally {
			suppressLoadedSurfaceEvents = wasSuppressed;
		}
		if (!wasSuppressed && commandsChanged) {
			outputEvent(commandsChanged);
		}
		if (!wasSuppressed && mcpStartupSettledPending) {
			announceMcpStartupSettled();
		} else if (!wasSuppressed && previousDigest !== undefined && previousDigest !== loadedSurfacesDigest) {
			emitLoadedSurfacesChanged(previousDigest, loadedSurfacesDigest);
		}
	};

	runtimeHost.setRebindSession(async () => {
		// AgentSessionRuntime invokes this callback while completing a replacement.
		// Do not await extension binding here: extensions may wait for session work
		// that the replacement still owns. The command response must acknowledge the
		// committed replacement; derived surfaces refresh out of band afterwards.
		await rebindSession(true);
	});

	const rebindAfterLocalReplacement = async (): Promise<void> => {
		replacementIssuedHere = true;
		try {
			await rebindSession();
		} finally {
			replacementIssuedHere = false;
		}
	};

	const refreshGrantPresentation = (): void => {
		grantPresentationAbort.abort();
		detachGrantPresentation?.();
		detachGrantPresentation = undefined;
		grantPresentationAbort = new AbortController();
		if (securityBoundByHost) return;
		if (!clientCapabilities?.includes("grant_select")) return;
		// A connection that speaks for another device never presents a grant (D11 R-1, senpi#6901 review H1).
		if (connectionRoles.originOf(currentConnectionId()) !== undefined) return;
		const signal = grantPresentationAbort.signal;
		detachGrantPresentation = attachMcpGrantPresentation(session.sessionId, (title, choices, opts) =>
			selectGrantDialog(title, choices, {
				...opts,
				signal: opts?.signal === undefined ? signal : AbortSignal.any([opts.signal, signal]),
			}),
		);
	};
	const subscribeExtensionEvents = (): void => {
		unsubscribeExtensionEvents = clientCapabilities?.includes(EXTENSION_EVENTS_CAPABILITY)
			? session.extensionRunner.onRpcEvent(({ name, data }) => {
					outputEvent({ type: "extension_event", name, data } satisfies RpcExtensionEvent);
				})
			: undefined;
		unsubscribeBackgroundSet = subscribeBackgroundSet(session, clientCapabilities, outputEvent);
	};
	const unsubscribeEventStreams = (): void => {
		unsubscribeExtensionEvents?.();
		unsubscribeExtensionEvents = undefined;
		unsubscribeBackgroundSet?.();
		unsubscribeBackgroundSet = undefined;
	};

	/** A classic connection's own declaration (senpi#4006); a shared host routes it through `clientInfo` instead. */
	const replaceClientCapabilities = (next: readonly string[]): void => {
		const hadEvents = clientCapabilities?.includes(EXTENSION_EVENTS_CAPABILITY) ?? false;
		const hadBackgroundSet = clientCapabilities?.includes(BACKGROUND_SET_CAPABILITY) ?? false;
		const hadQuestion = clientCapabilities?.includes(QUESTION_CAPABILITY) ?? false;
		clientCapabilities = next;
		// A structured question the client can no longer answer settles once as cancelled.
		if (hadQuestion && !next.includes(QUESTION_CAPABILITY)) questions.cancelAll();
		if (
			hadEvents === next.includes(EXTENSION_EVENTS_CAPABILITY) &&
			hadBackgroundSet === next.includes(BACKGROUND_SET_CAPABILITY)
		)
			return;
		unsubscribeEventStreams();
		subscribeExtensionEvents();
	};

	const rebindSession = async (deferRefresh = false): Promise<void> => {
		secretInputs.close();
		rpcOwners.retireBinding();
		unbindMcpForms?.();
		unbindMcpForms = undefined;
		unsubscribeSecurityNotices?.();
		unsubscribeLoadedSurfaces?.();
		unsubscribeEventStreams();
		// The outgoing identity is the one recorded at its bind, not read now: an in-memory fork reuses the outgoing
		// session's manager and starts the new session in it before this rebind, so the outgoing AgentSession
		// already reads the replacement's id and file here.
		const replaced = session !== runtimeHost.session ? boundIdentity : undefined;
		session = runtimeHost.session;
		boundIdentity = { sessionId: session.sessionId, sessionFile: session.sessionFile };
		unregisterDialogBinding?.();
		unregisterDialogBinding = registerSessionDialogBinding(session, dialogBinding);
		const hostedSecurity = options.bindSecurityPresentation?.(session, {
			...createExtensionUIContext(),
			select: selectGrantDialog,
		});
		securityBoundByHost = hostedSecurity !== undefined;
		refreshGrantPresentation();
		unsubscribeSecurityNotices =
			hostedSecurity ??
			session.securityNotices?.subscribe((snapshot) => {
				for (const notice of snapshot.notices)
					output({
						type: "extension_ui_request",
						id: crypto.randomUUID(),
						method: "notify",
						notifyType: "warning",
						message: notice.message,
					});
			});
		sessionQuestionBridges.set(session, questions);
		// Installed before the bind below: extensions register their control endpoint on session_start.
		sessionControl?.dispose();
		sessionControl = new HostSessionControl(
			session,
			runtimeHost.launchProfile?.sessionContext?.host_socket,
			(line) => void process.stderr.write(`senpi rpc session ${routingSessionId ?? "classic"}: ${line}\n`),
		);
		session.setControlEndpointHost?.(sessionControl);
		// Only a host session can be released for a move, so only it offers relocation (docs/rpc.md).
		void relocation?.dispose();
		relocation =
			routingSessionId === undefined
				? undefined
				: new RpcSessionRelocation({
						session,
						pendingPrompts: () => [...promptCalls],
						channel: relocationChannel({
							capabilities: () => clientCapabilities,
							clientInfo: options.clientInfo,
							output,
							outputEvent,
						}),
					});
		session.setRelocationHost?.(relocation);
		if (replaced) {
			lastAbortSource = undefined;
			if (routingSessionId !== undefined || !replacementIssuedHere) {
				// A replacement can be driven by ANY attached client, so every connection must be
				// told the live binding moved and given the new authoritative identity. Emitted
				// before the derived-surface refresh so a client cannot act on the old identity in
				// the window the refresh takes.
				outputEvent({
					type: "session_replaced",
					replacedSessionId: replaced.sessionId,
					replacedSessionFile: replaced.sessionFile,
					durableSessionId: session.sessionId,
					sessionFile: session.sessionFile,
					cwd: session.sessionManager.getCwd(),
					sessionName: session.sessionName,
				} satisfies RpcSessionReplacedEvent);
			}
		}
		subscribeExtensionEvents();
		subscribeLoadedSurfaceEvents();
		// Subscribe to the replaced session before its bind runs, not after. The bind
		// is deferred by design - awaiting it would deadlock a client whose
		// session_start handler blocks on an extension_ui_request it cannot answer
		// while still awaiting the replacement response - and it still mutates the
		// session it owns: pi-rules appends a durable scan entry from session_start.
		// Those entries must reach every attached connection, and nothing else can
		// carry them, because the session file is not written until an assistant
		// message exists, so a client that misses the notification can never
		// reconstruct the session it is bound to. Installing here also drops the
		// previous session's subscription immediately instead of after the bind.
		installSessionSubscriptions();
		const extensionUi = createExtensionUIContext();
		unbindMcpForms = await options.bindMcpForms?.(session, extensionUi);
		const refresh = refreshLoadedSurfacesAfter(
			() =>
				session.bindExtensions({
					uiContext: extensionUi,
					mode: "rpc",
					commandContextActions: {
						waitForIdle: () => session.agent.waitForIdle(),
						newSession: async (options) => runtimeHost.newSession(options),
						fork: async (entryId, forkOptions) => {
							const result = await runtimeHost.fork(entryId, forkOptions);
							return { cancelled: result.cancelled };
						},
						navigateTree: async (targetId, options) => {
							const result = await session.navigateTree(targetId, {
								summarize: options?.summarize,
								customInstructions: options?.customInstructions,
								replaceInstructions: options?.replaceInstructions,
								label: options?.label,
								expectedLeafId: options?.expectedLeafId,
							});
							return { cancelled: result.cancelled };
						},
						editAssistantMessage: async (entryId, text, options) => {
							const result = await session.editAssistantMessage(entryId, text, {
								summarize: options?.summarize,
								customInstructions: options?.customInstructions,
								expectedLeafId: options?.expectedLeafId,
							});
							return { cancelled: result.cancelled, unchanged: result.unchanged, entryId: result.entryId };
						},
						editUserMessage: async (entryId, text, options) => {
							const result = await session.editUserMessage(entryId, text, {
								summarize: options?.summarize,
								customInstructions: options?.customInstructions,
								expectedLeafId: options?.expectedLeafId,
							});
							return { cancelled: result.cancelled, unchanged: result.unchanged, entryId: result.entryId };
						},
						switchSession: async (sessionPath, options) => {
							return runtimeHost.switchSession(sessionPath, options);
						},
						reload: async () => {
							await refreshLoadedSurfacesAfter(async () => {
								await session.reload();
							}, false);
						},
					},
					shutdownHandler: () => {
						if (options.shutdownHandler) {
							options.shutdownHandler();
						} else {
							shutdownRequested = true;
						}
					},
					onError: (err) => {
						output(extensionErrorEvent(err, displayDebugLogPath()));
					},
				}),
			true,
		);
		function installSessionSubscriptions(): void {
			unsubscribe?.();
			unsubscribeBackpressure?.();
			unsubscribeStructured?.();
			unsubscribe = unsubscribeBackpressure = undefined;
			// Structured first: an Agent built outside the session layer refuses it before anything is installed.
			unsubscribeStructured = sink.writeStructured
				? subscribeStructuredSessionRecords(
						session,
						(record) => sink.writeStructured?.(tagSessionRecord(record)),
						(cause) => sink.structuredFailed?.(cause),
					)
				: undefined;
			unsubscribe = subscribeSessionRecords(session, outputEvent, (abortSource) => {
				lastAbortSource = abortSource;
			});
			unsubscribeBackpressure = session.agent.subscribe(async () => {
				await waitForRpcBackpressure();
			});
		}
		// Seals what a previous load left nonterminal; every command that reads or replays a receipt awaits its `ready`.
		const ledger = EffectLedger.forSession(session);
		if (deferRefresh) {
			// A replacement completes in this step, as before its seal read became async (senpi#3968): awaiting the read
			// here let the new session's startup records reach the client before the replacement's own answer.
			void ledger.ready.catch((cause: unknown) => {
				if (!(cause instanceof SessionDisposedError)) outputEvent({ type: "rpc_error", error: String(cause) });
			});
			// The subscription is already installed on the replaced session above, so
			// the deferred refresh only needs its failure reported. Re-installing here
			// would replay the settings-source selection a second time.
			void refresh.then(
				() => session.releaseSettledSessionMemory(),
				(cause) => {
					outputEvent({ type: "rpc_error", error: String(cause) });
				},
			);
			return;
		}
		await ledger.ready;
		const timer = startOpenTimer("rebind");
		await refresh;
		timer.mark("bind_extensions");
		await ClientAdmissions.forSession(session).ready;
		timer.mark("client_admissions");
		// The open-time readers above (receipt seals, extension starts) read the full history; an idle
		// session lets it go now instead of holding it until its first turn settles (senpi#3519).
		session.releaseSettledSessionMemory();
	};

	/**
	 * Drive an OAuth login for one provider as fire-command-then-subscribe.
	 *
	 * Reuses AuthStorage.login (the same callbacks the classic TUI uses). Only the
	 * URL-based happy path is surfaced over RPC: onAuth emits an auth_login_url
	 * event, onProgress (for example a `provider_login_start` handler's download
	 * line) emits auth_login_progress, and success/failure/cancel emit a single
	 * auth_login_end event. Callbacks
	 * that need interactive mid-flow input (onPrompt/onSelect) are answered over
	 * the extension UI dialog channel, so clients may either answer the dialog or
	 * finish through the browser/callback-server path. An unanswered dialog never
	 * blocks that completion path: it is released the moment the login settles.
	 * Secrets are never emitted: only the provider id, the auth URL, the prompt
	 * text/option labels, and a success flag (plus a non-secret error message)
	 * cross the wire; a client's answer is consumed in-process.
	 */
	const startLogin = async (provider: string, slotId?: string): Promise<void> => {
		// A second login_start for the same provider aborts the prior attempt.
		activeLogins.get(provider)?.abort();
		const controller = new AbortController();
		const settled = new AbortController();
		const loginSignal = AbortSignal.any([controller.signal, settled.signal]);
		activeLogins.set(provider, controller);
		const authStorage = session.modelRegistry.authStorage;
		// A replacement left by an earlier login is not this login's; drop it so it is never reported here.
		authStorage.takeReplacement(provider);

		try {
			const callbacks: OAuthLoginCallbacks = {
				onAuth: (info) => {
					// The launch event keeps the full authorize URL, `id_token_hint` included, because the client opens
					// the browser with it; it is the only place that URL goes. Clients must not log or render it, and
					// every in-process display passes `redactOAuthUrl` (senpi#5107, the #5046 launch-channel decision).
					outputEvent({ type: "auth_login_url", provider, url: info.url });
				},
				onDeviceCode: (info) => {
					// The user code is what the user types on the verification page; the URL alone cannot finish
					// the login (omo-desktop-app#8413). The URL event follows for clients that only open it.
					outputEvent({
						type: "device_code",
						provider,
						userCode: info.userCode,
						verificationUri: info.verificationUri,
						intervalSeconds: info.intervalSeconds,
						expiresInSeconds: info.expiresInSeconds,
					});
					outputEvent({ type: "auth_login_url", provider, url: info.verificationUri });
				},
				...createRpcLoginPromptCallbacks(createExtensionUIContext(), loginSignal),
				onProgress: (message) => {
					outputEvent({ type: "auth_login_progress", provider, text: message });
				},
				signal: controller.signal,
			};
			// Sign in with ChatGPT names the host it signs in: both logins carry this installation's device id,
			// as the TUI's does (senpi#7127).
			const getDeviceId = () => session.settingsManager.getOrCreateDeviceId();
			if (slotId !== undefined) {
				const reauthorize = selectedOAuthAccount(authStorage, provider, slotId);
				await session.modelRuntime.login(
					provider,
					"oauth",
					{
						signal: controller.signal,
						prompt: async (prompt) => {
							const answer =
								prompt.type === "select"
									? await callbacks.onSelect?.(prompt)
									: await callbacks.onPrompt?.(prompt);
							if (answer === undefined) throw new Error("Login cancelled");
							return answer;
						},
						notify: (event) => {
							switch (event.type) {
								case "auth_url":
									callbacks.onAuth(event);
									break;
								case "device_code":
									callbacks.onDeviceCode(event);
									break;
								case "progress":
									callbacks.onProgress?.(event.message);
									break;
								case "info":
									callbacks.onProgress?.(
										[event.message, ...(event.links ?? []).map((link) => link.url)].join("\n"),
									);
									break;
							}
						},
					},
					{ reauthorize, reauthorizeSlot: slotId, getDeviceId },
				);
				emitProviderAccountsChanged(provider);
			} else {
				await authStorage.login(provider as OAuthProviderId, callbacks, { getDeviceId, appName: APP_NAME });
			}
			session.modelRegistry.refresh();
			emitProviderAccountsChanged(provider, "login");
			// The client shows what this login replaced and where the previous credential is (senpi#3486).
			const replacement = authStorage.takeReplacement(provider);
			// A Claude CLI sign-in names the account it signed in and its connection test (senpi#4436).
			const signedIn = takeClaudeCliLoginOutcome(controller.signal);
			outputEvent({ type: "auth_login_end", provider, success: true, ...replacement, ...signedIn });
		} catch (loginError: unknown) {
			const message = loginError instanceof Error ? loginError.message : String(loginError);
			outputEvent({ type: "auth_login_end", provider, success: false, error: message });
		} finally {
			// Release any dialog still pending so it can never outlive the login.
			settled.abort();
			if (activeLogins.get(provider) === controller) {
				activeLogins.delete(provider);
			}
		}
	};

	/**
	 * Host capabilities for `applyFastMode`, mirroring what the `/fast` command passes from its
	 * extension context. The notification is dropped: a command response carries the message
	 * (`data` on success, `error` on refusal), so a duplicate `extension_ui_request` would be noise.
	 */
	const fastModeContext = (): FastModeContext => ({
		cwd: session.cwd,
		agentDir: session.agentDir,
		model: session.model,
		modelRegistry: session.modelRegistry,
		serviceTier: session.serviceTier,
		isProjectTrusted: () => session.settingsManager.isProjectTrusted(),
		notify: () => {},
		setSessionModel: async (model) => {
			if (!session.modelRuntime.hasConfiguredAuth(model.provider)) return false;
			await session.setSessionModel(model, { source: "rpc", actor: "set_fast_mode" });
			return true;
		},
		setSessionFastMode: (enabled) => session.setSessionFastMode(enabled),
	});

	// Handle a single command
	const handleCommand = async (
		command: RpcCommand,
		requestContext?: ExtensionRpcRequestContext,
	): Promise<RpcResponse | undefined> => {
		const id = command.id;
		const cwdMismatch = projectCwdMismatch(command, session.sessionManager.getCwd());
		if (cwdMismatch !== undefined) return error(id, command.type, cwdMismatch.message, cwdMismatch.errorCode);

		switch (command.type) {
			case "get_protocol_info":
				return {
					id,
					type: "response",
					command: "get_protocol_info",
					success: true,
					data: {
						protocolVersion: 1,
						serverVersion: VERSION,
						capabilities: [
							...new Set([
								"multi_session",
								"snapshot_cursor",
								"ui_answer_ledger",
								"session_lifecycle",
								AUTO_TITLE_SESSIONS_CAPABILITY,
								MEDIA_PLACEHOLDERS_CAPABILITY,
								INLINE_HTML_CAPABILITY,
								"secret_input_v1",
								DURABLE_CLIENT_MESSAGE_ID_CAPABILITY,
								EFFECT_LEDGER_CAPABILITY,
								STEER_WHEN_IDLE_CAPABILITY,
								CONTINUE_FROM_LEAF_CAPABILITY,
								ABORT_KEEP_QUEUED_CAPABILITY,
								STOP_KEEP_PERSON_QUEUED_CAPABILITY,
								EVAL_CELLS_CAPABILITY,
								BACKGROUND_SET_CAPABILITY,
								AUTH_KEY_VERIFY_CAPABILITY,
								PROVIDER_ACCOUNT_TEST_CAPABILITY,
								ACCOUNT_RESET_CAPABILITY,
								QUEUED_MESSAGE_REVISION_CAPABILITY,
								TOOL_BARRIER_CAPABILITY,
								USER_ACTIVITY_CAPABILITY,
								SESSION_MODEL_SCOPE_CAPABILITY,
								RESUME_SESSION_CAPABILITY,
								GUARDED_RESUME_CAPABILITY,
								STREAM_START_TIMEOUT_STATE_CAPABILITY,
								PERSON_INPUTS_CAPABILITY,
								ENTRIES_TAIL_CAPABILITY,
								SET_PERMISSION_PRESET_CAPABILITY,
								DELIVERY_NOTICE_CAPABILITY,
								...(options.retryFallbackCommand ? [RETRY_FALLBACK_COMMAND_CAPABILITY] : []),
								...(options.toolRuntime ? toolRuntimeCapabilities(options.toolRuntime) : []),
								// Client flags cannot advertise a host guard this classic binding does not run, nor a tool runtime.
								...advertisedCompactCapabilities(options.capabilities ?? [], false).filter(
									(capability) =>
										capability !== SESSION_HELD_CAPABILITY &&
										capability !== "park_claim" &&
										!isHostOwnedToolRuntimeCapability(capability),
								),
							]),
						],
						mode: "classic",
						...protocolIdentity(),
					},
				};
			case "open_session":
			case "park_session":
			case "claim_session":
				return error(id, command.type, "multi_session_disabled");

			// =================================================================
			// Prompting
			// =================================================================

			case "prompt": {
				const person = personInput(command.origin, hasRole);
				if (person === undefined) return error(id, "prompt", ORIGIN_NOT_PERMITTED, ORIGIN_NOT_PERMITTED_CODE);
				// senpi#6922: a prompt decided at one leaf never runs from another; nothing is appended or sent.
				// Without a named leaf there is nothing to read, and the prompt is admitted with no turn of the loop between.
				const leafRefusal =
					command.expectedLeafId === undefined
						? undefined
						: await refusePromptAtMovedLeaf(session, command, automaticInputWouldBeHeld(session, person));
				if (leafRefusal !== undefined) return error(id, "prompt", leafRefusal.message, leafRefusal.errorCode);
				const chain = admitInputChain(command.chainCount, session.settingsManager);
				if (chain.kind === "refused")
					return error(id, "prompt", chain.refusal.message, chain.refusal.errorCode, chain.refusal.errorData);
				if (holdAutomaticInput(session, command, person))
					return success(id, "prompt", { disposition: "handled", heldAsNotice: true });
				turnRequested = true;
				const admission = handleClientInput(
					session,
					command,
					{ output, promptCalls, preflights },
					{ interactiveUser: person, connectionOrigin: turnOrigin() },
				);
				promptCalls.add(admission);
				void admission.finally(() => promptCalls.delete(admission));
				return undefined;
			}

			case "append_user_message": {
				const content = command.content as Parameters<AgentSession["sendUserMessage"]>[0];
				const message =
					typeof content === "string"
						? { role: "user" as const, content, timestamp: Date.now() }
						: { role: "user" as const, content, timestamp: Date.now() };
				session.sessionManager.appendMessage(message);
				session.agent.state.messages = (await session.sessionManager.buildSessionContext()).messages;
				return success(id, "append_user_message");
			}

			case "append_session_entry": {
				await session.appendSessionEntry(command.entry);
				return success(id, "append_session_entry");
			}

			case "continue_from_leaf": {
				turnRequested = true;
				try {
					await session.continueFromLeaf();
					return success(id, "continue_from_leaf");
				} catch (err) {
					if (err instanceof ContinueFromLeafError) return error(id, command.type, err.message, err.code);
					throw err;
				}
			}

			case "resume_session": {
				turnRequested = true;
				const { answer, settled } = await session.beginResume({
					expectedSeq: command.expectedSeq,
					mode: command.mode,
					message: command.message,
					effectId: command.effectId,
					unlessStopped: command.unlessStopped,
				});
				promptCalls.add(settled);
				void settled.then(
					() => promptCalls.delete(settled),
					(err: unknown) => {
						promptCalls.delete(settled);
						const failure = { extensionPath: "runtime", event: "resume_session", ...extensionFailureFields(err) };
						recordExtensionFailure(failure);
						output(extensionErrorEvent(failure, displayDebugLogPath()));
					},
				);
				return success(id, "resume_session", answer);
			}

			case "send_custom_message": {
				// A context message that asks for no turn does not block a launch-time chain, like an extension's.
				if (command.triggerTurn === true) turnRequested = true;
				await session.sendCustomMessage(
					{
						customType: command.customType,
						content: command.content as Parameters<AgentSession["sendCustomMessage"]>[0]["content"],
						display: command.display,
						details: command.details,
					},
					{ triggerTurn: command.triggerTurn, deliverAs: command.deliverAs },
				);
				return success(id, "send_custom_message");
			}

			case "steer":
			case "follow_up": {
				const person = personInput(command.origin, hasRole);
				if (person === undefined) return error(id, command.type, ORIGIN_NOT_PERMITTED, ORIGIN_NOT_PERMITTED_CODE);
				const chain = admitInputChain(command.chainCount, session.settingsManager);
				if (chain.kind === "refused")
					return error(id, command.type, chain.refusal.message, chain.refusal.errorCode, chain.refusal.errorData);
				if (holdAutomaticInput(session, command, person))
					return success(id, command.type, { disposition: "handled", heldAsNotice: true });
				turnRequested = true;
				await handleClientInput(
					session,
					command,
					{ output, promptCalls, preflights },
					{ interactiveUser: person, connectionOrigin: turnOrigin() },
				);
				return undefined;
			}

			case "abort": {
				if (command.keepQueued === true && command.clearQueue === true) return keepQueuedConflict(id);
				if (command.intent === "stop" && !hasRole(INTERACTIVE_USER_CAPABILITY))
					return error(
						id,
						"abort",
						"stop_requires_interactive_client: declare interactive_user with set_client_info first",
					);
				secretInputs.cancelAll();
				const keepsPersonInput = command.intent === "stop" && command.keepQueued === true;
				let kept: KeptPersonInput | undefined;
				return runAbort(
					effectContext(),
					command,
					() => {
						if (keepsPersonInput) kept = session.keepPersonQueuedThroughStop();
						return (
							command.intent === "stop"
								? session.stop().finally(() => kept?.release())
								: session.abort(command.keepQueued === true ? { keepQueued: true } : undefined)
						).catch((cause: unknown) => {
							// Report quiesce failures out of band; the answer never waits on them.
							outputEvent({ type: "rpc_error", error: String(cause) });
						});
					},
					keepsPersonInput ? () => ({ keptClientMessageIds: kept?.clientMessageIds ?? [] }) : undefined,
				);
			}

			case "interrupt":
				if (command.intent === "stop" && !hasRole(INTERACTIVE_USER_CAPABILITY))
					return error(
						id,
						"interrupt",
						"stop_requires_interactive_client: declare interactive_user with set_client_info first",
					);
				if (command.intent === "stop") {
					let kept: KeptPersonInput | undefined;
					try {
						// A Stop names the user's intent, not one turn: an automatic turn that started after the named one stops too.
						const stopped = await interruptRunningTurn(
							session,
							undefined,
							() => {
								ClientAdmissions.forSession(session).noteAbort(effectContext().by);
								if (command.keepQueued === true) kept = session.keepPersonQueuedThroughStop();
								return session.stop();
							},
							command.background,
						);
						if (!stopped.interrupted) await session.stop();
						return success(
							id,
							"interrupt",
							command.keepQueued === true
								? { ...stopped, keptClientMessageIds: kept?.clientMessageIds ?? [] }
								: stopped,
						);
					} finally {
						// After the turn and the background stop: the kept input starts before the answer is written.
						kept?.release();
					}
				}
				return success(
					id,
					"interrupt",
					await interruptRunningTurn(
						session,
						command.turnId,
						() => {
							ClientAdmissions.forSession(session).noteAbort(effectContext().by);
							return session.abort(command.keepQueued === true ? { keepQueued: true } : undefined);
						},
						command.background,
					),
				);

			case "hold_input": {
				const answer = runHoldInput(session, command, {
					interactiveUser: hasRole(INTERACTIVE_USER_CAPABILITY),
					taskParent: hasRole(TASK_PARENT_CAPABILITY),
				});
				return answer.ok ? success(id, "hold_input", answer.data) : error(id, "hold_input", answer.error);
			}

			case "pause_for_run": {
				const answer = await runPauseForRun(session, command, hasRole(TASK_PARENT_CAPABILITY));
				return answer.ok ? success(id, "pause_for_run", answer.data) : error(id, "pause_for_run", answer.error);
			}

			case "resume_for_run": {
				const answer = await runResumeForRun(session, command, hasRole(TASK_PARENT_CAPABILITY));
				return answer.ok ? success(id, "resume_for_run", answer.data) : error(id, "resume_for_run", answer.error);
			}

			case "withdraw_held_input":
				if (!hasRole(INTERACTIVE_USER_CAPABILITY))
					return error(id, "withdraw_held_input", "hold_input_requires_interactive_client");
				return success(id, "withdraw_held_input", { withdrawn: session.withdrawHeldInput(command.inputId) });

			case "abort_compaction": {
				session.abortCompaction();
				return success(id, "abort_compaction");
			}

			case "reload": {
				secretInputs.close();
				const result = await session.reload();
				return success(id, "reload", result);
			}

			case "check_reload_veto": {
				return success(id, "check_reload_veto", await session.checkReloadVeto());
			}

			case "dequeue_message":
			case "edit_queued_message":
				return runQueuedInputChange(effectContext(), command);

			case "clear_queue": {
				ClientAdmissions.clearQueuedFor(session);
				const cleared = session.clearQueue({ abortWillFollow: command.abortWillFollow ?? false });
				await session.whenQueueClearRecorded();
				return success(id, "clear_queue", {
					steering: cleared.steering,
					followUp: cleared.followUp,
					ordered: [...cleared.ordered],
				});
			}

			case "get_steering_messages":
				return success(id, "get_steering_messages", {
					messages: [...session.getSteeringMessages()],
					ordered: session
						.getQueuedInputs()
						.filter((input) => input.mode === "steer")
						.map(clientFacingIdentity),
				});

			case "get_follow_up_messages":
				return success(id, "get_follow_up_messages", {
					messages: [...session.getFollowUpMessages()],
					ordered: session
						.getQueuedInputs()
						.filter((input) => input.mode === "followUp")
						.map(clientFacingIdentity),
				});

			case "abort_branch_summary":
				session.abortBranchSummary();
				return success(id, "abort_branch_summary");

			case "wake": {
				const deliveryIds = Array.isArray(command.delivery_ids)
					? command.delivery_ids.filter((entry): entry is string => typeof entry === "string")
					: undefined;
				const result = (await sessionControl?.wake(deliveryIds)) ?? {};
				return success(id, "wake", { admitted: result.admitted ?? [] });
			}

			case "admit_external_message": {
				const peer = {
					origin: connectionRoles.originOf(currentConnectionId()),
					connectionOrigin: connectionOrigin(),
					turnOrigin: turnOrigin(),
				};
				const answer = await admitExternalMessage(session, command, peer);
				if (!answer.ok) {
					const { refusal } = answer;
					return error(
						id,
						command.type,
						refusal.message,
						refusal.errorCode,
						"errorData" in refusal ? refusal.errorData : undefined,
					);
				}
				turnRequested = true;
				return success(id, command.type, answer.data);
			}

			case "new_session": {
				const options = command.parentSession ? { parentSession: command.parentSession } : undefined;
				const result = await runtimeHost.newSession(options);
				if (routingSessionId === undefined && !result.cancelled && session !== runtimeHost.session)
					await rebindAfterLocalReplacement();
				return success(id, "new_session", result);
			}

			// =================================================================
			// State
			// =================================================================

			case "set_client_info": {
				const origin = remoteOriginDeclaration(command.remoteOrigin, (declared) =>
					connectionRoles.acceptsOrigin(currentConnectionId(), declared),
				);
				if ("refusal" in origin) return error(id, "set_client_info", origin.refusal);
				const next = sessionDeclaration(
					options,
					command,
					clientCapabilities,
					(caps, incarnation) => connectionRoles.declare(currentConnectionId(), caps, incarnation),
					replaceClientCapabilities,
					commandAuthority.getStore()?.incarnation,
				);
				if (next.refusal)
					return error(
						id,
						"set_client_info",
						next.refusal,
						next.refusal === DELEGATION_INCARNATION_STALE ? "delegation_incarnation_stale" : undefined,
					);
				if (origin.origin !== undefined) connectionRoles.declareOrigin(currentConnectionId(), origin.origin);
				clientCapabilities = next.capabilities;
				if (command.capabilities !== undefined) {
					secretHandshake = true;
					secretRoute.handshake?.(command.capabilities);
					secretInputs.recheck();
				}
				if (next.grantChanged || origin.origin !== undefined) refreshGrantPresentation();
				return success(id, "set_client_info");
			}

			case "get_snapshot": {
				const snapshot = await getSnapshot(session, command, {
					lastAbortSource,
					enqueue: (markerId) => {
						if (routingSessionId !== undefined) output({ type: "snapshot_marker", markerId });
					},
				});
				return "error" in snapshot
					? error(id, "get_snapshot", snapshot.error, RPC_ERROR_INVALID_ARGUMENT)
					: success(id, "get_snapshot", snapshot.data);
			}

			case "get_state":
				return success(id, "get_state", {
					...buildRpcSessionState(session, lastAbortSource),
					answeredUiRequests: [...sessionUiAnswerLedger(session).snapshot(), ...secretInputs.answered()],
				});
			case "request_self_settle":
				return success(id, "request_self_settle", session.requestSelfSettle());

			case "get_effect_status":
				return runGetEffectStatus(effectContext(), command);

			case "get_pending_inputs":
				return success(id, "get_pending_inputs", await session.getPendingInputs(command.knownClientMessageIds));

			// =================================================================
			// Model
			// =================================================================

			case "set_model":
			case "set_favorite_models":
			case "set_scoped_models":
			case "cycle_model":
			case "get_available_models":
				return handleModelCommand(effectContext(), command);

			// =================================================================
			// Thinking
			// =================================================================

			case "set_thinking_level":
				return runSetThinkingLevel(effectContext(), command);

			case "set_permission_preset":
				return runSetPermissionPreset(runtimeHost, command);

			case "cycle_thinking_level": {
				const level = session.cycleThinkingLevel();
				if (!level) {
					return success(id, "cycle_thinking_level", null);
				}
				return success(id, "cycle_thinking_level", { level });
			}

			case "get_available_thinking_levels":
				return success(id, "get_available_thinking_levels", {
					levels: session.getAvailableThinkingLevels(),
				});

			case "get_model_thinking_level": {
				if (typeof command.provider !== "string" || typeof command.modelId !== "string") {
					return error(
						id,
						"get_model_thinking_level",
						"get_model_thinking_level requires 'provider' and 'modelId'.",
						RPC_ERROR_INVALID_ARGUMENT,
					);
				}
				const models = await session.modelRegistry.getAvailable();
				const model = models.find((m) => m.provider === command.provider && m.id === command.modelId);
				if (!model) {
					return error(
						id,
						"get_model_thinking_level",
						`Model not found: ${command.provider}/${command.modelId}`,
						RPC_ERROR_MODEL_NOT_FOUND,
					);
				}
				return success(id, "get_model_thinking_level", session.getThinkingLevelForModel(model));
			}

			// =================================================================
			// Fast mode
			// =================================================================

			case "set_fast_mode": {
				if (typeof command.enabled !== "boolean") {
					return error(id, "set_fast_mode", "set_fast_mode requires a boolean 'enabled' field.");
				}
				const model = session.model;
				if (!model) {
					return error(id, "set_fast_mode", "No active model.");
				}
				// Same entry point as the /fast command: persistence, `-fast` key normalization,
				// and pin precedence live in applyFastMode, never duplicated here.
				const result = await applyFastMode(fastModeContext(), command.enabled);
				if (!result.applied) {
					// A refusal (non-Codex model, active `:priority` pin, failed model switch) has no
					// notification channel for a command response, so it is reported as an error
					// instead of a success that silently did nothing.
					return error(id, "set_fast_mode", result.message);
				}
				const memoryModel = resolveServiceTierMemoryModel(session.modelRegistry, session.model ?? model);
				return success(id, "set_fast_mode", {
					enabled: result.enabled,
					serviceTier: result.recordedTier,
					provider: memoryModel.provider,
					modelId: memoryModel.id,
				});
			}

			case "get_fast_mode":
				return success(id, "get_fast_mode", {
					enabled: session.isFastModeActive(),
					serviceTier: session.effectiveServiceTier ?? null,
				});

			// =================================================================
			// Queue Modes
			// =================================================================

			case "set_steering_mode": {
				session.setSteeringMode(command.mode);
				return success(id, "set_steering_mode");
			}

			case "set_follow_up_mode": {
				session.setFollowUpMode(command.mode);
				return success(id, "set_follow_up_mode");
			}

			// =================================================================
			// Compaction
			// =================================================================

			case "compact": {
				const result = await session.compact(command.customInstructions);
				return success(id, "compact", result);
			}

			case "set_auto_compaction": {
				session.setAutoCompactionEnabled(command.enabled);
				return success(id, "set_auto_compaction");
			}

			// =================================================================
			// Retry
			// =================================================================

			case "set_auto_retry": {
				session.setAutoRetryEnabled(command.enabled);
				return success(id, "set_auto_retry");
			}

			case "abort_retry": {
				session.abortRetry();
				return success(id, "abort_retry");
			}

			case "set_retry_fallback": {
				if (!options.retryFallbackCommand) {
					return error(
						id,
						"set_retry_fallback",
						"set_retry_fallback is for a single-session rpc process; a host session takes open_session.retryFallback.",
					);
				}
				const profileError = sessionRetryFallbackError(command.retryFallback);
				if (profileError !== undefined || command.retryFallback === undefined) {
					return error(id, "set_retry_fallback", profileError ?? "set_retry_fallback needs retryFallback.");
				}
				// A launch-time setting: refused once this connection asked for a turn (even one not started yet), while
				// any turn runs, or once the session holds turn history, so a chain never changes under a turn or a
				// retry already in flight. Extension context messages (`custom`, e.g. one a component adds on
				// session_start) are not a turn and do not count.
				if (turnRequested || session.isStreaming || session.messages.some((message) => message.role !== "custom")) {
					return error(
						id,
						"set_retry_fallback",
						"set_retry_fallback must arrive before the session's first turn.",
					);
				}
				runtimeHost.setRetryFallback(command.retryFallback);
				return success(id, "set_retry_fallback");
			}

			// =================================================================
			// Bash
			// =================================================================

			case "navigate_tree": {
				// Addressing refusals. The command type forbids both spellings at once and neither of
				// them, so TypeScript narrows these branches to `never` - they exist for the inbound
				// JSON no type can police, which is why the command name is written out here.
				if (command.entryId !== undefined && command.targetId !== undefined) {
					return error(id, "navigate_tree", "navigate_tree takes either entryId or targetId, not both");
				}
				if (command.entryId === undefined && command.targetId === undefined) {
					return error(id, "navigate_tree", "navigate_tree requires entryId or targetId");
				}
				const targetId = command.entryId ?? command.targetId;
				if (typeof targetId !== "string" || targetId.length === 0) {
					return error(id, command.type, "navigate_tree requires a non-empty entryId or targetId");
				}
				if (command.intent !== undefined && command.intent !== "select" && command.intent !== "resume") {
					return error(id, command.type, "navigate_tree intent must be select or resume");
				}
				try {
					// Core owns selection/resumption, summaries, cancellation, and root reset.
					// Pass the requested entry itself, not a client- or handler-computed parent.
					const result = await session.navigateTree(targetId, {
						...(command.intent !== undefined ? { intent: command.intent } : {}),
						summarize: command.summarize,
						customInstructions: command.customInstructions,
						replaceInstructions: command.replaceInstructions,
						label: command.label,
						expectedLeafId: command.expectedLeafId,
					});
					const leafId = session.sessionManager.getLeafId();
					if (command.targetId !== undefined) {
						return success(id, command.type, { ...result, leafId });
					}
					if (result.cancelled) {
						return success(id, command.type, {
							outcome: "cancelled",
							leafId,
							...(result.aborted ? { aborted: true } : {}),
						});
					}
					return success(id, command.type, {
						outcome: "navigated",
						leafId,
						...(result.editorText !== undefined ? { editorText: result.editorText } : {}),
						...(result.summaryEntry ? { summaryEntryId: result.summaryEntry.id } : {}),
					});
				} catch (err) {
					if (err instanceof AssistantEditError || err instanceof SessionStreamingError) {
						return error(id, command.type, err.message, err.code);
					}
					throw err;
				}
			}

			case "record_bash_result":
				session.recordBashResult(command.command, command.result, {
					excludeFromContext: command.excludeFromContext,
				});
				return success(id, "record_bash_result");

			case "release_tool_barrier":
				return success(id, "release_tool_barrier", { released: session.releaseToolBarrier(command.barrierId) });

			case "set_label":
				session.sessionManager.appendLabelChange(command.entryId, command.label);
				return success(id, "set_label");

			case "bash": {
				if (sessionToolsDisabled(runtimeHost.launchProfile))
					return error(
						id,
						"bash",
						`${RPC_ERROR_TOOLS_DISABLED}: this session was opened with no tools`,
						RPC_ERROR_TOOLS_DISABLED,
					);
				if (routingSessionId !== undefined) outputEvent({ type: "bash_start" });
				try {
					const eventResult = await session.extensionRunner.emitUserBash({
						type: "user_bash",
						command: command.command,
						excludeFromContext: command.excludeFromContext ?? false,
						cwd: session.sessionManager.getCwd(),
					});
					if (eventResult?.result) {
						session.recordBashResult(command.command, eventResult.result, {
							excludeFromContext: command.excludeFromContext,
						});
						return success(id, "bash", eventResult.result);
					}
					const result = await session.executeBash(command.command, undefined, {
						excludeFromContext: command.excludeFromContext,
						id: command.executionId,
						// Functions cannot cross JSONL. Host extensions may still provide the
						// executable operations object; client-supplied data is only a wire-safe hint.
						operations: eventResult?.operations,
					});
					return success(id, "bash", result);
				} finally {
					if (routingSessionId !== undefined) outputEvent({ type: "bash_end" });
				}
			}

			case "abort_bash": {
				session.abortBash();
				return success(id, "abort_bash");
			}

			case "cleanup_bash_output":
				await session.cleanupBashOutput(command.path);
				return success(id, "cleanup_bash_output");

			// =================================================================
			// Session
			// =================================================================

			case "get_session_stats": {
				const stats = await session.getSessionStats();
				return success(id, "get_session_stats", stats);
			}

			case "resolve_path":
				return success(
					id,
					"resolve_path",
					resolveMessagePath({
						path: command.path,
						cwd: session.cwd,
						projectRoot: messagePathProjectRoot(session.cwd),
					}),
				);

			case "memory_report": {
				const answer = await answerMemoryReport(session);
				return answer.ok ? success(id, "memory_report", answer.data) : error(id, "memory_report", answer.error);
			}

			case "export_html": {
				const path = await session.exportToHtml(command.outputPath, { themeName: command.themeName });
				return success(id, "export_html", { path });
			}

			case "export_jsonl": {
				return success(id, "export_jsonl", { path: await session.exportToJsonl(command.outputPath) });
			}

			case "switch_session": {
				const result = await runtimeHost.switchSession(command.sessionPath, { cwdOverride: command.cwdOverride });
				if (routingSessionId === undefined && !result.cancelled && session !== runtimeHost.session)
					await rebindAfterLocalReplacement();
				return success(id, "switch_session", result);
			}

			case "fork": {
				const result = await runtimeHost.fork(command.entryId, { position: command.position });
				if (routingSessionId === undefined && !result.cancelled && session !== runtimeHost.session)
					await rebindAfterLocalReplacement();
				return success(id, "fork", { text: result.selectedText, cancelled: result.cancelled });
			}

			case "edit_assistant_message": {
				if (
					typeof command.entryId !== "string" ||
					command.entryId.length === 0 ||
					typeof command.text !== "string"
				) {
					return error(id, command.type, "edit_assistant_message requires a non-empty entryId and a text string");
				}
				try {
					const result = await session.editAssistantMessage(command.entryId, command.text, {
						summarize: command.summarize,
						customInstructions: command.customInstructions,
						expectedLeafId: command.expectedLeafId,
					});
					const leafId = session.sessionManager.getLeafId();
					if (result.unchanged) {
						return success(id, command.type, { outcome: "unchanged", leafId });
					}
					if (result.cancelled) {
						return success(id, command.type, {
							outcome: "cancelled",
							leafId,
							...(result.aborted ? { aborted: true } : {}),
						});
					}
					const entry = result.entryId ? await session.sessionManager.getEntry(result.entryId) : undefined;
					if (entry?.type !== "message" || leafId === null) {
						return error(id, command.type, "Edited assistant entry was not persisted");
					}
					return success(id, command.type, {
						outcome: "edited",
						entry,
						leafId,
						...(result.summaryEntry ? { summaryEntryId: result.summaryEntry.id } : {}),
					});
				} catch (err) {
					if (err instanceof AssistantEditError || err instanceof SessionStreamingError) {
						return error(id, command.type, err.message, err.code);
					}
					throw err;
				}
			}

			case "edit_user_message": {
				if (
					typeof command.entryId !== "string" ||
					command.entryId.length === 0 ||
					typeof command.text !== "string"
				) {
					return error(id, command.type, "edit_user_message requires a non-empty entryId and a text string");
				}
				try {
					const result = await session.editUserMessage(command.entryId, command.text, {
						summarize: command.summarize,
						customInstructions: command.customInstructions,
						expectedLeafId: command.expectedLeafId,
					});
					const leafId = session.sessionManager.getLeafId();
					if (result.unchanged) {
						return success(id, command.type, { outcome: "unchanged", leafId });
					}
					if (result.cancelled) {
						return success(id, command.type, {
							outcome: "cancelled",
							leafId,
							...(result.aborted ? { aborted: true } : {}),
						});
					}
					const entry = result.entryId ? await session.sessionManager.getEntry(result.entryId) : undefined;
					if (entry?.type !== "message" || leafId === null) {
						return error(id, command.type, "Edited user entry was not persisted");
					}
					return success(id, command.type, {
						outcome: "edited",
						entry,
						leafId,
						...(result.summaryEntry ? { summaryEntryId: result.summaryEntry.id } : {}),
					});
				} catch (err) {
					if (
						err instanceof UserEditError ||
						err instanceof AssistantEditError ||
						err instanceof SessionStreamingError
					) {
						return error(id, command.type, err.message, err.code);
					}
					throw err;
				}
			}

			case "clone": {
				const leafId = session.sessionManager.getLeafId();
				if (!leafId) {
					return error(id, "clone", "Cannot clone session: no current entry selected");
				}
				const result = await runtimeHost.fork(leafId, { position: "at" });
				if (routingSessionId === undefined && !result.cancelled && session !== runtimeHost.session)
					await rebindAfterLocalReplacement();
				return success(id, "clone", { cancelled: result.cancelled });
			}

			case "get_fork_messages": {
				const messages = await session.getUserMessagesForForking();
				return success(id, "get_fork_messages", { messages });
			}

			case "get_entries":
				return answerGetEntries(session, command);

			case "get_tree": {
				const sessionManager = session.sessionManager;
				const tree = await sessionManager.getTree();
				// getTree returns defensive nodes; keep the persisted entries diagnostic-bearing.
				const nodes = [...tree];
				for (const node of nodes) {
					node.entry = describeUsageLimitEntry(node.entry);
					for (const child of node.children) nodes.push(child);
				}
				session.releaseFullHistoryView();
				return success(id, "get_tree", { tree, leafId: sessionManager.getLeafId() });
			}

			case "get_last_assistant_text": {
				const text = session.getLastAssistantText();
				return success(id, "get_last_assistant_text", { text });
			}

			case "import_jsonl": {
				const result = await runtimeHost.importFromJsonl(command.inputPath, command.cwdOverride);
				if (routingSessionId === undefined && !result.cancelled && session !== runtimeHost.session)
					await rebindAfterLocalReplacement();
				return success(id, "import_jsonl", result);
			}

			case "set_session_name": {
				const name = command.name.trim();
				if (!name) {
					return error(id, "set_session_name", "Session name cannot be empty");
				}
				session.setSessionName(name);
				return success(id, "set_session_name");
			}

			case "set_session_archived": {
				setSessionArchived(session.sessionManager, command.archived);
				outputEvent({ type: "session_archived_changed", archived: command.archived });
				return success(id, "set_session_archived");
			}

			case "set_session_settled": {
				// Read as unknown: a local client's `by` is unchecked by the inbound schema.
				const parsed = parseSessionSettled(command);
				if (!parsed.ok) return error(id, "set_session_settled", parsed.error, RPC_ERROR_INVALID_ARGUMENT);
				setSessionSettled(session.sessionManager, parsed.value);
				outputEvent({ type: "session_settled_changed", ...settledFields(parsed.value) });
				return success(id, "set_session_settled");
			}

			case "record_user_activity": {
				// `prompt` activity is emitted by prompt admission itself; a client may only report a draft.
				// Read as unknown: the wire value is unchecked, whatever the declared command type says.
				const kind: unknown = command.kind;
				if (kind !== "draft") {
					return error(
						id,
						"record_user_activity",
						'record_user_activity: kind must be "draft"',
						RPC_ERROR_INVALID_ARGUMENT,
					);
				}
				session.recordUserActivity("draft");
				return success(id, "record_user_activity");
			}

			// =================================================================
			// Messages
			// =================================================================

			case "get_subscription_limits": {
				return success(id, "get_subscription_limits", { accounts: subscriptionLimits.snapshot() });
			}

			case "get_messages": {
				return success(id, "get_messages", {
					messages: session.messages.map((message) =>
						message.role === "assistant" ? describeUsageLimitMessage(message) : message,
					),
				});
			}

			// On-demand fetch of a media block a `media_placeholders` client received as
			// an `image_ref` stub. Durable session entries first (they survive the live
			// message window being compacted away), then the live messages for a result
			// that has not been persisted yet.
			case "get_media": {
				const { toolCallId, contentIndex } = command;
				const content = await findToolResultMedia(session, toolCallId, contentIndex);
				if (!content) {
					return error(id, "get_media", RPC_ERROR_MEDIA_NOT_FOUND, RPC_ERROR_MEDIA_NOT_FOUND);
				}
				return success(id, "get_media", { toolCallId, contentIndex, content });
			}

			// =================================================================
			// Commands (available for invocation via prompt)
			// =================================================================

			case "get_commands": {
				return success(id, "get_commands", { commands: buildRpcCommandsForSession(session) });
			}

			case "get_loaded_surfaces": {
				// A read answers with the inventory and never announces: changes are announced by their own notifications.
				await requestMcpWireStatus();
				return success(id, "get_loaded_surfaces", currentLoadedSurfaces().data);
			}

			case "get_project_trust":
				return success(id, "get_project_trust", await readProjectTrust(session));

			case "set_project_trust": {
				const result = await writeProjectTrust(session, command.choice, (task) =>
					runtimeHost.runInProjectTrustChangeOrder(task),
				);
				return result.ok
					? success(id, "set_project_trust", result.data)
					: error(id, "set_project_trust", result.message, result.errorCode);
			}

			case "get_project_settings":
				return success(id, "get_project_settings", readProjectSettings(session));

			case "set_project_setting": {
				const result = await writeProjectSetting(session, command.key, command.value);
				return result.ok
					? success(id, "set_project_setting", result.data)
					: error(id, "set_project_setting", result.message, result.errorCode);
			}

			case "read_project_file": {
				const result = await readProjectFile(session, command.path);
				return result.ok
					? success(id, "read_project_file", result.data)
					: error(id, "read_project_file", result.message, result.errorCode, result.errorData);
			}

			case "write_project_file": {
				const result = await writeProjectFile(session, command.path, command.content, command.ifEtag);
				return result.ok
					? success(id, "write_project_file", result.data)
					: error(id, "write_project_file", result.message, result.errorCode, result.errorData);
			}

			case "get_project_mcp_servers": {
				const result = await getProjectMcpServers(session);
				return result.ok
					? success(id, "get_project_mcp_servers", result.data)
					: error(id, "get_project_mcp_servers", result.message, result.errorCode, result.errorData);
			}

			case "set_project_mcp_servers": {
				const result = await setProjectMcpServers(session, command.patch, command.ifEtag);
				return result.ok
					? success(id, "set_project_mcp_servers", result.data)
					: error(id, "set_project_mcp_servers", result.message, result.errorCode, result.errorData);
			}

			case "read_project_skill_file": {
				const result = await readProjectSkillFile(session, command.skill);
				return result.ok
					? success(id, "read_project_skill_file", result.data)
					: error(id, "read_project_skill_file", result.message, result.errorCode, result.errorData);
			}

			case "write_project_skill_file": {
				const result = await writeProjectSkillFile(session, command.skill, command.content, command.ifEtag);
				return result.ok
					? success(id, "write_project_skill_file", result.data)
					: error(id, "write_project_skill_file", result.message, result.errorCode, result.errorData);
			}

			case "read_user_skill_file": {
				const result = await readUserSkillFile(session, command.skill);
				return result.ok
					? success(id, "read_user_skill_file", result.data)
					: error(id, "read_user_skill_file", result.message, result.errorCode, result.errorData);
			}

			case "write_user_skill_file": {
				const origin = connectionRoles.originOf(currentConnectionId());
				const result = await writeUserSkillFile(session, command.skill, command.content, command.ifEtag, origin);
				return result.ok
					? success(id, "write_user_skill_file", result.data)
					: error(id, "write_user_skill_file", result.message, result.errorCode, result.errorData);
			}

			case "list_background":
				return success(id, "list_background", session.backgroundSet);

			case "read_extension_state": {
				if (command.name.trim().length === 0)
					return error(id, command.type, "Extension RPC request name cannot be empty");
				try {
					const data = await session.extensionRunner.readObservableState({
						name: command.name,
						data: command.data,
						sessionNamed: command.sessionId !== undefined,
					});
					return success(id, "read_extension_state", data);
				} catch (cause) {
					if (cause instanceof ObservableReadError) return error(id, command.type, cause.message, cause.code);
					throw cause;
				}
			}

			case "extension_request":
			case "eval_cells.list":
			case "eval_cells.peek":
			case "eval_cells.stop": {
				const name = command.type === "extension_request" ? command.name.trim() : command.type;
				if (name.length === 0) return error(id, command.type, "Extension RPC request name cannot be empty");
				try {
					const data = await session.extensionRunner.requestRpc(
						name,
						command.type === "extension_request" ? command.data : command,
						requestContext,
					);
					return success(id, command.type, data);
				} catch (cause) {
					if (
						cause instanceof ExtensionRpcRequestNotFoundError &&
						(name === "eval_cells.list" || name === "eval_cells.peek" || name === "eval_cells.stop")
					) {
						return error(
							id,
							command.type,
							"Eval cell controls are unavailable in this session",
							RPC_ERROR_EVAL_CELLS_UNAVAILABLE,
						);
					}
					if (
						cause instanceof Error &&
						"code" in cause &&
						(cause.code === RPC_ERROR_EVAL_CELL_NOT_FOUND || cause.code === RPC_ERROR_INVALID_EVAL_CELL_REQUEST)
					) {
						return error(id, command.type, cause.message, cause.code);
					}
					throw cause;
				}
			}

			// =================================================================
			// Auth (task 13)
			// =================================================================

			case "get_auth_providers": {
				const modelRegistry = session.modelRegistry;
				await modelRegistry.authStorage.readWhileBusy();
				const oauthInfos = buildLoginProviderInfos(modelRegistry, "oauth");
				const apiKeyInfos = buildLoginProviderInfos(modelRegistry, "api_key");
				const providers: RpcAuthProvider[] = [...oauthInfos, ...apiKeyInfos].map((info) => {
					const origin = modelRegistry.getProviderOrigin(info.id);
					const loginId = modelRegistry.authStorage.get(info.id)?.loginId;
					return {
						id: info.id,
						name: info.name,
						authType: info.authType,
						status: authMethodStatus(modelRegistry, info),
						...storedKeyHint(modelRegistry, info),
						...(origin === undefined ? {} : { origin }),
						...(loginId === undefined ? {} : { loginId }),
					};
				});
				// Read after the rows: building them re-reads a store that failed to load (#4413).
				const storeError = modelRegistry.authStorage.getLoadError();
				const storeBusy = modelRegistry.authStorage.isCredentialStoreBusy();
				return success(id, "get_auth_providers", {
					providers,
					...(storeError ? { storeError } : {}),
					...(storeBusy ? { storeBusy: true as const } : {}),
				});
			}

			case "login_start": {
				// Respond IMMEDIATELY: success:true means the flow has started. The
				// URL and terminal result are delivered via auth_login_url /
				// auth_login_end events, because an interactive OAuth round-trip
				// cannot fit within the request timeout.
				void startLogin(command.provider, command.slotId);
				return success(id, "login_start");
			}

			case "login_cancel": {
				const controller = activeLogins.get(command.provider);
				controller?.abort();
				return success(id, "login_cancel");
			}

			case "login_api_key": {
				const credential = await apiKeyLoginCredential(
					session.modelRuntime.getProvider(command.provider),
					command.key,
					command.region,
				);
				const replacement = session.modelRegistry.authStorage.set(command.provider, credential);
				// The response carries what this key replaced (senpi#3448). Consume the record before the
				// await below, so no record is pending across it and a concurrent OAuth login keeps its own (#3952).
				session.modelRegistry.authStorage.takeReplacement(command.provider);
				// Answer after the registry sees the key: a client re-reading auth status on this
				// response must not get the pre-login snapshot (#2384).
				await session.modelRegistry.refresh();
				return success(id, "login_api_key", replacement);
			}

			case "verify_api_key": {
				const signal = AbortSignal.timeout(15_000);
				// A region moves the probe to the host the region's accounts live on (senpi#5649);
				// without one the catalog host is probed, as before.
				const baseUrl =
					command.region === undefined
						? undefined
						: await verifyApiKeyRegionBaseUrl(
								session.modelRuntime.getProvider(command.provider),
								command.key,
								command.region,
								signal,
							);
				const verification = await verifyApiKey({
					models: session.modelRegistry.getAll(),
					provider: command.provider,
					key: command.key,
					...(baseUrl === undefined ? {} : { baseUrl }),
					signal,
				});
				return success(id, "verify_api_key", verification);
			}

			case "logout": {
				// The runtime's logout signs every Claude CLI account out of the CLI before deleting the credential
				// (senpi#4436); a provider-wide logout drops the runtime key too, as `AuthStorage.logout` did. `slotId`
				// signs out one ChatGPT account and keeps its registration.
				if (command.slotId !== undefined)
					selectedOAuthAccount(session.modelRegistry.authStorage, command.provider, command.slotId);
				let signedOut: Awaited<ReturnType<typeof session.modelRuntime.logoutProvider>>;
				try {
					signedOut = await session.modelRuntime.logoutProvider(command.provider, {
						slotId: command.slotId,
						expectedLoginId: command.expectedLoginId,
					});
				} catch (cause) {
					// The shown sign-in was replaced or removed; nothing changed, so the client re-reads and asks again (senpi#7406).
					if (cause instanceof ModelsError && (cause.code === "stale_login" || cause.code === "linked_signin"))
						return error(id, "logout", cause.message, cause.code);
					throw cause;
				}
				const { notices, revocation } = signedOut;
				if (command.slotId === undefined) session.modelRegistry.authStorage.removeRuntimeApiKey(command.provider);
				await session.modelRegistry.refresh();
				const data = {
					...(notices.length === 0 ? {} : { notices: [...notices] }),
					...(revocation === undefined ? {} : { status: revocation.status }),
				};
				return success(id, "logout", Object.keys(data).length === 0 ? undefined : data);
			}

			case "get_provider_accounts": {
				const activeName = session.modelRuntime.getActiveCredentialAccount(
					command.provider,
					session.sessionManager.getSessionId(),
				);
				const listing = await listCredentialAccounts(
					session.modelRegistry.authStorage,
					command.provider,
					process.env,
					undefined,
					activeName,
				);
				return success(id, "get_provider_accounts", {
					accounts: listing.accounts,
					ordered: listing.ordered,
					...(listing.soonestUnblockAt === undefined ? {} : { soonestUnblockAt: listing.soonestUnblockAt }),
				});
			}

			case "account_pin": {
				await pinCredentialAccount(session.modelRegistry.authStorage, command.provider, command.name);
				return success(id, "account_pin");
			}

			case "account_remove": {
				let removed: Awaited<ReturnType<typeof removeCredentialAccount>>;
				try {
					removed = await removeCredentialAccount(
						session.modelRegistry.authStorage,
						command.provider,
						command.name,
					);
				} catch (cause) {
					// Refused before anything was removed; the code lets a client tell why without reading the message.
					if (cause instanceof CredentialAccountRemoveError)
						return error(id, "account_remove", cause.message, cause.code);
					if (cause instanceof LinkedSignInError)
						return error(
							id,
							"account_remove",
							`Cannot remove ${command.name}: this sign-in is shared from another account`,
							cause.code,
						);
					throw cause;
				}
				const data = {
					...(removed.notice === undefined ? {} : { notice: removed.notice }),
					...(await nextAccountAfterRemoval(session, command.provider)),
				};
				return success(id, "account_remove", Object.keys(data).length === 0 ? undefined : data);
			}

			case "test_provider_account": {
				try {
					const check = await testClaudeCliAccount({
						provider: command.provider,
						name: command.name,
						cwd: session.cwd,
						projectTrusted: await session.settingsManager.refreshProjectTrust(),
						store: session.modelRegistry.authStorage,
					});
					return success(id, "test_provider_account", { check });
				} catch (testError) {
					if (testError instanceof ProviderAccountTestError)
						return error(id, "test_provider_account", testError.code);
					throw testError;
				}
			}

			case "account_reset": {
				if (typeof command.provider !== "string" || typeof command.name !== "string") {
					return error(id, "account_reset", "provider and name must be strings", "invalid_argument");
				}
				try {
					await resetCredentialAccount(session.modelRegistry.authStorage, command.provider, command.name);
				} catch (resetError: unknown) {
					if (resetError instanceof CredentialAccountNotFoundError) {
						return error(
							id,
							"account_reset",
							"Provider account not found. Refresh the account list.",
							resetError.code,
						);
					}
					return error(id, "account_reset", "Could not reset this account. Try again.", "account_reset_failed");
				}
				return success(id, "account_reset");
			}

			case "account_order": {
				const names: unknown = command.names;
				if (names !== null && !(Array.isArray(names) && names.every((name) => typeof name === "string"))) {
					throw new Error("account_order names must be an array of account names, or null to clear the order");
				}
				await orderCredentialAccounts(session.modelRegistry.authStorage, command.provider, command.names);
				return success(id, "account_order");
			}

			default: {
				const unknownCommand = command as { type: string; sessionId?: string };
				// senpi#5748: a connection that reaches this handler with one of these has no compact transport.
				if (COMPACT_TRANSPORT_METHODS.has(unknownCommand.type))
					return compactTransportDisabled({ ...unknownCommand, id });
				return error(id, unknownCommand.type, `Unknown command: ${unknownCommand.type}`);
			}
		}
	};

	const handleInputLine = async (line: string, requestContext?: ExtensionRpcRequestContext): Promise<void> => {
		let parsed: unknown;
		try {
			parsed = JSON.parse(line);
		} catch {
			output(error(undefined, "parse", "Failed to parse command: invalid JSON"));
			await waitForRpcBackpressure();
			return;
		}

		const shapeError = rpcCommandShapeError(parsed);
		if (shapeError) {
			output(error(undefined, "parse", shapeError));
			await waitForRpcBackpressure();
			return;
		}

		if (
			typeof parsed === "object" &&
			parsed !== null &&
			"type" in parsed &&
			parsed.type === "extension_ui_progress"
		) {
			const progress = parsed as RpcExtensionUIProgress;
			if (secretInputs.has(progress.id) || ("secret" in parsed && parsed.secret === true)) {
				output(refusedExtensionUiResponse(progress.id, "invalid_secret_response"));
				return;
			}
			// One correlated reply, after the question_updated the draft causes: a forwarder waits for a reply to every
			// record it passes on, and must not need a list of records that have none (senpi#5761).
			output(extensionUiProgressReply(progress.id, questions.progress(progress)));
			return;
		}

		if (isHostResponse(parsed)) {
			output(answerHostResponse(parsed, (frame) => relocation?.respond(frame) ?? "unknown"));
			return;
		}

		// Handle extension UI responses
		if (
			typeof parsed === "object" &&
			parsed !== null &&
			"type" in parsed &&
			parsed.type === "extension_ui_response"
		) {
			const response = parsed as RpcExtensionUIResponse;
			const requestId = answeredUiRequestId(response);
			const owner =
				(requestId === undefined ? undefined : sessionDialogRequests.get(session)?.find(requestId)) ??
				dialogBinding;
			const sender = options.clientInfo?.connectionId();
			const reply = answerExtensionUiResponse(response, {
				secretInputs,
				grantRequests: owner.grantRequests,
				workerSecurityBridge: options.workerSecurityBridge === true,
				sender,
				grantCapable: () =>
					sender === undefined
						? clientCapabilities?.includes("grant_select") === true
						: options.clientInfo?.hasCapability?.(sender, "grant_select") === true,
				questions,
				dialogs: owner.dialogs,
				routed: routingSessionId !== undefined,
				ledger: sessionUiAnswerLedger(session),
				// An answer is a person's input by its entry point, whatever the connection role.
				beforeAnswer: () => session.admitHumanAnswer(),
				answeredBy: connectionRoles.originOf(sender),
			});
			if (reply) output(reply);
			return;
		}

		const command = parsed as RpcCommand;
		const payloadError = rpcCommandPayloadError(command);
		const messageLengthError = rpcMessageLengthError(command);
		if (payloadError || messageLengthError) {
			output(error(command.id, command.type, payloadError ?? messageLengthError!));
			await waitForRpcBackpressure();
			return;
		}
		try {
			// senpi#6342: the record's own handling, and the first run it starts, run under the record's origin.
			const response = await runInRecordScope(recordTurnOrigin(command, turnOrigin()), () =>
				handleCommand(command, requestContext),
			);
			if (response) {
				output(response);
				await waitForRpcBackpressure();
			}
		} catch (commandError: unknown) {
			const { errorCode, errorData } = commandErrorFields(commandError);
			output(
				error(
					command.id,
					command.type,
					commandError instanceof Error ? commandError.message : String(commandError),
					errorCode,
					errorData,
				),
			);
			await waitForRpcBackpressure();
		}
	};

	// A single-session connection hears its account's new limit windows as they are reported. A host
	// session's handler (it has a routing `sessionId`) does not: the host broadcasts the record once.
	const stopLimitEvents =
		options.sessionId === undefined
			? subscriptionLimits.subscribe((limits) => outputEvent({ type: "subscription_limits", ...limits }))
			: () => {};
	const dispose = async (disposeOptions: { readonly processExit?: boolean } = {}): Promise<void> => {
		unbindMcpForms?.();
		grantPresentationAbort.abort();
		detachGrantPresentation?.();
		unsubscribeSecurityNotices?.();
		stopLimitEvents();
		sessionControl?.dispose();
		sessionControl = undefined;
		const relocationSettled = relocation?.dispose();
		relocation = undefined;
		questions.cancelAll();
		secretInputs.dispose();
		pendingExtensionRequests.close();
		unregisterDialogBinding?.();
		unregisterDialogBinding = undefined;
		unsubscribeProviderAccountEvents();
		unsubscribe?.();
		unsubscribeStructured?.();
		unsubscribeBackpressure?.();
		unsubscribeLoadedSurfaces?.();
		unsubscribeEventStreams();
		unsubscribe = undefined;
		unsubscribeStructured = undefined;
		unsubscribeBackpressure = undefined;
		unsubscribeLoadedSurfaces = undefined;
		// The session teardown aborts the run after this dispose: a relocation answer already given reaches its tool first.
		await relocationSettled;
		if (options.disposeRuntime !== false) {
			await runtimeHost.dispose(disposeOptions);
		}
	};

	// Perform the initial bind synchronously-scheduled so the handler is ready
	// as soon as the caller awaits `ready`.
	let unbindMcpForms: (() => void) | undefined;
	const ready = rebindSession();

	return {
		ready,
		async handleInputLine(line: string) {
			const requestContext = rpcOwners.capture()?.context;
			await ready;
			await handleInputLine(line, requestContext);
		},
		pendingPrompts() {
			return [...promptCalls];
		},
		openPreflights() {
			return preflights.list();
		},
		setClientCapabilities(capabilities) {
			replaceClientCapabilities([...capabilities]);
			refreshGrantPresentation();
		},
		setAnswererPresence(present) {
			answererPresence.set(present);
		},
		sessionPersisted() {
			boundIdentity = { sessionId: session.sessionId, sessionFile: session.sessionFile };
		},
		isShutdownRequested() {
			return shutdownRequested;
		},
		cancelPendingExtensionUiRequests() {
			secretInputs.cancelAll();
			questions.cancelAll();
			pendingExtensionRequests.cancelAll();
		},
		connectionDetached(connectionId) {
			for (const [id, owner] of secretOwners)
				if (owner.connection === connectionId) {
					owner.cancel?.();
					secretOwners.delete(id);
				}
			relocation?.connectionDetached(connectionId);
		},
		replayExtensionEvents(receiver) {
			session.extensionRunner.replayRpcState(({ name, data }) => receiver({ type: "extension_event", name, data }));
		},
		replayBackgroundSet(receiver) {
			receiver(backgroundSetEvent(session.backgroundSet));
		},
		async dispose(disposeOptions) {
			rpcOwners.dispose();
			await ready;
			await dispose(disposeOptions);
		},
	};
}
