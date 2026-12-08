/**
 * Atomic, idempotent admission of a message another session sent this one.
 *
 * One synchronous call decides and acts: a delivery either enters the runtime (a started turn, the
 * follow-up queue or the steering queue - the same queues a user's queued input uses) exactly once,
 * or nothing happens. The ledger is the process-lifetime answer to "does this runtime hold, or has it
 * written, delivery X": a delivery is `pending` from admission until its transcript entry is
 * persisted, then `emitted`. A second admission of an id in either state is `already_admitted`.
 * A delivery whose entry the session file refused is `failed` (with the error): it is no longer held,
 * so it blocks nothing, and it stays with its sender. It is admitted again only once the run that
 * refused it has settled and the file's last write succeeded: a redelivery then starts or joins a
 * later run, whose start drops the refused copy from the model context, and it never loops against
 * a file that still refuses writes.
 */
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import {
	type AdmissionHoldReason,
	type AdmitExternalMessageInput,
	type AdmittedDeliveries,
	type ExternalAdmissionResult,
	type ExternalDeliverAs,
	SESSION_CONTROL_DELIVERY_TYPE,
	type SessionAdmissionGate,
	type SessionControlDeliveryDetails,
	type SessionControlRemoteOrigin,
} from "./extensions/session-control-types.ts";
import { deliveryIdOf, deliveryIdsOf } from "./delivery-ids.ts";
import type { HoldKind } from "./engine-turn-hold.ts";
import { MAX_HELD_PEER_DELIVERIES } from "./engine-turn-hold-notices.ts";
import type { EngineTurnCap } from "./engine-turn-limit.ts";
import type { CustomMessage } from "./messages.ts";
import { TurnEpochs, turnEpochArgument } from "./turn-epochs.ts";
import { type InputTurnMark, markInputTurnOrigin } from "./turn-origin.ts";

export type SessionControlDeliveryMessage = CustomMessage<SessionControlDeliveryDetails> & {
	details: SessionControlDeliveryDetails;
};

export class ExternalCustodyRefused extends Error {}

/** What `onAdmitted` reports: the delivery's id and its text, nothing else of the record. */
export interface ExternalMessageAdmitted {
	readonly delivery_id: string;
	readonly text: string;
}

/**
 * The session already holds `MAX_HELD_PEER_DELIVERIES`: nothing was written and the delivery stays with its sender
 * (senpi#7628). The engine's own entry points answer it; it is not an `ExternalAdmissionKind`, so an extension's call
 * throws it instead (`session-control-actions.ts`).
 */
export interface HeldDeliveriesFull {
	readonly kind: "held_deliveries_full";
	readonly turn_epoch: number;
}

export type ExternalAdmissionAnswer = ExternalAdmissionResult | HeldDeliveriesFull;

export interface ExternalAdmissionPort {
	readonly projectedHold?: (depth: number) => ExternalAdmissionResult["hold"];
	/** A run is active, or a prompt has claimed its start: new input queues behind it. */
	readonly isBusy: () => boolean;
	/** The holds a delivery cannot release, so a start is kept as a held notice instead (senpi#6490); empty when none. */
	readonly heldBy: () => readonly HoldKind[];
	readonly retain: (
		message: SessionControlDeliveryMessage,
		lane: ExternalDeliverAs | "start",
		queueOnly: boolean,
		mark?: InputTurnMark,
	) => string;
	readonly owns: (ticket: string) => boolean;
	/** The engine-turn cap that would stop a delivery's turn now, so a start is answered `held` (senpi#7138). */
	readonly cappedBy: () => EngineTurnCap | undefined;
	/**
	 * The distinct peer deliveries the session's held notices keep now (senpi#7588), oldest first: the order a resume
	 * takes them in, and so the head of the line a position is counted in (senpi#7590).
	 */
	readonly heldPeerDeliveries: () => readonly string[];
	/** Synchronously enqueues into the runtime's own queue for `lane`. */
	readonly enqueue: (message: SessionControlDeliveryMessage, lane: Exclude<ExternalDeliverAs, "notice">) => void;
	/**
	 * Writes a notice's entry without a turn (senpi#7964): at once on an idle session, at the running run's next tool
	 * boundary otherwise. Its custody stays open until the entry is written, so a restart writes it, still without a turn.
	 */
	readonly note: (message: SessionControlDeliveryMessage, ticket: string) => void;
	/** Starts a turn carrying `message`; settles when that run is over, whether or not it wrote the entry. */
	readonly start: (message: SessionControlDeliveryMessage, ticket: string) => Promise<void>;
}

