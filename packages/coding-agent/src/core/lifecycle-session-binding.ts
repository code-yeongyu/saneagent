import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { AgentSession } from "./agent-session.ts";
import { collectGoalLifecycleFacts, onGoalLifecycleChange } from "./extensions/builtin/goal/lifecycle-facts.ts";
import { goalStoreRef } from "./extensions/builtin/goal/store-ref.ts";
import { collectTurnEndLivenessInput } from "./extensions/builtin/goal/turn-end-liveness-report.ts";
import type { Goal } from "./extensions/builtin/goal/types.ts";
import type { ExtensionRunner } from "./extensions/runner.ts";
import { StaleExtensionContextError } from "./extensions/stale-context-error.ts";
import type { AgentEndEvent } from "./extensions/types.ts";
import { deliveryIdOf, isNoticeDelivery, writtenDeliveryIds } from "./delivery-ids.ts";
import { consumeLifecycleDelivery, lifecycleDeliveryEntries, messageTicket } from "./lifecycle-delivery.ts";
import { readLifecycleGoal } from "./lifecycle-goal.ts";
import { lastRunEnd, lifecycleHistory } from "./lifecycle-history.ts";
import { bindLifecycleHumanInput } from "./lifecycle-human-input.ts";
import type { LifecycleRecord } from "./lifecycle-record.ts";
import { readLifecycleRuntimeFacts } from "./lifecycle-runtime-facts.ts";
import { goalGuardAfter, type RunStopFacts } from "./lifecycle-stop.ts";
import { wakeSourceItems } from "./lifecycle-wait-items.ts";
import { primedHistory } from "./session-history-reduce.ts";
import { SessionDisposedError } from "./session-read-errors.ts";
import { SessionLifecycleController } from "./session-lifecycle.ts";
import type { SessionLifecycleEvent } from "./session-lifecycle-types.ts";
import type { TurnDeadlineKind } from "./turn-deadline.ts";
import { isRecord } from "./work-custody-record.ts";
import { markInputTurnOrigin } from "./turn-origin.ts";

interface LifecycleBindingHost {
	heldDelivery(ticket: string): { readonly noticeIds: readonly string[]; readonly message: AgentMessage } | undefined;
	append(type: string, data: unknown): string;
	emit(event: SessionLifecycleEvent): void;
	holdInterruptedRun(): void;
	factsFailed(error: unknown): void;
	replayFailed(ticket: string, error: unknown): void;
}

/** Attaches durable lifecycle to the real session event/admission boundaries. */
export class LifecycleSessionBinding {
	readonly controller: SessionLifecycleController;
	readonly sessionId: string;
	private readonly session: AgentSession;
	private readonly host: LifecycleBindingHost;
	private readonly unsubscribeHuman: () => void;
	private readonly unsubscribeAdmission: () => void;
	private readonly unsubscribeGoal: () => void;
	private lastEnd: AgentEndEvent | undefined;
	/** The run each emitted agent_end belonged to, read when it was emitted, not when its queue reaches it. */
	private readonly boundEnds = new WeakMap<object, string | undefined>();
	private lastEndRunId: string | undefined;
	/** Captured once inside the bound end's own extension-processing window, never re-scanned by a later run. */
	private lastEndGuard: RunStopFacts["guard"];
	private refreshGeneration = 0;
	private restored = false;
	private nextRunOrigin: "human" | "automatic" | undefined;
	private restoring: Promise<void> | undefined;
	private retireFactEvents: (() => void) | undefined;
	/** After dispose() nothing the controller decides is written or emitted: the session file is no longer this session's. */
	private disposed = false;
	private pendingReplay = new Map<string, "send" | "cancel-duplicate">();

