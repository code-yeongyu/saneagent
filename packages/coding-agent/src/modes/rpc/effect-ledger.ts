import type { AgentSession } from "../../core/agent-session.ts";
import type { AgentSessionRuntime } from "../../core/agent-session-runtime.ts";
import { SessionDisposedError } from "../../core/session-read-errors.ts";
import { CLIENT_ADMISSION_ENTRY, clientAdmissionRecordSchema } from "./client-admission-record.ts";
import { ClientAdmissions } from "./client-admissions.ts";
import { effectCrashPoint } from "./effect-crash-point.ts";
import { contextBudgetOutcome, EFFECT_OUTCOMES, modelSwitchErrorOutcome } from "./effect-outcome-copy.ts";
import {
	type EffectActor,
	type EffectCommandKind,
	EffectIdConflict,
	type EffectOutcome,
	type EffectState,
	type EffectStatus,
	effectFingerprint,
	isTerminalEffectState,
	type QueuedChangeAnswer,
	RPC_EFFECT_ENTRY,
	type RpcEffectRecord,
	rpcEffectRecordSchema,
} from "./effect-record.ts";
import { projectAdmission, projectEffect } from "./effect-status.ts";
import { type EffectReceiptHistory, effectReceiptHistory } from "./receipt-history.ts";
import { knownLatestEffect, noteSessionEffect, primeLatestEffect } from "./session-effect-status.ts";

const ledgers = new WeakMap<AgentSession, EffectLedger>();

/** Transcripts whose newest receipt is being read. */
const priming = new WeakSet<AgentSession["sessionManager"]>();

/**
 * The session's most recent effect receipt, WITHOUT opening a ledger: answering a status subscriber must never seal a
 * stale receipt or restore queued input as a side effect. A status subscriber is answered synchronously, so this answers
 * from the receipts written since the transcript was opened (`noteSessionEffect`) and, before any, from one read of the
 * transcript; until that read lands it answers `undefined`.
 */
export function latestSessionEffect(session: AgentSession): EffectStatus | undefined {
	const transcript = session.sessionManager;
	const known = knownLatestEffect(session);
	if (known !== undefined) return known.status;
	if (!priming.has(transcript)) {
		priming.add(transcript);
		void readLatestEffect(transcript).then(
			(status) => primeLatestEffect(session, transcript, status),
			(cause: unknown) => {
				// A later subscriber reads again; a closed session has no subscriber left to answer.
				priming.delete(transcript);
				if (!(cause instanceof SessionDisposedError)) throw cause;
			},
		);
	}
	return undefined;
}

async function readLatestEffect(transcript: AgentSession["sessionManager"]): Promise<EffectStatus | undefined> {
	let latest: EffectStatus | undefined;
	// The newest receipt wins, so the fold keeps the last one it meets.
	for await (const entry of transcript.entries()) {
		if (entry.type !== "custom") continue;
		if (entry.customType === RPC_EFFECT_ENTRY) {
			const parsed = rpcEffectRecordSchema.safeParse(entry.data);
			if (parsed.success) latest = projectEffect(parsed.data);
		} else if (entry.customType === CLIENT_ADMISSION_ENTRY) {
			const parsed = clientAdmissionRecordSchema.safeParse(entry.data);
			if (parsed.success) latest = projectAdmission(parsed.data);
		}
	}
	return latest;
}

export type EffectBegin = { readonly replay: EffectStatus } | { readonly record: RpcEffectRecord };

/**
 * One durable effect ledger per loaded session. Every non-input effect is written to the transcript as
 * `accepted` BEFORE it is applied, then moves forward by appending a newer entry (the newest entry per
 * id wins on read). Input effects are the existing admission receipts, read through the same status.
 */
export class EffectLedger {
	private readonly records = new Map<string, RpcEffectRecord>();
	private readonly session: AgentSession;
	private readonly admissions: ClientAdmissions;
	private readonly durableSessionId: string;
	private readonly unsubscribe: () => void;
	/** The transcript's receipts (and the input receipts `status` also answers from) are read and sealed. */
	readonly ready: Promise<void>;