export interface EditorHoldState {
	readonly hold_reason?: AdmissionHoldReason;
	readonly revision: number;
}

/**
 * What the engine itself adds to a delivery an RPC connection admits (senpi#6233): the remote device that connection
 * speaks for, the thread-chain hop it was admitted at, and the origin mark its turn takes. `pi.session` never passes
 * one, so neither an extension nor a caller's record can write these.
 */
export interface DeliveryStamp {
	readonly remoteOrigin?: SessionControlRemoteOrigin;
	readonly chainCount?: number;
	readonly turnMark?: InputTurnMark;
}

/**
 * `capped`: a start answered held with the engine-turn cap. `held`: a start answered held by a hold a peer cannot
 * release, until its held notice is written. Neither opens a run, so neither is busy nor joined (senpi#7628).
 */
type PendingLane = ExternalDeliverAs | "start" | "capped" | "held" | "draft" | (() => boolean);

/**
 * A relayed delivery a submission in flight held (senpi#6258): its custody is already retained, so it replays after an
 * unload, and the engine routes the retained carrier at the next edge.
 */
interface KeptDelivery {
	readonly input: AdmitExternalMessageInput;
	readonly carrier: RetainedCarrier;
}

/** A delivery whose custody is committed: its carrier names the ticket that replays it. */
type RetainedCarrier = SessionControlDeliveryMessage & {
	details: SessionControlDeliveryMessage["details"] & { readonly ticketId: string };
};

type Retain = (lane: ExternalDeliverAs | "start") => RetainedCarrier;

export class ExternalAdmission {
	private readonly epochs = new TurnEpochs();
	/** The run count a delivery start was issued at; while no run has begun since, later deliveries join that start. */
	private startIssuedAt: number | undefined;
	private readonly pending = new Map<string, PendingLane>();
	private readonly kept = new Map<string, KeptDelivery>();
	private readonly emitted = new Set<string>();
	private readonly failed = new Map<string, string>();
	private fileTakesWrites = true;
	private readonly emittedListeners = new Set<(deliveryId: string) => void>();
	private readonly admittedListeners = new Set<(admitted: ExternalMessageAdmitted) => void>();
	private editorSource: (() => EditorHoldState) | undefined;
	private closedReason: string | undefined;
	private readonly port: ExternalAdmissionPort;
	private readonly inputHolds = new Set<InputHoldState>();
	private readonly settledListeners = new Set<() => void>();

	constructor(port: ExternalAdmissionPort) {
		this.port = port;
	}

	get turnEpoch(): number {
		return this.epochs.current;
	}

	/** Why admission is closed (a release or a graceful close took the session); `undefined` while it admits. */
	get closed(): string | undefined {
		return this.closedReason;
	}

	get hasInputWork(): boolean {
		return this.inputHolds.size > 0;
	}

	/** Called when an agent run begins; a steer names the epoch it was meant for. */
	beginTurn(): void {
		this.epochs.begin();
	}

	/** A gateway promised turn numbers up to `epoch` to queued follow-ups: every other run skips them (omo#15871). */
	reserveTurnsThrough(epoch: number): void {
		this.epochs.reserveThrough(turnEpochArgument("epoch", epoch));
	}

	/** The session issued turn numbers up to `epoch` before this engine started: none is issued again. */
	restoreTurnEpoch(epoch: number): void {
		this.epochs.restore(turnEpochArgument("epoch", epoch));
	}

	/** The terminal whose submitted-but-untaken input holds admissions; `undefined` detaches it (never held). */
	setEditorSource(source: (() => EditorHoldState) | undefined): void {
		this.editorSource = source;
	}