	constructor(session: AgentSession, host: LifecycleBindingHost) {
		this.session = session;
		this.host = host;
		this.sessionId = session.sessionId;
		// Folded when the session was created (senpi#3968), so the binding is built synchronously without IO.
		const runEnd = primedHistory(session.sessionManager, lastRunEnd);
		const restoration = primedHistory(session.sessionManager, lifecycleHistory);
		this.controller = new SessionLifecycleController({
			...(runEnd.ended && runEnd.runId !== undefined ? { endedRunId: runEnd.runId } : {}),
			sessionId: session.sessionId,
			spawnedBy: session.sessionManager.getHeader()?.spawnedBy,
			closedTickets: restoration.closedTickets(session.sessionId),
			entries: restoration.entries.filter(
				(entry) =>
					entry.type !== "custom" ||
					(entry.customType !== "work-custody" && entry.customType !== "child-lifecycle") ||
					(isRecord(entry.data) && entry.data.sessionId === session.sessionId),
			),
			append: (record: LifecycleRecord) => {
				this.write(() => host.append("session-lifecycle", record));
			},
			appendChild: (report) => {
				this.write(() => host.append("child-lifecycle", { ...report, sessionId: session.sessionId }));
			},
			appendCustody: (record) => {
				this.write(() => host.append("work-custody", { ...record, sessionId: session.sessionId }));
			},
			emit: (event) => {
				this.write(() => host.emit(event));
			},
			readRuntime: () => readLifecycleRuntimeFacts(session),
		});
		// A crashed receiver may have durable custody but no transcript entry yet. Recovery owns that
		// delivery already; register it before session_start can let the gateway enqueue a second carrier.
		const deliveries = primedHistory(session.sessionManager, lifecycleDeliveryEntries);
		const claimedIds = new Set<string>();
		// A Stop Resume consumes held briefs together. Their notice handoff is the durable identity even when
		// the transcript has a single combined resume entry rather than individual delivery entries.
		for (const record of this.controller.obligations.heldExternal) {
			if (!record.ticketId || !record.payload || !record.external) continue;
			const ticket = record.ticketId;
			const held = host.heldDelivery(ticket);
			const message = { role: "custom" as const, ...record.payload.message, timestamp: 0 };
			const id = deliveryIdOf(message);
			if (id !== undefined) claimedIds.add(id);
			if (!held) session.externalAdmission.observePersisted(message);
			else if (id !== undefined) {
				markInputTurnOrigin(held.message, record.external.turnMark);
				session.externalAdmission.restoreQueued(id, () => host.heldDelivery(ticket) !== undefined);
			}
		}
		for (const record of this.controller.obligations.active) {
			// Discover consumed work before session_start can queue another automatic turn. The later
			// recovery pass still writes interruption/tool records, but must not be the first to close admission.
			if (record.ticketId && (record.state === "consumed" || deliveries.has(record.ticketId)))
				this.controller.ledger.interrupted = true;
			if (record.state !== "queued" || !record.payload || !record.ticketId) continue;
			const ticketId = record.ticketId;
			this.pendingReplay.set(ticketId, "send");
			const message = { role: "custom" as const, ...record.payload.message, timestamp: 0 };
			const deliveryId = deliveryIdOf(message);
			if (deliveryId === undefined) continue;
			const written = primedHistory(session.sessionManager, writtenDeliveryIds).has(deliveryId);
			// Older receivers could journal several tickets for one delivery. A written entry or held
			// notice wins; otherwise only the first queued ticket gets a carrier.
			if (!deliveries.has(ticketId) && (written || claimedIds.has(deliveryId)))
				this.pendingReplay.set(ticketId, "cancel-duplicate");
			claimedIds.add(deliveryId);
			if (written || deliveries.has(ticketId)) session.externalAdmission.observePersisted(message);
			else
				session.externalAdmission.restoreQueued(
					deliveryId,
					() =>
						// Consumption writes the entry before message_end observes it in external admission.
						primedHistory(session.sessionManager, lifecycleDeliveryEntries).has(ticketId) ||
						(record.external !== undefined && host.heldDelivery(ticketId) !== undefined) ||
						this.controller.obligations.active.some(
							(current) => current.ticketId === ticketId && current.state === "queued",
						),
				);
		}
		this.unsubscribeHuman = bindLifecycleHumanInput(session, (event) =>
			this.controller.humanInput(event.at, event.pending),
		);
		this.unsubscribeAdmission = session.externalAdmission.onInputsSettled(() => this.controller.admissionSettled());
		this.unsubscribeGoal = onGoalLifecycleChange(session.sessionManager, (goal) => {
			void this.refreshFacts(goal).catch((error: unknown) => host.factsFailed(error));
			this.controller.goalChanged(goal);
		});
	}

