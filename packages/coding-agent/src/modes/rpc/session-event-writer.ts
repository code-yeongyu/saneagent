import { BaselineAnswer } from "./compact-admission-baseline.ts";
import { withReceipt } from "./command-authority.ts";
import { normalizeJsonValue } from "./json-normal-value.ts";
import { serializeJsonLine } from "./jsonl.ts";
import { observeLifecycleDelivery } from "./lifecycle-delivery.ts";
import { declarationReply } from "./compact-negotiation.ts";
import type { RpcHostLifecycleEvent, RpcOpenQueuedEvent } from "./rpc-types.ts";
import type { SecretInputRoute } from "./secret-input-requests.ts";
import type { RpcRecord } from "./session-event-writer-compaction.ts";
import { RecordLine, SessionEventWriterDestinations } from "./session-event-writer-destinations.ts";
import { causeOfRecord } from "./session-status.ts";
import { isCorrelatedReply } from "./socket-peer-recovery.ts";

export type { SessionEventWriterConnection } from "./session-event-connection.ts";
export { MAX_SHARED_STDIO_QUEUE_BYTES, MAX_SHARED_STDIO_QUEUE_RECORDS } from "./session-event-writer-lanes.ts";

/**
 * Process-wide stdout scheduler for multi-session RPC mode.
 *
 * Each queue contains complete structured JSONL records for one routing handle.
 * Draining takes one record per queue in round-robin order and waits for stdout
 * backpressure before selecting the next one. A record is deliberately written
 * by itself: coalescing records from different sessions would obscure the
 * scheduling boundary and violate D9.
 */
export class SessionEventWriter extends SessionEventWriterDestinations {
	secretInputRoute(sessionId: string, sealed = false): SecretInputRoute {
		return this.secretPresentations.route(sessionId, sealed);
	}
	setSoleSecretCapabilities(capabilities: readonly string[]): void {
		this.secretPresentations.handshake(capabilities);
	}
	/** Queue a session record. Content events target connections attached to the session. */
	enqueue(sessionId: string, value: object): boolean {
		value = withReceipt(value, this.connectionContext.getStore());
		if (declarationReply(value, undefined) === undefined) return true;
		if (this.sealedSessions.has(sessionId)) return false;
		const targetId = this.connectionContext.getStore();
		const record = normalizeJsonValue(value).value as RpcRecord;
		const isTargeted = this.isTargetedRecord(record);
		// A stale reply is consumed, not a session failure: the worker still gets its output credit.
		const current = isTargeted ? this.connectionContext.currentGuard() : undefined;
		if (current?.() === false) return true;
		const tagged = { ...observeLifecycleDelivery(record), sessionId } as RpcRecord;
		const line = new RecordLine(tagged);
		// Observation records are per-subscription opt-ins on the subscriber's own actor FIFO: never attachments,
		// the attach replay, response broadcast, or the stdio lane, which cannot subscribe.
		if (
			record.type === "snapshot_marker" ||
			record.type === "ui_request_pending" ||
			record.type === "ui_request_settled"
		) {
			const targets =
				record.type === "snapshot_marker"
					? this.status.mirrorTargets(sessionId, "snapshot_marker").filter((id) => id === targetId)
					: this.status.dialogTargets(sessionId);
			for (const target of targets) this.fanout.get(target)?.actor.enqueue(line.text);
			if (targets.length > 0) this.requestFlush();
			return true;
		}
		if (this.fanout.isEmpty() && this.exceedsStdioCapacity(line.text)) {
			this.closeSession(
				sessionId,
				{
					type: "response",
					command: "close_session",
					success: false,
					error: "session_output_overflow, resync required",
				},
				"error",
			);
			return false;
		}
		this.openTurns.note(sessionId, record.type, (record as { reason?: unknown }).reason);
		const attached = this.fanout.targets(sessionId, targetId, isTargeted, record.type);
		// Mirroring is an explicit per-subscription opt-in; it adds destinations, never an attachment.
		const mirrors = isTargeted ? [] : this.status.mirrorTargets(sessionId, String(record.type));
		const targets = mirrors.length === 0 ? attached : [...new Set([...attached, ...mirrors])];
		this.deliver(sessionId, record, tagged, line, targets, mirrors, isTargeted, current);
		// After the causing record is on every destination's FIFO, never before (ordering contract).
		const cause = isTargeted ? undefined : causeOfRecord(record);
		if (cause !== undefined) this.status.publish(sessionId, cause, this.changeActor("agent"));
		this.afterRecord?.(sessionId);
		this.requestFlush();
		return true;
	}