	/**
	 * Holds admission while user input is on its way into the runtime: from `prompt()` entry until the
	 * prompt reports a disposition or returns. A `command` hold (an extension or built-in command that
	 * may submit text after an await) also ends as soon as a prompt the command submitted - one from
	 * an extension (`submittedByCommand`) that began while it was open - is accepted. Ending a hold is
	 * idempotent; the last one to end notifies `onInputsSettled`.
	 */
	beginInput(options: { readonly command?: boolean; readonly submittedByCommand?: boolean } = {}): InputHold {
		const parents = options.submittedByCommand ? [...this.inputHolds].filter((hold) => hold.command) : [];
		const state: InputHoldState = { command: options.command === true };
		this.inputHolds.add(state);
		const end = (): void => this.endHold(state);
		return {
			accepted: () => {
				end();
				for (const parent of parents) this.endHold(parent);
			},
			end,
		};
	}

	onInputsSettled(listener: () => void): () => void {
		this.settledListeners.add(listener);
		return () => this.settledListeners.delete(listener);
	}

	/** A delivery entered the runtime (started, queued, steered or held): once per id, never for a refusal. */
	onAdmitted(listener: (admitted: ExternalMessageAdmitted) => void): () => void {
		this.admittedListeners.add(listener);
		return () => this.admittedListeners.delete(listener);
	}

	onEmitted(listener: (deliveryId: string) => void): () => void {
		this.emittedListeners.add(listener);
		return () => this.emittedListeners.delete(listener);
	}

	/** Durable custody will replay this delivery: reserve its id before asynchronous recovery or gateway admission. */
	restoreQueued(deliveryId: string, isOwned: () => boolean): void {
		if (this.pending.has(deliveryId) || this.emitted.has(deliveryId) || this.failed.has(deliveryId)) return;
		// Recovery chooses the payload's queue lane; this reservation only tracks durable ownership.
		this.pending.set(deliveryId, isOwned);
	}

	/**
	 * From here on every `admit` throws `reason` and changes nothing: the runtime is being handed to
	 * another writer, so the delivery stays with its sender and is delivered there instead.
	 */
	close(reason: string): void {
		this.closedReason ??= reason;
	}

	/** Undoes `close` when the hand-over it was closed for did not happen. */
	reopen(): void {
		this.closedReason = undefined;
	}

	gate(): SessionAdmissionGate {
		const editor = this.editorSource?.() ?? { revision: 0 };
		const base = { editor_revision: editor.revision, turn_epoch: this.epochs.current };
		if (this.inputHolds.size > 0) return { can_admit: false, hold_reason: "draft", ...base };
		return editor.hold_reason === undefined
			? { can_admit: true, ...base }
			: { can_admit: false, hold_reason: editor.hold_reason, ...base };
	}

	admit(input: AdmitExternalMessageInput, stamp: DeliveryStamp = {}): ExternalAdmissionAnswer {
		const held = this.pending.has(input.delivery_id);
		const result = this.admitOnce(input, stamp);
		if (!held && this.pending.has(input.delivery_id))
			for (const listener of this.admittedListeners) listener({ delivery_id: input.delivery_id, text: input.text });
		return result;
	}

	private admitOnce(input: AdmitExternalMessageInput, stamp: DeliveryStamp): ExternalAdmissionAnswer {
		if (this.closedReason !== undefined) throw new Error(this.closedReason);
		const turn_epoch = this.epochs.current;
		const id = input.delivery_id;
		this.releaseRestored();
		if (this.pending.has(id) || this.emitted.has(id) || this.failed.has(id)) {
			return { kind: "already_admitted", turn_epoch, ...this.position(id) };
		}
		// Every entry point shares the cap, and nothing is written past it, so the sender keeps the delivery (senpi#7628).
		if (this.heldPeerDeliveryCount() >= MAX_HELD_PEER_DELIVERIES) return { kind: "held_deliveries_full", turn_epoch };
		const message = deliveryMessage(input, stamp);
		const retain: Retain = (lane) => {
			this.pending.set(id, lane);
			try {
				const queueOnly = lane !== "notice" && input.whenIdle === "queue";
				const ticketId = this.port.retain(message, lane, queueOnly, stamp.turnMark);
				const carrier = { ...message, details: { ...message.details, ticketId } };
				if (stamp.turnMark !== undefined) markInputTurnOrigin(carrier, stamp.turnMark);
				return carrier;
			} catch (cause) {
				this.pending.delete(id);
				throw new ExternalCustodyRefused(`Could not retain delivery ${id}: ${String(cause)}`, { cause });
			}
		};
		if (!this.gate().can_admit) {
			if (!keptThroughDraft(input, stamp)) return { kind: "held_draft", turn_epoch };
			// Custody before the answer (senpi#7513): an unload before the edge replays the ticket; nothing is enqueued yet.
			const carrier = retain(input.deliverAs === "notice" ? "notice" : "followUp");
			this.pending.set(id, "draft");
			this.kept.set(id, { input, carrier });
			return { kind: "queued", turn_epoch, ...this.position(id) };
		}
		return this.route(input, turn_epoch, retain);
	}

