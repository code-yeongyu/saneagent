import { bindToProviderScope, runWithProviderScope } from "@earendil-works/pi-ai/node/provider-scope";
import {
	BindingGeneration,
	carriesExtensionOwner,
	type ExtensionOwner,
	leftWithIncarnation,
} from "./extension-owner.ts";
import type { AgentSessionRuntime } from "../../core/agent-session-runtime.ts";
import {
	type RecoveryCarrier,
	recoveryCarrier,
	setSessionRecoveryEpoch,
} from "../../core/session-recovery-identity.ts";
import { executionCallKey } from "../../core/session-call-keys.ts";
import { CanonicalPairing, carryCanonical } from "./compact-canonical-pairing.ts";
import type { CanonicalRecord, CanonicalUnit } from "./compact-lane-transitions.ts";
import { CompactProducerStamp } from "./compact-producer-stamp.ts";
import {
	createRpcConnectionHandler,
	type RpcConnectionHandler,
	type RpcConnectionOptions,
	type RpcConnectionSink,
} from "./connection-handler.ts";
import { enqueueLegacyRecord } from "./legacy-record-depth.ts";
import type { PromptPreflight } from "./prompt-preflights.ts";
import { createToolAttributionSpans } from "./session-attribution.ts";
import type { SessionEventWriter } from "./session-event-writer.ts";
import type { RpcSessionEntry } from "./session-registry.ts";
import { structuredLaneEnabled } from "./structured-session-records.ts";

/** A session-owned adapter around the classic command and extension-UI wiring. */
export interface RpcSessionBinding {
	handle(command: object): Promise<void>;
	setClientCapabilities?(capabilities: readonly string[]): void;
	/** senpi#7572: whether one of the run's designated answerers is attached; only a run that asked hears it. */
	setAnswererPresence?(present: boolean): void;
	/** The session acquired its durable file without a rebind; see `RpcConnectionHandler.sessionPersisted`. */
	sessionPersisted?(): void;
	cancelPendingExtensionUiRequests?(): void;
	/**
	 * A connection of the shared host left this session (`close_session`, a dropped or detached connection), as the
	 * transport incarnation `incarnation` (its owner id; senpi#4788), or undefined when none was registered.
	 */
	connectionDetached?(connectionId: string, incarnation: string | undefined): void;
	/** Sends the session's current extension state to one receiver (a connection that just attached). */
	replayExtensionEvents?(receiver: (record: object) => void): void;
	/** Sends the session's current background set to one receiver (senpi#7862). */
	replayBackgroundSet?(receiver: (record: object) => void): void;
	/** `prompt` calls this binding started that have not settled, preflight included. */
	pendingPrompts?(): readonly Promise<unknown>[];
	/** The input preflights not yet answered; a draining host abandons each once it is overdue (senpi#8061, senpi#8514). */
	openPreflights?(): readonly PromptPreflight[];
	dispose(): Promise<void>;
}

/**
 * Creates the extension UI bridge and subscriptions within the entry's provider
 * scope. The classic handler remains the single source of command semantics.
 */