	bindFactEvents(runner: ExtensionRunner): void {
		this.retireFactEvents?.();
		const refresh = () => {
			void this.refreshFacts().catch((error: unknown) => this.host.factsFailed(error));
		};
		const retire = [
			runner.onBusEvent("wake_source_state", (data) => {
				this.observeWakeSource(data);
				refresh();
			}),
			runner.onBusEvent("goal_continuation_timer_state", refresh),
			runner.onBusEvent("goal_store_changed", (data) => {
				if (isRecord(data) && data.threadId === this.sessionId) refresh();
			}),
		];
		this.retireFactEvents = () => {
			for (const unsubscribe of retire) unsubscribe();
		};
	}

	prepareRun(): void {
		this.nextRunOrigin = this.controller.nextRunOrigin;
		this.controller.noteRunAdmitted();
	}

	get isRestored(): boolean {
		return this.restored;
	}

	get needsRestore(): boolean {
		return !this.restored || this.pendingReplay.size > 0;
	}

	startRun(): void {
		this.lastEnd = undefined;
		this.lastEndGuard = undefined;
		const origin = this.nextRunOrigin;
		this.nextRunOrigin = undefined;
		this.controller.startRun(origin);
	}

	deadlineStopped(kind: TurnDeadlineKind, atMs: number): void {
		this.controller.deadlineStopped(kind, atMs);
	}

	deadlineStopWriteFailed(): void {
		this.controller.deadlineStopWriteFailed();
	}

	bindTurnEnd(end: object): void {
		this.boundEnds.set(end, this.controller.ledger.runId);
	}

	consume(message: AgentMessage): string | undefined {
		return this.write(() => consumeLifecycleDelivery(this.session, this.controller, message));
	}

	consumedEntry(message: AgentMessage): string | undefined {
		if (message.role !== "custom") return undefined;
		const ticketId = messageTicket(message);
		return ticketId ? primedHistory(this.session.sessionManager, lifecycleDeliveryEntries).get(ticketId) : undefined;
	}

	/** `event` is the extension agent_end, never the session-level stamp; `end` is the core event bound at emission. */
	async turnEnded(event: AgentEndEvent, end: object, guardStartLeafId?: string | null): Promise<void> {
		this.lastEnd = event;
		this.lastEndRunId = this.boundEnds.get(end);
		this.lastEndGuard =
			guardStartLeafId === undefined
				? undefined
				: // Guard records are small state entries appended in this run: the branch's structure answers (senpi#3968).
					goalGuardAfter(this.session.sessionManager.getBranchStructure(), guardStartLeafId);
		await this.refreshFacts();
	}

	async refreshFacts(changedGoal?: Goal | null): Promise<void> {
		const generation = ++this.refreshGeneration;
		const saved = this.lastEnd ? undefined : this.controller.lastTurnInput;
		const end = this.lastEnd ?? (saved ? { type: "agent_end" as const, messages: [] } : undefined);
		let collected: Awaited<ReturnType<typeof collectGoalLifecycleFacts>>;
		try {
			collected = await collectGoalLifecycleFacts(this.session.sessionManager, end, changedGoal);
		} catch (error) {
			// A collector registered by an extension generation that a reload or session replacement
			// retired reads through a stale ctx; the next session_start registers the live one.
			if (isRetiredRead(error)) return;
			throw error;
		}
		const goal = collected
			? collected.goal
			: changedGoal === undefined
				? await readLifecycleGoal(goalStoreRef(this.session.sessionManager, this.session.cwd))
				: changedGoal;
		if (generation !== this.refreshGeneration) return;
		let input = collected?.input;
		// After session replacement or reload the runner is stale and its ctx throws on every read;
		// the replacing session owns lifecycle facts from then on.
		if (!input && end && this.session.extensionRunner.isActive) {
			const ctx = this.session.extensionRunner.createContext();
			try {
				input = await collectTurnEndLivenessInput(ctx, end, {
					goal,
					todoOutcome: undefined,
					deadlineStop: false,
					continuationPending: false,
					monitor: {
						liveWakeSources: () => [...this.session.activeWakeSources],
						scheduledContinuation: () => undefined,
						hasStagedRecovery: () => false,
					},
				});
			} catch (error) {
				// The session was replaced or reloaded while the liveness read was pending: its facts are no longer wanted.
				if (isRetiredRead(error)) return;
				throw error;
			}
		}
		if (input && saved)
			input = {
				...input,
				endedBy: saved.endedBy,
				budgetSpent: input.budgetSpent || saved.budgetSpent,
				deadlineStop: input.deadlineStop || saved.deadlineStop,
				providerRetryAtMs: input.providerRetryAtMs ?? saved.providerRetryAtMs,
			};
		// Stop facts belong to the run that just ended in this process; a restored end carries its recorded stop.
		const stop = this.lastEnd
			? {
					runId: this.lastEndRunId,
					guard: this.lastEndGuard,
					todo: collected?.todoOutcome,
				}
			: undefined;
		this.controller.goalFacts(goal, input, stop);
	}

