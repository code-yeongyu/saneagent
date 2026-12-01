import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { AgentSession, PromptDisposition } from "../../core/agent-session.ts";
import type { AgentSessionRuntime } from "../../core/agent-session-runtime.ts";
import { readClientMessageIdentity } from "../../core/client-message-identity.ts";
import { SessionDisposedError } from "../../core/session-read-errors.ts";
import type { PendingInputProjection } from "../../core/pending-input-projection.ts";
import {
	CLIENT_ADMISSION_ENTRY,
	type ClientAdmissionRecord,
	type ClientMessageAdmission,
	clientAdmissionRecordSchema,
	type RpcClientInput,
} from "./client-admission-record.ts";
import { type AdmissionHooks, admitClientInput } from "./client-admission-intake.ts";
import { EFFECT_OUTCOMES, turnErrorOutcome } from "./effect-outcome-copy.ts";
import type { EffectActor, EffectOutcome } from "./effect-record.ts";
import { projectAdmission } from "./effect-status.ts";
import { noteSessionEffect } from "./session-effect-status.ts";

const sessions = new WeakMap<object, ClientAdmissions>();

/** One ledger per runtime; the transcript, not an attachment or request id, owns its history. */
/** The client (and abort effect) an `abortedBy` names. */
export type ClientAbort = { readonly connectionId: string; readonly effectId?: string };

export class ClientAdmissions {
	private readonly records = new Map<string, ClientAdmissionRecord>();
	private readonly pending = new Map<
		string,
		{ readonly fingerprint: string; readonly messageDigest: string; readonly result: Promise<ClientMessageAdmission> }
	>();
	private restoring = true;
	/** How the current turn ended, read at its final `agent_end` and written by the `agent_idle` seal. */
	private turnOutcome: EffectOutcome | undefined;
	/** The client whose `abort` reached the current turn, for `outcome.abortedBy`. */
	private turnAbortedBy: EffectActor | undefined;
	private lastAbort: ClientAbort | undefined;
	private readonly session: AgentSession;
	private readonly durableSessionId: string;
	private readonly unsubscribeAgent: () => void;
	private readonly unsubscribeSession: () => void;
	hasIdentities = false;
	/** The transcript's records are read: `status` and `record` answer from them once this settles. */
	readonly loaded: Promise<void>;
	readonly ready: Promise<void>;

	private constructor(session: AgentSession) {
		this.session = session;
		const durableSessionId = session.sessionManager.getSessionId();
		this.durableSessionId = durableSessionId;
		// Agent listeners are awaited before the next provider call; a crash cannot turn a
		// consumed queue record back into a replayable queued admission.
		this.unsubscribeAgent = session.agent.subscribe((event) => {
			if (this.durableSessionId !== session.sessionManager.getSessionId()) return;
			if (event.type !== "message_start" || event.message.role !== "user") return;
			const identity = readClientMessageIdentity(event.message);
			const record = identity.clientMessageId ? this.records.get(identity.clientMessageId) : undefined;
			if (record?.state === "queued") this.save({ ...record, state: "running", prepared: undefined });
		});
		this.unsubscribeSession = session.subscribe((event) => {
			if (this.restoring || this.durableSessionId !== session.sessionManager.getSessionId()) return;
			if (event.type === "agent_start") {
				// A new turn: an abort noted before it belongs to nothing this turn will report.
				this.lastAbort = undefined;
			} else if (event.type === "agent_end") {
				if (!event.willRetry) this.turnOutcome = this.endOutcome(event.messages);
			} else if (event.type === "agent_idle") {
				const outcome = this.turnOutcome ?? { kind: "completed" as const };
				this.turnOutcome = undefined;
				this.turnAbortedBy = undefined;
				this.lastAbort = undefined;
				for (const record of this.records.values()) {
					if (record.state === "running") this.save({ ...record, state: "completed", outcome });
				}
			} else if (event.type === "pending_input_update") {
				this.refuseQueuedInputs(event.changes);
			} else if (event.type === "queue_update") {
				const queuedIds = new Set(event.ordered.map((input) => input.clientMessageId));
				const consumingId = readClientMessageIdentity(session.agent.state.streamingMessage).clientMessageId;
				for (const record of this.records.values()) {
					if (record.state === "queued" && !queuedIds.has(record.clientMessageId)) {
						this.save({
							...record,
							state: consumingId === record.clientMessageId ? "running" : "completed",
							prepared: undefined,
						});
					}
				}
			}
		});
		// Publish this ledger in the WeakMap before restoration emits queue events.
		this.loaded = Promise.resolve().then(() => this.load());
		this.ready = this.loaded.then(
			() => this.restore(),
			(cause: unknown) => {
				this.restoring = false;
				throw cause;
			},
		);
	}