export async function createRpcSessionBinding(
	sessionId: string,
	entry: RpcSessionEntry,
	writer: SessionEventWriter,
	requestClose: () => void,
	options: Pick<RpcConnectionOptions, "capabilities" | "clientInfo" | "connectionRoles"> = {},
): Promise<RpcSessionBinding> {
	if (entry.worker) return entry.worker.bind(sessionId, writer, requestClose, options);
	if (!entry.runtime) throw new Error("Session runtime was not created");
	let rpcBindingGeneration = new BindingGeneration();
	const rpcOwnersByConnection = new Map<string, ExtensionOwner>();
	// An in-process session executes its tools ON the host loop, so the tool this
	// session is inside is what the loop-lag watchdog blames for a stall. The record
	// stream already carries that transition; no extra subscription is needed.
	const toolSpans = createToolAttributionSpans(sessionId);
	const lane = entry.acceptance;
	if (lane) setSessionRecoveryEpoch(entry.runtime.session, lane.recoveryEpoch);
	if (lane) writer.registerAcceptance(sessionId, lane);
	// The manager whose journal the lane follows; a replacement's bootstrap moves the lane to the new one.
	let journaled = lane ? entry.runtime.session.sessionManager : undefined;
	// One acceptance unit per legacy record or block control (RULING-26 Q2); a worker frames it, in process the lane folds it.
	const structured = structuredLaneEnabled();
	const pairing = structured ? new CanonicalPairing() : undefined;
	const stamp = new CompactProducerStamp();
	const unit = (
		carrier: RecoveryCarrier | undefined,
		record: CanonicalRecord | undefined,
		legacy?: object,
	): CanonicalUnit | undefined => {
		const { ordinal, firstOrdinal } = stamp.stamp(carrier, record, legacy);
		return carrier && record && firstOrdinal !== undefined ? { record, carrier, ordinal, firstOrdinal } : undefined;
	};
	const enqueueRecord = (record: object): void => {
		if (entry.speculative) return;
		toolSpans.observe(record);
		const canonical = pairing?.take(record);
		const refused = pairing?.refused(record) === true;
		// Accepted before the writer serializes or routes it; a replacement is the next incarnation's bootstrap.
		if (lane && "type" in record && record.type === "session_replaced") {
			journaled = entry.runtime?.session.sessionManager;
			lane.bootstrap({ transcript: journaled?.beginTranscriptJournal() ?? [] });
			stamp.forget();
			if (entry.runtime) setSessionRecoveryEpoch(entry.runtime.session, lane.recoveryEpoch);
		} else if (lane) {
			lane.applyTranscript(journaled?.drainTranscript() ?? []);
			const carrier = recoveryCarrier(record);
			lane.accept(record, carrier, unit(carrier, canonical, record), refused, executionCallKey(record));
		} else carryCanonical(record, canonical, refused);
		enqueueLegacyRecord(writer, sessionId, record);
	};
	// Attachments share one entry, so resolve the host from the live runtime. In
	// particular, switch_session must use the entry's replacement-aware method
	// instead of a runtime captured during open_session.
	const runtimeHost = new Proxy({} as AgentSessionRuntime, {
		get(_target, property) {
			if (property === "switchSession" && entry.switchSession) return entry.switchSession;
			if (property === "setRebindSession")
				return (callback?: Parameters<AgentSessionRuntime["setRebindSession"]>[0]) => {
					entry.rebindSession =
						lane && callback
							? async (session) => {
									await lane.generations.bind(session.sessionId);
									await callback(session);
								}
							: callback;
					entry.runtime?.setRebindSession(entry.rebindSession);
				};
			const runtime = entry.runtime;
			if (!runtime) throw new Error("Session runtime was not created");
			const value = Reflect.get(runtime, property, runtime);
			return typeof value === "function" ? value.bind(runtime) : value;
		},
	});
	// A reply can be written after its session closed: a prompt's preflight that outlived the client's
	// deadline answers once the client already discarded the session. That record has no reader left, so it
	// is dropped with one line naming the session instead of throwing "Provider scope is closed" out of
	// an unawaited prompt (senpi#2871).
	let droppedAfterClose = false;
	const handler: RpcConnectionHandler = await runWithProviderScope(entry.scope, async () => {
		const writeInScope = bindToProviderScope(enqueueRecord);
		const dropAfterClose = (): void => {
			if (!droppedAfterClose)
				process.stderr.write(
					`senpi rpc host: dropped a record for closed session ${sessionId} at ${new Date().toISOString()}\n`,
				);
			droppedAfterClose = true;
		};
		const writeRecord = (record: object): void => {
			if (entry.scope.state === "closed") return dropAfterClose();
			writeInScope(record);
		};
		const writeStructuredInScope = bindToProviderScope((record: object) => {
			if (entry.speculative) return;
			writer.structuredLanes.accept(sessionId, record);
			const control = pairing?.structured(record);
			if (control && lane) lane.acceptControl(unit(control.carrier, control.record));
			else if (control) writer.enqueueCanonical(sessionId, control);
		});
		const taggedSink: RpcConnectionSink = {
			writeRecord,
			...(structured
				? {
						writeStructured: (record: object) => {
							if (entry.scope.state !== "closed") writeStructuredInScope(record);
						},
						structuredFailed: (cause: unknown) => {
							if (lane) lane.compactUnavailable(cause);
							else writer.canonicalUnavailable(sessionId, cause);
						},
					}
				: {}),
			// A late raw reply after the scope closed is dropped like any record (senpi#2871); while the scope is
			// open, records arrive only through writeRecord, so a raw write is a wiring bug.
			writeRaw: () => {
				if (entry.scope.state === "closed") return dropAfterClose();
				throw new Error("Shared session bindings deliver records through writeRecord, never writeRaw");
			},
			waitForBackpressure: bindToProviderScope(async () => {}),
		};
		return createRpcConnectionHandler(runtimeHost, taggedSink, {
			sessionId,
			shutdownHandler: bindToProviderScope(requestClose),
			disposeRuntime: false,
			rpcOwner: () => {
				const owner = writer.connectionContext.owner;
				const connection = writer.currentConnection();
				if (owner && connection) rpcOwnersByConnection.set(connection, owner);
				return owner;
			},
			retireRpcBinding: () => {
				rpcBindingGeneration.retire();
				rpcBindingGeneration = new BindingGeneration();
				rpcOwnersByConnection.clear();
			},
			publishLoadedSurfacesChanged: (previous, digest) => {
				if (!entry.speculative && entry.scope.state !== "closed")
					writer.publishLoadedSurfacesChanged(sessionId, previous, digest);
			},
			...options,
			workerSecurityBridge: writer.workerSecurityBridge,
			secretInputRoute: writer.secretInputRoute(sessionId, true),
			grantDialogSettled: (id) => writer.settleGrantDialog(sessionId, id),
			grantDialogRaised: (id, title) => writer.noticeGrantDialog(sessionId, id, title),
			bindSecurityPresentation: (session, ui) =>
				writer.bindSecurityPresentations(sessionId, session.sessionId, session.securityNotices, ui),
			bindMcpForms: (session, ui) =>
				writer.bindMcpForms(sessionId, session.sessionId, ui, () => session.admitHumanAnswer()),
			clientInfo:
				options.clientInfo === undefined
					? undefined
					: {
							...options.clientInfo,
							hasCapability: (connection, capability) =>
								writer.getConnectionCapabilities(connection)?.includes(capability) === true,
						},
		});
	});
	await handler.ready;
	return {
		setClientCapabilities: (capabilities) =>
			runWithProviderScope(entry.scope, () => handler.setClientCapabilities(capabilities)),
		setAnswererPresence: (present) => handler.setAnswererPresence(present),
		sessionPersisted: () => handler.sessionPersisted(),
		handle: (command) => {
			if (writer.handleMcpForm(command)) return Promise.resolve();
			const invoke = () => runWithProviderScope(entry.scope, () => handler.handleInputLine(JSON.stringify(command)));
			return carriesExtensionOwner(command)
				? writer.connectionContext.withBinding(rpcBindingGeneration, invoke)
				: invoke();
		},
		cancelPendingExtensionUiRequests: () =>
			runWithProviderScope(entry.scope, () => handler.cancelPendingExtensionUiRequests()),
		pendingPrompts: () => handler.pendingPrompts(),
		openPreflights: () => handler.openPreflights(),
		connectionDetached: (connectionId, incarnation) => {
			const owner = rpcOwnersByConnection.get(connectionId);
			const registered = writer.connectionContext.transportOf(connectionId);
			if (owner && (owner.retired || leftWithIncarnation(owner, incarnation, registered))) {
				owner.retire();
				rpcOwnersByConnection.delete(connectionId);
			}
			runWithProviderScope(entry.scope, () => handler.connectionDetached(connectionId));
		},
		replayExtensionEvents: (receiver) => {
			if (entry.scope.state !== "closed")
				runWithProviderScope(entry.scope, () => handler.replayExtensionEvents(receiver));
		},
		replayBackgroundSet: (receiver) => {
			if (entry.scope.state !== "closed")
				runWithProviderScope(entry.scope, () => handler.replayBackgroundSet(receiver));
		},
		dispose: () => {
			toolSpans.closeAll();
			return runWithProviderScope(entry.scope, () => handler.dispose());
		},
	};
}