	/** Places an admitted delivery: written as a notice, started, joined to a pending start, steered or queued. */
	private route(input: AdmitExternalMessageInput, turn_epoch: number, retain: Retain): ExternalAdmissionAnswer {
		const id = input.delivery_id;
		// A notice takes no turn (senpi#7964): there is no turn to name, start, join or reserve, and no hold or engine-turn
		// cap keeps it, since it needs none; the held-delivery cap above still bounds it.
		if (input.deliverAs === "notice") {
			const carrier = retain("notice");
			this.port.note(carrier, carrier.details.ticketId);
			return { kind: "queued", turn_epoch, ...this.position(id) };
		}
		// While a delivery start has not begun its run, the turn it opens is already the one its admission was answered
		// with (senpi#7478), so a steer naming it is meant for that run, as one naming the current epoch always was.
		if (
			input.expected_turn_id !== undefined &&
			input.expected_turn_id !== turn_epoch &&
			input.expected_turn_id !== this.pendingStartTurn()
		) {
			return { kind: "turn_conflict", turn_epoch };
		}
		// A follow-up a gateway reserved a turn number for opens its own run at that number, or nothing happens and it
		// waits with its sender: it never joins, queues into or is held by another run (omo#15871).
		const reserved =
			input.start_turn_epoch === undefined
				? undefined
				: turnEpochArgument("start_turn_epoch", input.start_turn_epoch);
		// A number a run already took cannot be promised again: the gateway reserves a fresh one and retries.
		if (reserved !== undefined && this.epochs.taken(reserved)) return { kind: "turn_conflict", turn_epoch };
		if (reserved !== undefined && (this.isBusy() || input.whenIdle === "queue")) return { kind: "busy", turn_epoch };
		if (!this.isBusy() && input.whenIdle !== "queue") {
			const holds = this.port.heldBy();
			const cap = holds.length > 0 ? undefined : this.port.cappedBy();
			if (reserved !== undefined && holds.length > 0) return { kind: "busy", holds: [...holds], turn_epoch };
			if (reserved !== undefined && cap !== undefined) return { kind: "busy", engine_turn_cap: cap, turn_epoch };
			if (reserved !== undefined) this.epochs.startAt(reserved);
			const opens = this.epochs.next;
			const carrier = retain("start");
			const ticket = carrier.details.ticketId;
			const owns = () => this.port.owns(ticket);
			this.pending.set(id, holds.length > 0 ? "held" : cap === undefined ? "start" : "capped");
			this.startIssuedAt = this.epochs.begun;
			// Until consumed, the ticket replays after unload even if launch never took the carrier (senpi#7513).
			void this.port.start(carrier, ticket).finally(() => {
				const lane = this.pending.get(id);
				if (lane === "start" || lane === "capped" || lane === "held") this.pending.set(id, owns);
			});
			// A held start is kept as a notice and starts once its hold is released: the sender is told it waits (senpi#6490).
			if (holds.length > 0) return { kind: "held", holds: [...holds], turn_epoch, ...this.position(id) };
			// A capped start is recorded without a turn: the sender is told which cap stopped it (senpi#7138).
			if (cap !== undefined) return { kind: "held", engine_turn_cap: cap, turn_epoch, ...this.position(id) };
			// The start is not awaited: its run raises the epoch when it begins, so the answer names that run (senpi#7478).
			return { kind: "started", turn_epoch: opens };
		}
		// Input meant to start a turn that finds a delivery start whose run has not begun joins that start, as a prompt
		// joins a pending prompt start: the run takes the steering queue before its first provider request (omo#14972).
		const startTurn = this.pendingStartTurn();
		if (input.whenIdle !== "queue" && startTurn !== undefined) {
			this.port.enqueue(retain("steer"), "steer");
			return { kind: "steered", turn_epoch: startTurn };
		}
		if (input.deliverAs === "steer" && this.isBusy()) {
			if (input.expected_turn_id === undefined) return { kind: "turn_conflict", turn_epoch };
			this.port.enqueue(retain("steer"), "steer");
			return { kind: "steered", turn_epoch };
		}
		// Mid-turn follow-up, or input an idle session holds for its next turn in the mode it was sent as.
		const mode = this.isBusy() ? "followUp" : input.deliverAs;
		this.port.enqueue(retain(mode), mode);
		return { kind: "queued", turn_epoch, ...this.position(id) };
	}