	/**
	 * One `loaded_surfaces_changed` per connection per inventory transition: sessions moving from the
	 * same digest to the same new one share a single event, tagged with the first session that
	 * reported it; a session converging from a different start still announces its own change.
	 */
	publishLoadedSurfacesChanged(sessionId: string, previous: string | undefined, digest: string): void {
		if (this.fanout.isEmpty()) {
			this.enqueue(sessionId, { type: "loaded_surfaces_changed" });
			return;
		}
		if (this.sealedSessions.has(sessionId)) return;
		const line = serializeJsonLine({ type: "loaded_surfaces_changed", sessionId });
		for (const id of this.fanout.attachedConnections(sessionId)) {
			if (!this.surfaceDedupe.announce(id, sessionId, previous, digest)) continue;
			const held = this.fanout.attachmentOf(id, sessionId, false, "loaded_surfaces_changed");
			this.fanout.get(id)?.actor.enqueue(line, undefined, undefined, undefined, false, held);
		}
		this.requestFlush();
	}

	/**
	 * The answer a request of `peer` writes through an admission baseline. Handed to a baseline the queue holds, it is
	 * noted as the request's answer; when that baseline ended before it handed the answer out, the answer is written the
	 * ordinary way, for the socket the request was made on (senpi#6587).
	 */
	baselineAnswer(peer: string, socketEpoch = this.socketEpochOf(peer)): BaselineAnswer {
		return new BaselineAnswer(
			(answer) => this.answered.taken(peer, answer),
			(answer) => {
				// Not for a socket that replaced the request's, nor for a peer with no queue: nothing there asked.
				if (this.socketEpochOf(peer) !== socketEpoch || this.fanout.get(peer) === undefined) return false;
				const watch = this.answered.watch(peer, typeof answer.id === "string" ? answer.id : undefined);
				this.enqueueControl(answer, peer).catch((cause: unknown) => {
					process.stderr.write(`senpi rpc answer of an ended baseline not written: ${String(cause)}\n`);
				});
				const taken = watch.answered();
				watch.done();
				return taken;
			},
		);
	}

	/**
	 * Queue one session record for a single attached connection, outside the session's stream: it is neither retained
	 * for later attachments nor delivered to the session's other connections. It is written only while that same
	 * attachment still holds the session, checked again when the record leaves the queue.
	 */
	enqueueForAttachment(sessionId: string, connection: string, value: object): void {
		if (this.sealedSessions.has(sessionId)) return;
		const held = this.fanout.attachmentOf(connection, sessionId, false, undefined);
		const target = this.fanout.get(connection);
		if (held === undefined || target === undefined) return;
		target.actor.enqueue(
			serializeJsonLine({ ...value, sessionId }),
			undefined,
			undefined,
			undefined,
			false,
			held,
			held,
		);
		this.requestFlush();
	}

	/** Queue one untagged host-control response for the given connection (defaults to the current one). */
	enqueueControl(value: object, targetOverride?: string): Promise<void> {
		const peer = targetOverride ?? this.currentConnection();
		value = withReceipt(value, peer);
		const reply = declarationReply(value, peer === undefined ? undefined : this.compactSelection(peer));
		if (reply === undefined) return Promise.resolve();
		value = reply;
		if (this.failure !== undefined) return Promise.reject(this.failure);
		const targetId = targetOverride ?? this.connectionContext.getStore();
		const registered = targetId === undefined ? undefined : this.fanout.get(targetId);
		if (registered) {
			registered.actor.enqueue(serializeJsonLine(value), undefined, undefined, undefined, isCorrelatedReply(value));
			this.answered.taken(targetId, value);
			this.requestFlush();
			return Promise.resolve();
		}
		if (this.exceedsStdioCapacity(serializeJsonLine(value))) {
			if (!this.controlOverflowReported) {
				this.controlOverflowReported = true;
				this.records.append(this.controlQueue, {
					type: "overflow",
					error: "rpc_control_output_overflow, resync required",
				});
				this.markReady(this.controlQueue);
				this.requestFlush();
			}
			return Promise.reject(new Error("rpc_control_output_overflow, resync required"));
		}
		const queue = targetId === undefined ? this.controlQueue : this.connectionQueue(targetId);
		const completion = new Promise<void>((resolve, reject) => {
			this.records.append(queue, { ...value }, undefined, resolve, reject);
		});
		// Told only here and above, where the value is taken: a value refused before this point was not an answer.
		this.answered.taken(targetId, value);
		this.markReady(queue);
		this.requestFlush();
		return completion;
	}

	/**
	 * Queue one HOST-level lifecycle record for every registered connection, or the
	 * shared stdio lane when none is registered. Unlike session records it is not tagged
	 * with a routing handle by the writer: `host_stalled` carries the handle it blames,
	 * and `host_memory_pressure` belongs to the process, not to a session.
	 */
	/**
	 * Tell ONE opener where it sits in the open queue, before its open reaches the loop.
	 *
	 * Sent to the opening connection only: a queue position is about that caller's request, not
	 * about the host. If the connection is gone the record is dropped rather than queued - a
	 * position is worthless to a client that already left.
	 */
	sendOpenQueued(connection: string, record: RpcOpenQueuedEvent): void {
		// Reconstruct so desktop `refresh-senpi-events.ts` sees a literal `type:` site in this file.
		const wire: RpcRecord = {
			type: "queued",
			for_request: record.for_request,
			position: record.position,
			in_flight: record.in_flight,
		};
		const target = this.fanout.get(connection);
		if (target === undefined) return;
		target.actor.enqueue(serializeJsonLine(wire));
		this.requestFlush();
	}