	async idle(): Promise<void> {
		await this.refreshFacts();
		this.controller.idle();
	}

	restore(): Promise<void> {
		if (this.restored) return this.replayPending();
		this.restoring ??= this.recover();
		return this.restoring;
	}

	private async recover(): Promise<void> {
		await this.refreshFacts();
		// dispose() may land while the facts are read; a disposed binding restores nothing.
		if (this.disposed) return;
		const { entries } = await this.session.sessionManager.reduceHistory(lifecycleHistory);
		// A run this process started (a restored monitor's wake that ran while the extensions bound, senpi#7033) is live:
		// only work of a run from before the restart can have been interrupted by it.
		const liveRun = this.controller.runStartedHere;
		for (const record of this.controller.obligations.active) {
			if (!record.ticketId) continue;
			if (liveRun !== undefined && record.runId === liveRun) continue;
			const ticketId = record.ticketId;
			const entryId = (await this.session.sessionManager.reduceHistory(lifecycleDeliveryEntries)).get(ticketId);
			const transcript = entryId ? await this.session.sessionManager.getEntry(entryId) : undefined;
			if (this.disposed) return;
			if (record.state !== "consumed" && !transcript) continue;
			if (transcript && record.state !== "consumed")
				this.controller.obligations.consumed(ticketId, {
					runId: record.runId ?? this.controller.ledger.runId ?? crypto.randomUUID(),
					transcriptEntryId: transcript.id,
				});
			this.controller.ledger.interrupted = true;
			if (
				!entries.some(
					(entry) =>
						entry.type === "custom" &&
						entry.customType === "interrupted-run" &&
						isRecord(entry.data) &&
						entry.data.ticketId === ticketId,
				)
			)
				this.hostAppendInterruption(ticketId, record.runId);
			await this.recordInterruptedTools(transcript?.id ?? record.transcriptEntryId);
			if (this.disposed) return;
		}
		this.restored = true;
		// Recovery may discover interruption after bindExtensions' initial hold check. Install the hold before
		// publishing restored state or replaying custody; a saved Resume directive is not new human input.
		this.host.holdInterruptedRun();
		this.controller.obligations.retireRestoredSources();
		this.controller.restoreComplete();
		await this.replayPending();
	}