	/**
	 * Snapshot only the selected id and count, never other senders' identities. The line is the held deliveries a resume
	 * takes, oldest first, then the pending ones. A held delivery keeps its place where `pending` no longer has it: after
	 * a restart, the held notices still name it while this process's ledger starts empty.
	 */
	position(id: string): { queue_position: number | null; hold?: ExternalAdmissionResult["hold"] } {
		this.releaseRestored();
		const line = [...new Set([...this.port.heldPeerDeliveries(), ...this.pending.keys()])];
		const index = line.indexOf(id);
		const queue_position = index === -1 ? null : index + 1;
		const hold = queue_position === null ? undefined : this.port.projectedHold?.(line.length);
		return { queue_position, ...(hold && { hold }) };
	}

	/**
	 * The delivery is in this runtime's live set (senpi#7479): admitted and not yet settled, or written. A delivery a
	 * clear or an interrupt took out unwritten is not, and its sender may redeliver it.
	 */
	holdsDelivery(deliveryId: string): boolean {
		this.releaseRestored();
		return this.pending.has(deliveryId) || this.emitted.has(deliveryId);
	}

	list(): AdmittedDeliveries {
		this.releaseRestored();
		const deliveries = { pending: [...this.pending.keys()], emitted: [...this.emitted] };
		if (this.failed.size === 0) return deliveries;
		const failed = [...this.failed].map(([delivery_id, error]) => ({ delivery_id, error }));
		return { ...deliveries, failed };
	}

	/** A message's transcript entry was written: the file takes writes; a delivery's own entry makes it emitted. */
	observePersisted(message: AgentMessage): void {
		this.fileTakesWrites = true;
		// A folded turn's one entry carries a run of held deliveries: it settles each of them (senpi#7628).
		for (const id of deliveryIdsOf(message)) {
			if (this.emitted.has(id)) continue;
			this.pending.delete(id);
			this.emitted.add(id);
			for (const listener of this.emittedListeners) listener(id);
		}
	}

	/**
	 * The session file refused a delivery's entry: the delivery is settled as failed with `error` and is
	 * no longer held, so its start stops counting as busy and later deliveries start. It stays with its sender.
	 */
	observeRefused(message: AgentMessage, error: string): void {
		this.fileTakesWrites = false;
		for (const id of deliveryIdsOf(message)) {
			if (this.emitted.has(id)) continue;
			this.pending.delete(id);
			this.failed.set(id, error);
		}
	}

	/** Whether admission answered this delivery held with the engine-turn cap, so its start must open no run (senpi#7138). */
	answeredCapped(message: AgentMessage): boolean {
		return this.pending.get(deliveryIdOf(message) ?? "") === "capped";
	}

	/**
	 * A run settled: its refused messages leave the model context at the next run's start, so the failed
	 * deliveries may be admitted again - unless the file's last write was refused too.
	 */
	observeRunSettled(): void {
		if (this.fileTakesWrites) this.failed.clear();
	}

	/** Whether a queued (not started) delivery is still held: neither written, handled, nor cleared. */
	holdsQueued(deliveryId: string): boolean {
		const lane = this.pending.get(deliveryId);
		return lane === "steer" || lane === "followUp";
	}

	/**
	 * An `input` handler took a queued delivery (it answered a waiting question, senpi#3786): it never gets its own
	 * transcript entry, so it is settled as emitted now and its sender learns it was delivered.
	 */
	observeHandled(deliveryId: string): void {
		if (!this.pending.delete(deliveryId)) return;
		this.emitted.add(deliveryId);
		for (const listener of this.emittedListeners) listener(deliveryId);
	}