	broadcastHostRecord(record: RpcHostLifecycleEvent): void {
		// Reconstruct so desktop `refresh-senpi-events.ts` sees literal `type:` sites in this file.
		let wire: RpcRecord;
		switch (record.type) {
			case "host_telemetry_containment":
				wire = { type: "host_telemetry_containment", sessionId: record.sessionId, exitCode: record.exitCode };
				break;
			case "host_superseded":
				wire = {
					type: "host_superseded",
					instanceId: record.instanceId,
					generation: record.generation,
					successor: record.successor,
				};
				break;
			case "host_handover_limit":
				wire = {
					type: "host_handover_limit",
					instanceId: record.instanceId,
					generation: record.generation,
					limitMs: record.limitMs,
				};
				break;
			case "host_stalled":
				wire = {
					type: "host_stalled",
					driftMs: record.driftMs,
					...(record.sessionId !== undefined ? { sessionId: record.sessionId } : {}),
					...(record.tool !== undefined ? { tool: record.tool } : {}),
				};
				break;
			case "host_memory_pressure":
				wire = {
					type: "host_memory_pressure",
					rssMb: record.rssMb,
					...(record.footprintMb !== undefined ? { footprintMb: record.footprintMb } : {}),
					...(record.measure !== undefined ? { measure: record.measure } : {}),
					sessions: record.sessions,
					...(record.main !== undefined ? { main: record.main } : {}),
					...(record.kernels !== undefined ? { kernels: record.kernels } : {}),
				};
				break;
			case "host_trimmed":
				wire = {
					type: "host_trimmed",
					footprintBeforeMb: record.footprintBeforeMb,
					footprintAfterMb: record.footprintAfterMb,
					measure: record.measure,
					collected: record.collected,
					sessions: record.sessions,
					pauseMs: record.pauseMs,
				};
				break;
			case "subscription_limits":
				wire = {
					type: "subscription_limits",
					provider: record.provider,
					account: record.account,
					windows: record.windows,
					reportedAt: record.reportedAt,
					...(record.plan === undefined ? {} : { plan: record.plan }),
					...(record.error === undefined ? {} : { error: record.error }),
				};
				break;
			default: {
				const exhaustive: never = record;
				throw new Error(`unexpected host record ${exhaustive}`);
			}
		}
		if (this.fanout.isEmpty()) {
			this.records.append(this.controlQueue, wire);
			this.markReady(this.controlQueue);
		} else this.fanout.broadcast(serializeJsonLine(wire));
		this.requestFlush();
	}

	/**
	 * Seal a session the host PARKED and publish `session_parked`.
	 *
	 * Parking is the idle sweep putting a RETAINED session back on disk: the routing
	 * handle ends exactly as a close ends it, but the session survives and reopens with
	 * `open_session { sessionPath }`, so the record a client dispatches on must say so
	 * instead of claiming the session ended. Delivery follows the `session_closed` rule -
	 * a worker session's record reaches only its attached connections, an interactive
	 * session's reaches every connection. No client asked for this teardown, so there is
	 * no close response to answer.
	 */
	parkSession(sessionId: string, sessionPath: string, reason: "idle" | "unloaded" | "host_shutdown"): void {
		this.sealLifecycle(sessionId, { type: "session_parked", sessionId, sessionPath, reason });
	}

	/**
	 * Seal a session `release_session` handed to a runtime outside this host and publish
	 * `session_closed { reason: "released", sessionPath }`. Unlike a park the file must NOT be reopened
	 * here - another process now writes it. Delivered like a park; the releasing caller's own answer is
	 * the `release_session` response, so there is no close response either.
	 */
	releaseSession(sessionId: string, sessionPath: string): void {
		this.sealLifecycle(sessionId, { type: "session_closed", sessionId, reason: "released", sessionPath });
	}

	/**
	 * Publishes the settles a seal would strand (session-open-turns.ts) while the session can still write;
	 * false when the session is sealed already, or became sealed by a settle that overflowed the stdio lane.
	 */
	protected settleBeforeSeal(sessionId: string): boolean {
		if (this.sealedSessions.has(sessionId)) return false;
		for (let owed = this.openTurns.take(sessionId); owed > 0; owed -= 1) {
			this.enqueue(sessionId, { type: "agent_settled", reason: "session_closed" });
		}
		return !this.sealedSessions.has(sessionId);
	}
}