	private constructor(session: AgentSession) {
		this.session = session;
		this.admissions = ClientAdmissions.forSession(session);
		this.durableSessionId = session.sessionManager.getSessionId();
		this.ready = Promise.all([this.load(), this.admissions.loaded]).then(() => undefined);
		this.unsubscribe = session.subscribe((event) => {
			if (this.durableSessionId !== session.sessionManager.getSessionId()) return;
			if (event.type === "model_changed" && event.origin.effectId !== undefined) {
				const record = this.records.get(event.origin.effectId);
				if (record?.kind === "set_model" && !isTerminalEffectState(record.state))
					this.transition(record.effectId, "done", { disposition: "applied" });
			} else if (event.type === "model_change_cancelled" && event.origin.effectId !== undefined) {
				const record = this.records.get(event.origin.effectId);
				if (record?.kind === "set_model" && !isTerminalEffectState(record.state))
					this.transition(record.effectId, "failed", {
						outcome:
							event.reason === "context-budget"
								? contextBudgetOutcome(event.detail ?? "the target model cannot hold the repaired context")
								: event.reason === "error"
									? modelSwitchErrorOutcome(event.detail ?? "the model switch failed")
									: EFFECT_OUTCOMES.setModelSuperseded,
					});
			} else if (event.type === "agent_idle") {
				for (const record of [...this.records.values()]) {
					if (record.kind === "abort" && record.state === "applied") this.transition(record.effectId, "done");
				}
			}
		});
	}

	/** Settle existing held effects while the outgoing transcript can still be written. */
	static sealOnReplace(runtime: AgentSessionRuntime): () => void {
		return runtime.onBeforeSessionReplace(() => {
			const ledger = ledgers.get(runtime.session);
			if (!ledger || ledger.durableSessionId !== runtime.session.sessionManager.getSessionId()) return;
			for (const record of [...ledger.records.values()]) {
				if (record.kind === "set_model" && !isTerminalEffectState(record.state))
					ledger.transition(record.effectId, "failed", { outcome: EFFECT_OUTCOMES.setModelDroppedByReplace });
			}
		});
	}

	static forSession(session: AgentSession): EffectLedger {
		let ledger = ledgers.get(session);
		if (ledger && ledger.durableSessionId !== session.sessionManager.getSessionId()) {
			ledger.unsubscribe();
			ledger = undefined;
		}
		if (!ledger) {
			ledger = new EffectLedger(session);
			ledgers.set(session, ledger);
		}
		return ledger;
	}

	private async load(): Promise<void> {
		let history: EffectReceiptHistory;
		try {
			history = await this.session.sessionManager.reduceHistory(effectReceiptHistory);
		} catch (cause) {
			// A session closed during the read has no receipt left to seal: the load ends quietly (senpi#3968).
			if (cause instanceof SessionDisposedError) return;
			throw cause;
		}
		// A receipt written while the transcript was read is newer than the one read for its id.
		for (const [effectId, record] of history.effects.get(this.durableSessionId) ?? []) {
			if (!this.records.has(effectId)) this.records.set(effectId, record);
		}
		this.sealOnReopen(history.switchedBy, history.thinkingBy);
	}