	private async replayPending(): Promise<void> {
		// Claim this pass before any send can re-enter restore. A rejection schedules only its own
		// ticket for a later pass; completed or explicitly handed-back tickets stay out.
		const tickets = this.pendingReplay;
		this.pendingReplay = new Map();
		await Promise.all(
			this.controller.obligations.active.map(async (record) => {
				if (record.state !== "queued" || !record.payload || !record.ticketId) return;
				const ticket = record.ticketId;
				const action = tickets.get(ticket);
				if (!action) return;
				if (this.disposed) return;
				try {
					if (action === "cancel-duplicate") {
						this.controller.obligations.cancel(ticket);
						return;
					}
					const message = record.payload.message;
					// A notice is written again without a turn, never started or queued as one (senpi#7964).
					if (record.external && isNoticeDelivery(message)) {
						await this.session.sendCustomMessage(message, { triggerTurn: false, ticket });
						return;
					}
					if (record.external) {
						const held = this.host.heldDelivery(ticket);
						if (held) {
							markInputTurnOrigin(held.message, record.external.turnMark);
							const noticeId = held.noticeIds[0];
							if (noticeId) this.controller.obligations.held(ticket, noticeId);
							return;
						}
						if (record.external.queueOnly && isRecord(message.details)) {
							const carrier = {
								...message,
								role: "custom" as const,
								details: { ...message.details, ticketId: ticket },
								timestamp: Date.now(),
							};
							markInputTurnOrigin(carrier, record.external.turnMark);
							if (record.payload.deliverAs === "steer") this.session.agent.steer(carrier);
							else this.session.agent.followUp(carrier);
							return;
						}
						markInputTurnOrigin(message, record.external.turnMark);
					}
					await this.session.sendCustomMessage(message, {
						triggerTurn: true,
						deliverAs: record.payload.deliverAs,
						ticket,
					});
				} catch (error) {
					this.pendingReplay.set(ticket, action);
					this.host.replayFailed(ticket, error);
				}
			}),
		);
	}

	private async recordInterruptedTools(transcriptEntryId: string | undefined): Promise<void> {
		if (!transcriptEntryId) return;
		let started = false;
		const pending = new Map<string, { readonly id: string; readonly name: string }>();
		// One entry at a time from the consuming transcript entry on: the tool calls it left without a result.
		for await (const entry of this.session.sessionManager.entries()) {
			started ||= entry.id === transcriptEntryId;
			if (!started) continue;
			if (entry.type !== "message") continue;
			if (entry.message.role === "assistant") {
				for (const part of entry.message.content) if (part.type === "toolCall") pending.set(part.id, part);
			} else if (entry.message.role === "toolResult") pending.delete(entry.message.toolCallId);
		}
		for (const call of pending.values())
			this.write(() =>
				this.session.sessionManager.appendMessage({
					role: "toolResult",
					toolCallId: call.id,
					toolName: call.name,
					content: [
						{
							type: "text",
							text: "INTERRUPTED: the consuming run ended before this tool result was recorded. Side effects may be partial. The tool was not re-run.",
						},
					],
					details: { interrupted: { reason: "host_restart" } },
					isError: true,
					timestamp: Date.now(),
				}),
			);
		if (this.disposed) return;
		if (pending.size > 0)
			this.session.agent.state.messages = (await this.session.sessionManager.buildSessionContext()).messages;
	}

	private hostAppendInterruption(ticketId: string, runId: string | undefined): void {
		this.write(() =>
			this.session.sessionManager.appendCustomEntry("interrupted-run", {
				ticketId,
				runId,
				status: "INTERRUPTED",
				reason: "host_restart",
				at: new Date().toISOString(),
			}),
		);
	}

	/**
	 * The single sink every write this binding makes goes through: the controller's records, custody and child
	 * reports, its events, the consumed delivery's transcript entry, and the restore-time interruption records.
	 * After dispose() nothing is written or emitted, because the session file is no longer this session's
	 * (senpi#4120 review, senpi#4149).
	 */
	private write<T>(record: () => T): T | undefined {
		if (this.disposed) return undefined;
		return record();
	}

	private observeWakeSource(data: unknown): void {
		if (!isRecord(data) || typeof data.source !== "string" || typeof data.activeCount !== "number") return;
		if (!Number.isFinite(data.activeCount)) return;
		this.controller.obligations.syncSource(
			data.source,
			data.kind === "children" ? "children" : "background",
			data.activeCount,
			wakeSourceItems(data),
		);
	}

	dispose(): void {
		this.disposed = true;
		this.refreshGeneration++;
		this.retireFactEvents?.();
		this.unsubscribeHuman();
		this.unsubscribeAdmission();
		this.unsubscribeGoal();
	}
}

/** A read through an extension ctx or a session that a replacement, reload or disposal retired while it was pending. */
function isRetiredRead(error: unknown): boolean {
	return error instanceof StaleExtensionContextError || error instanceof SessionDisposedError;
}