	private async load(): Promise<void> {
		const loaded = new Map<string, ClientAdmissionRecord>();
		try {
			for await (const entry of this.session.sessionManager.entries()) {
				if (entry.type !== "custom" || entry.customType !== CLIENT_ADMISSION_ENTRY) continue;
				// A custom entry is opaque transcript data: one that does not parse as an admission
				// (an extension reusing the type, a hand-edited file) is not an admission and must not
				// keep the session from opening.
				const parsed = clientAdmissionRecordSchema.safeParse(entry.data);
				if (parsed.success && parsed.data.durableSessionId === this.durableSessionId) {
					loaded.set(parsed.data.clientMessageId, parsed.data);
				}
			}
		} catch (cause) {
			// A session closed during the read has nothing left to restore or seal: the load ends quietly (senpi#3968).
			if (cause instanceof SessionDisposedError) return;
			throw cause;
		}
		// A record saved while the transcript was read is newer than the one read for its id, and belongs to this
		// load: only what the transcript held is adopted and sealed below.
		const adopted: ClientAdmissionRecord[] = [];
		for (const [clientMessageId, record] of loaded) {
			if (this.records.has(clientMessageId)) continue;
			this.records.set(clientMessageId, record);
			adopted.push(record);
		}
		// Only ids a client sent switch on event correlation; ids the host minted stay internal.
		if (adopted.some((record) => record.hostMinted !== true)) this.hasIdentities = true;
		// A ledger is built once per loaded session, so no turn can be live for a `running` record it
		// reads: that turn belonged to a process or load that is gone. Seal it before queued input is
		// restored, or the receipt reads `running` forever.
		for (const record of adopted) {
			if (record.state === "running")
				this.save({ ...record, state: "completed", outcome: EFFECT_OUTCOMES.inputInterruptedByReopen });
		}
	}

	/** Mark queued input cleared on a session whose ledger exists; never builds one (that would restore queued input). */
	static clearQueuedFor(session: AgentSession): void {
		sessions.get(session)?.clearQueued();
	}

	/**
	 * Whenever `runtime` replaces its session, give the outgoing session's still-queued inputs a
	 * `dropped_by_replace` receipt. Only a ledger that already exists is touched: building one now would
	 * restore (replay) persisted queued input into a session that is being torn down.
	 */
	static sealQueuedOnReplace(runtime: AgentSessionRuntime): () => void {
		return runtime.onBeforeSessionReplace(() => sessions.get(runtime.session)?.dropQueuedByReplace());
	}

	static forSession(session: AgentSession): ClientAdmissions {
		let admissions = sessions.get(session);
		if (admissions && admissions.durableSessionId !== session.sessionManager.getSessionId()) {
			admissions.unsubscribeAgent();
			admissions.unsubscribeSession();
			admissions = undefined;
		}
		if (!admissions) {
			admissions = new ClientAdmissions(session);
			sessions.set(session, admissions);
		}
		return admissions;
	}

	/**
	 * The prompt this session admitted, or is admitting, under `id` (senpi#7479), read without building a ledger: a
	 * ledger built here would restore queued input. A host-minted id is never a client's.
	 */
	static admittedUnder(
		session: Pick<AgentSession, "sessionManager">,
		id: string,
	): { readonly messageDigest?: string; readonly turnId?: string } | undefined {
		const ledger = sessions.get(session);
		if (ledger === undefined || ledger.durableSessionId !== session.sessionManager.getSessionId()) return undefined;
		const pending = ledger.pending.get(id);
		if (pending !== undefined) return { messageDigest: pending.messageDigest };
		const record = ledger.records.get(id);
		if (record === undefined || record.hostMinted === true) return undefined;
		return {
			...(record.messageDigest === undefined ? {} : { messageDigest: record.messageDigest }),
			...(record.turnId === undefined ? {} : { turnId: record.turnId }),
		};
	}

	/** The newest record for `clientMessageId` in this session, for effect status queries. */
	record(clientMessageId: string): ClientAdmissionRecord | undefined {
		return this.records.get(clientMessageId);
	}

	/**
	 * An edit of a still-queued input: its stored prepared content takes the new text (images kept), so a
	 * reopen restores what the client edited, not what it first sent. The fingerprint stays the original
	 * send's, so a retry of that send still replays.
	 */
	editQueuedText(clientMessageId: string, text: string): void {
		const record = this.records.get(clientMessageId);
		if (record?.state !== "queued") return;
		this.save({ ...record, prepared: { ...record.prepared, text } });
	}