	/**
	 * Cleared carriers are no longer held; custody not yet enqueued for recovery still owns its delivery, and a notice is
	 * in no queue a clear empties: it is still written, so it stays held until then.
	 */
	dropQueued(): void {
		this.releaseRestored();
		for (const [id, lane] of this.pending) {
			if (lane === "steer" || lane === "followUp") this.pending.delete(id);
		}
	}

	/**
	 * Admits the relayed deliveries a submission in flight held (senpi#6258), once the gate is open: each enters the
	 * runtime exactly once, behind the input that held it. One that still cannot enter stays kept for the next edge.
	 */
	readmitKept(): void {
		if (this.kept.size === 0 || this.closedReason !== undefined || !this.gate().can_admit) return;
		for (const [id, delivery] of [...this.kept]) {
			this.kept.delete(id);
			// Its custody is already retained: routing reuses that ticket instead of retaining a second one.
			this.route(delivery.input, this.epochs.current, (lane) => {
				this.pending.set(id, lane);
				return delivery.carrier;
			});
		}
	}

	private releaseRestored(): void {
		for (const [id, lane] of this.pending) {
			if (typeof lane === "function" && !lane()) this.pending.delete(id);
		}
	}

	private endHold(state: InputHoldState): void {
		if (!this.inputHolds.delete(state)) return;
		if (this.inputHolds.size > 0) return;
		// Deferred like the endpoint's own edge: an accepted prompt marks its run active right after, and a kept delivery
		// must queue behind that run, never start one ahead of it.
		if (this.kept.size > 0) queueMicrotask(() => this.readmitKept());
		for (const listener of this.settledListeners) listener();
	}

	/** The turn a delivery start that has not begun its run will open; `undefined` when no such start is pending. */
	private pendingStartTurn(): number | undefined {
		if (this.startIssuedAt !== this.epochs.begun) return undefined;
		for (const lane of this.pending.values()) if (lane === "start") return this.epochs.next;
		return undefined;
	}

	private isBusy(): boolean {
		if (this.port.isBusy()) return true;
		for (const lane of this.pending.values()) if (lane === "start") return true;
		return false;
	}

	/**
	 * The held notices written, plus the held starts whose notice is still on its way, plus the relayed deliveries a
	 * submission in flight keeps (senpi#6258): a delivery is written only after an await, so a burst of admissions would
	 * otherwise all see the count from before it.
	 */
	private heldPeerDeliveryCount(): number {
		let inFlight = 0;
		for (const lane of this.pending.values()) if (lane === "held" || lane === "draft") inFlight += 1;
		return this.port.heldPeerDeliveries().length + inFlight;
	}
}

interface InputHoldState {
	readonly command: boolean;
}

export interface InputHold {
	/** The runtime took the input: it started a turn, was queued, or was handled. */
	accepted(): void;
	/** The submission ended without being accepted (it threw, was cancelled, or never submitted). */
	end(): void;
}

/**
 * A relayed delivery is kept through a submission in flight: its sender is another machine, which should not have to
 * re-send. Only a plain follow-up or notice: a steer, a named turn or a reserved turn depends on the moment it arrives.
 */
function keptThroughDraft(input: AdmitExternalMessageInput, stamp: DeliveryStamp): boolean {
	return (
		stamp.remoteOrigin !== undefined &&
		input.deliverAs !== "steer" &&
		input.expected_turn_id === undefined &&
		input.start_turn_epoch === undefined
	);
}

function deliveryMessage(input: AdmitExternalMessageInput, stamp: DeliveryStamp): SessionControlDeliveryMessage {
	const message: SessionControlDeliveryMessage = {
		role: "custom",
		customType: SESSION_CONTROL_DELIVERY_TYPE,
		content: input.text,
		display: true,
		details: {
			delivery_id: input.delivery_id,
			source: "session_control",
			deliverAs: input.deliverAs,
			...(input.sender === undefined ? {} : { sender: input.sender }),
			...(input.display_text === undefined ? {} : { display_text: input.display_text }),
			...(stamp.remoteOrigin === undefined ? {} : { remote_origin: stamp.remoteOrigin }),
			...(stamp.chainCount === undefined ? {} : { chain_count: stamp.chainCount }),
		},
		timestamp: Date.now(),
	};
	// The mark rides the message into the run, where the turn that consumes it takes its origin (turn-origin.ts).
	if (stamp.turnMark !== undefined) markInputTurnOrigin(message, stamp.turnMark);
	return message;
}