	/**
	 * A reopened session has no live turn, no teardown in flight and no pending model switch, so every
	 * nonterminal effect it finds is stale by definition. Seal each one before the ledger is published,
	 * so a same-id retry answers a terminal state and nothing stays pending forever.
	 */
	private sealOnReopen(switchedBy: ReadonlySet<string>, thinkingBy: ReadonlySet<string>): void {
		for (const record of [...this.records.values()]) {
			if (isTerminalEffectState(record.state)) continue;
			switch (record.kind) {
				case "abort":
					this.transition(record.effectId, "done", {
						disposition: "no_active_turn",
						outcome: EFFECT_OUTCOMES.abortInterruptedByReopen,
					});
					break;
				case "set_model":
					if (switchedBy.has(record.effectId))
						this.transition(record.effectId, "done", { disposition: "applied" });
					else
						this.transition(record.effectId, "failed", { outcome: EFFECT_OUTCOMES.setModelInterruptedByReopen });
					break;
				case "unload":
					this.transition(record.effectId, "done");
					break;
				case "set_thinking_level":
					if (thinkingBy.has(record.effectId))
						this.transition(record.effectId, "done", { disposition: "applied" });
					else
						this.transition(record.effectId, "failed", {
							outcome: EFFECT_OUTCOMES.setThinkingInterruptedByReopen,
						});
					break;
				case "dequeue":
					this.transition(record.effectId, "failed", { outcome: EFFECT_OUTCOMES.dequeueInterruptedByReopen });
					break;
				case "edit_queued":
					this.transition(record.effectId, "failed", { outcome: EFFECT_OUTCOMES.editQueuedInterruptedByReopen });
					break;
				default: {
					const unsealed: never = record.kind;
					throw new Error(`no reopen seal for effect kind ${unsealed}`);
				}
			}
		}
	}

	/**
	 * Record a new effect as `accepted` (durably, before the caller applies it), or answer a replay.
	 * Same id + same semantic payload replays the stored status and the caller performs nothing; same id
	 * + a different payload throws `EffectIdConflict`.
	 */
	async begin(command: EffectCommandKind, effectId: string, payload: object, by: EffectActor): Promise<EffectBegin> {
		await this.ready;
		await this.session.sessionManager.persistHeaderNow();
		const recorded = this.recorded(command, effectId, payload);
		if (recorded !== undefined) return { replay: recorded };
		const now = new Date().toISOString();
		const record: RpcEffectRecord = {
			effectId,
			kind: command,
			state: "accepted",
			by,
			acceptedAt: now,
			updatedAt: now,
			durableSessionId: this.durableSessionId,
			fingerprint: effectFingerprint(command, payload),
		};
		this.append(record);
		return { record };
	}

	/**
	 * What `begin` answers for an id this ledger already holds, without recording anything: the stored status for the
	 * same semantic payload, `EffectIdConflict` for a different one, nothing for an id it has not seen.
	 */
	recorded(command: EffectCommandKind, effectId: string, payload: object): EffectStatus | undefined {
		const existing = this.records.get(effectId);
		if (existing === undefined) return undefined;
		if (existing.fingerprint !== effectFingerprint(command, payload)) throw new EffectIdConflict(effectId);
		return projectEffect(existing);
	}

	transition(
		effectId: string,
		state: EffectState,
		patch: {
			readonly disposition?: string;
			readonly outcome?: EffectOutcome;
			readonly answer?: QueuedChangeAnswer;
			readonly dropped?: RpcEffectRecord["dropped"];
			readonly pending?: RpcEffectRecord["pending"];
			readonly detached?: RpcEffectRecord["detached"];
		} = {},
	): EffectStatus {
		const current = this.records.get(effectId);
		if (!current) throw new Error(`No effect ${effectId} in session ${this.durableSessionId}`);
		this.append({ ...current, ...patch, state, updatedAt: new Date().toISOString() });
		return this.statusOf(effectId);
	}

	/** The newest status of `effectId`: a non-input effect, or an input receipt under the same id. */
	status(effectId: string, sessionId?: string): EffectStatus | undefined {
		const record = this.records.get(effectId);
		if (record) return projectEffect(record, sessionId);
		const admission = this.admissions.record(effectId);
		return admission === undefined ? undefined : projectAdmission(admission, sessionId);
	}

	private statusOf(effectId: string): EffectStatus {
		const status = this.status(effectId);
		if (!status) throw new Error(`No effect ${effectId} in session ${this.durableSessionId}`);
		return status;
	}

	private append(record: RpcEffectRecord): void {
		effectCrashPoint("before", record.kind, record.state);
		this.session.sessionManager.appendCustomEntry(RPC_EFFECT_ENTRY, record);
		this.records.set(record.effectId, record);
		noteSessionEffect(this.session, projectEffect(record));
		effectCrashPoint("after", record.kind, record.state);
	}
}