	/** Remember who aborted the running turn; the turn's receipts name them once it ends. */
	/** Record who aborted; the returned record is the token `forgetAbort` takes. */
	noteAbort(by: EffectActor, effectId?: string): ClientAbort {
		if (this.session.isStreaming) this.turnAbortedBy = by;
		const abort: ClientAbort = { connectionId: by.connectionId, ...(effectId === undefined ? {} : { effectId }) };
		this.lastAbort = abort;
		return abort;
	}

	/** The client (and abort effect) that aborted the current turn, for `agent_end`/`session_abort.abortedBy`. */
	get abortedBy(): { readonly connectionId: string; readonly effectId?: string } | undefined {
		return this.lastAbort;
	}

	/**
	 * A client abort that reached no turn has settled: it must not name a later, unrelated abort.
	 * Only that abort is forgotten; a newer one recorded meanwhile stays.
	 */
	forgetAbort(abort: ClientAbort): void {
		if (this.lastAbort === abort) this.lastAbort = undefined;
	}

	/**
	 * The queues are about to be drained (`clear_queue`, `abort` or `unload_session` with `clearQueue`, a session
	 * release is not one: its queued deliveries stay unwritten so the sender redelivers them): give every still-queued input an honest `cleared` receipt first, so the drain's `queue_update` cannot
	 * read it as delivered (senpi#3412).
	 */
	clearQueued(): void {
		if (this.durableSessionId !== this.session.sessionManager.getSessionId()) return;
		for (const record of [...this.records.values()]) {
			if (record.state !== "queued") continue;
			this.save({
				...record,
				state: "completed",
				prepared: undefined,
				outcome: EFFECT_OUTCOMES.inputCleared,
			});
		}
	}

	/**
	 * The session is being replaced (`new_session`, `switch_session`, `fork`) and its queue is about to be
	 * discarded with it: give every still-queued input an honest terminal receipt in its own transcript, so
	 * a reopen of that file neither restores it nor reports it as delivered.
	 */
	dropQueuedByReplace(): void {
		if (this.durableSessionId !== this.session.sessionManager.getSessionId()) return;
		for (const record of [...this.records.values()]) {
			if (record.state !== "queued") continue;
			this.save({
				...record,
				state: "completed",
				prepared: undefined,
				outcome: EFFECT_OUTCOMES.inputDroppedByReplace,
			});
		}
	}

	private endOutcome(messages: readonly AgentMessage[]): EffectOutcome {
		const abortSource = this.session.currentAbortSource;
		if (abortSource !== undefined) {
			return {
				kind: "aborted",
				reason: "aborted",
				detail: "the turn was aborted before it finished",
				abortSource,
				...(this.turnAbortedBy === undefined ? {} : { abortedBy: this.turnAbortedBy }),
			};
		}
		const last = messages.at(-1);
		if (last?.role === "assistant" && last.stopReason === "error") return turnErrorOutcome(last.errorMessage);
		return { kind: "completed" };
	}

	private async restore(): Promise<void> {
		try {
			const queued = [...this.records.values()]
				.filter((record) => record.state === "queued")
				.sort((left, right) => left.prepared.enqueueOrder - right.prepared.enqueueOrder);
			// A crash can leave the journal's rejection durable before its RPC receipt was written.
			if (queued.length > 0) this.refuseQueuedInputs((await this.session.getPendingInputs()).inputs);
			for (const record of queued) {
				if (this.records.get(record.clientMessageId)?.state !== "queued") continue;
				await this.session.restoreQueuedInput(record.prepared);
			}
		} finally {
			this.restoring = false;
		}
	}

	private refuseQueuedInputs(inputs: readonly PendingInputProjection[]): void {
		for (const input of inputs) {
			if (input.state !== "failed" || input.failure?.code !== "account_usage_limit") continue;
			const record = this.records.get(input.clientMessageId);
			if (record?.state !== "queued") continue;
			this.save({
				...record,
				state: "completed",
				prepared: undefined,
				outcome: { kind: "refused", reason: input.failure.code, detail: input.failure.reason },
			});
		}
	}

	private save(record: ClientAdmissionRecord): void {
		this.session.sessionManager.appendCustomEntry(CLIENT_ADMISSION_ENTRY, record);
		this.records.set(record.clientMessageId, record);
		noteSessionEffect(this.session, projectAdmission(record));
	}

	async admit(
		command: RpcClientInput,
		invoke: (hooks: AdmissionHooks) => Promise<PromptDisposition>,
	): Promise<ClientMessageAdmission | undefined> {
		const ledger = this;
		return admitClientInput.call(
			{
				ready: this.ready,
				get hasIdentities() {
					return ledger.hasIdentities;
				},
				set hasIdentities(value: boolean) {
					ledger.hasIdentities = value;
				},
				session: this.session,
				records: this.records,
				pending: this.pending,
				save: (record) => this.save(record),
			},
			command,
			invoke,
		);
	}
}
