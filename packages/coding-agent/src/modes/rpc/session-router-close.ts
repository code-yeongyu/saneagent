import type { RpcCommand, RpcResponse } from "./rpc-types.ts";
import { describeRetirementFailure, recordRetirement } from "../../core/session-retirement.ts";
import { RPC_ERROR_UNKNOWN_SESSION } from "./rpc-types.ts";

import type { RpcSessionBinding } from "./session-binding.ts";

import { forgetSessionOwnership, releaseOwnerAttachment } from "./session-router-attachments.ts";
import type { RouterContext } from "./session-router-context.ts";
import { code, error } from "./session-router-errors.ts";
import { stopSweep } from "./session-router-occupancy.ts";
import { clearRetainedRecord, recordRetainedSession } from "./session-router-residency.ts";
import type { RpcSessionEntry } from "./session-registry-types.ts";

/** How long a stop lets a cut turn settle before its teardown proceeds anyway: the default close grace. */
const HOST_SHUTDOWN_ABORT_BOUND_MS = 10_000;

/** Ends the running turn as a host shutdown (senpi#6190), bounded so a run its abort cannot release never holds the stop. */
async function abortForHostShutdownWithin(sessionId: string, entry: RpcSessionEntry | undefined): Promise<void> {
	// Async wrapper: a session that throws synchronously still only fails its own abort, never the whole stop.
	const aborting = (async () => {
		await entry?.runtime?.session.abortForHostShutdown();
	})().catch((cause: unknown) => {
		process.stderr.write(`senpi rpc host shutdown abort ${sessionId} failed: ${String(cause)}\n`);
	});
	let timer: ReturnType<typeof setTimeout> | undefined;
	const bound = new Promise<void>((resolve) => {
		timer = setTimeout(resolve, HOST_SHUTDOWN_ABORT_BOUND_MS);
		timer.unref?.();
	});
	try {
		await Promise.race([aborting, bound]);
	} finally {
		clearTimeout(timer);
	}
}
import type { CloseClaimOptions } from "./session-router-types.ts";

/**
 * Releases one attachment (or every attachment when draining) and reports
 * whether this caller became the finalizer. The join token is installed inside
 * the registry callback, before any await, so a close that lands between the
 * claim and finalizeClose() always finds a token to wait on instead of
 * answering ahead of the terminal records.
 */
export function claimClose(host: RouterContext, sessionId: string, options: CloseClaimOptions): { finalizer: boolean } {
	let finalizer = true;
	const onRole = (isFinalizer: boolean): void => {
		finalizer = isFinalizer;
		if (isFinalizer && !host.finalizations.has(sessionId)) host.finalizations.set(sessionId, createFinalization());
	};
	let entry = host.registry.beginClose(sessionId, onRole, { detach: options.detach });
	while (options.drainAttachments && entry.state === "open") entry = host.registry.beginClose(sessionId, onRole);
	return { finalizer: finalizer && entry.state === "closing" };
}

/** claimClose() for lifecycle paths that treat a lost race as "nothing to do". */
export function tryClaimClose(
	host: RouterContext,
	sessionId: string,
	options: CloseClaimOptions,
): { finalizer: boolean } | undefined {
	try {
		return claimClose(host, sessionId, options);
	} catch {
		return undefined;
	}
}

export async function close(
	host: RouterContext,
	command: Extract<RpcCommand, { type: "close_session" }>,
): Promise<RpcResponse | undefined> {
	const response = {
		id: command.id,
		type: "response" as const,
		command: "close_session" as const,
		success: true as const,
		data: {},
	};
	// A close releases the CALLER's attachment, and routing handles are public on a
	// shared host (`list_sessions` publishes every one of them), so ownership - not
	// knowledge of the handle - authorizes it: a connection that never attached holds
	// no attachment, and answering it would release another client's claim and could
	// tear down a session it never opened. A host with no per-connection identity
	// (stdio) has no ownership to check and keeps answering every close as before.
	const owner = host.writer.currentConnection();
	if (owner !== undefined && host.sessionsByConnection.get(owner)?.has(command.sessionId) !== true)
		return error(command.id, "close_session", RPC_ERROR_UNKNOWN_SESSION);
	const reply = host.writer.reserveCloseResponse(command.sessionId, response);
	if (!reply) return undefined;
	// Admission and claiming are synchronous, before any teardown await. A
	// saturated requester neither releases an attachment nor joins a promise.
	let claim: { finalizer: boolean };
	try {
		claim = claimClose(host, command.sessionId, { drainAttachments: false });
	} catch (cause) {
		reply.release();
		return error(command.id, "close_session", code(cause));
	}
	try {
		if (owner !== undefined) releaseOwnerAttachment(host, owner, command.sessionId);
		if (claim.finalizer) {
			const entry = host.registry.peek(command.sessionId);
			const agentDir = host.registry.agentDir ?? host.defaults.agentDir;
			const id =
				entry?.runtime?.session.sessionId ?? entry?.worker?.snapshot?.state.sessionId ?? entry?.durableSessionId;
			// Only an explicit `retire: true` retires: a plain close still reopens from its file with a plain open.
			if (command.retire === true && agentDir && id && (entry?.runtime?.session.sessionFile ?? entry?.sessionPath)) {
				try {
					await recordRetirement(agentDir, id, "requested");
				} catch (cause) {
					await finalizeClose(host, command.sessionId, host.bindings.get(command.sessionId));
					// Raw error text names host paths: the host log keeps it, the client reads the typed fault (senpi#7622).
					const failure = describeRetirementFailure(cause);
					process.stderr.write(
						`senpi rpc close_session ${command.sessionId} kept no retirement: ${failure.hostLog}\n`,
					);
					return error(command.id, command.type, "retirement_failed", failure.errorData);
				}
			}
			// An explicit close ends the session for good: drop any handover-parked record entry, or
			// the session would come back on the next host start (MEDIUM-1, senpi#3282 review). Awaited only when a record
			// exists, so a host without one starts the teardown in the same tick as the claim.
			if (host.handoverParkedDir !== undefined)
				await clearRetainedRecord(host, host.registry.peek(command.sessionId));
			await finalizeClose(host, command.sessionId, host.bindings.get(command.sessionId), () =>
				reply.complete(true, "client_close"),
			);
		} else {
			host.writer.status.publish(command.sessionId, "detach", "client");
			await host.finalizations.get(command.sessionId)?.promise;
			reply.complete(false);
		}
		return undefined;
	} finally {
		reply.release();
	}
}

/**
 * Runs the finalizer side of a close for a handle whose beginClose() made this
 * caller the owner: dispose the binding, complete the registry teardown, emit
 * the terminal records, then release joiners. Every step is guarded so the join
 * token always resolves and a failing binding yields one logged line, never a
 * second response or an escaped rejection.
 */
export async function finalizeClose(
	host: RouterContext,
	sessionId: string,
	binding: RpcSessionBinding | undefined,
	terminal?: () => void,
): Promise<void> {
	const finalization = host.finalizations.get(sessionId) ?? createFinalization();
	host.finalizations.set(sessionId, finalization);
	try {
		try {
			await disposeWithinGrace(binding, host.registry.closeGraceMs, sessionId);
		} catch (cause) {
			process.stderr.write(`senpi rpc binding dispose for session ${sessionId} failed: ${String(cause)}\n`);
		}
		host.bindings.delete(sessionId);
		try {
			await host.registry.closeMarked(sessionId);
		} catch (cause) {
			process.stderr.write(`senpi rpc close for session ${sessionId} failed: ${String(cause)}\n`);
		}
		// closeMarked may return at the grace deadline while ownership remains;
		// terminal records must still observe the exit callback's registry removal.
		await host.registry.peek(sessionId)?.closeCompletion;
		terminal?.();
	} finally {
		finalization.resolve();
		host.finalizations.delete(sessionId);
	}
}

/**
 * A binding's dispose may wait on the run: it lets the relocation answers that already exist reach their tool calls
 * before the teardown aborts the run (senpi#5811). The close path's grace window bounds that wait, so a run held by
 * something only its abort would release still closes; the teardown then aborts it as before (senpi#5903).
 */
async function disposeWithinGrace(
	binding: RpcSessionBinding | undefined,
	graceMs: number,
	sessionId: string,
): Promise<void> {
	if (binding === undefined) return;
	// Async wrapper: a dispose that throws synchronously becomes a rejection, so the race below
	// still runs its finally and clears the timer instead of leaking it for up to `graceMs`.
	// (Same shape as `abortForHostShutdownWithin` above.)
	const disposed = (async () => {
		await binding.dispose();
		return "disposed" as const;
	})();
	let timer: ReturnType<typeof setTimeout> | undefined;
	const late = new Promise<"late">((resolve) => {
		timer = setTimeout(() => resolve("late"), graceMs);
	});
	try {
		if ((await Promise.race([disposed, late])) === "disposed") return;
	} finally {
		clearTimeout(timer);
	}
	process.stderr.write(
		`senpi rpc binding dispose for session ${sessionId} did not settle within ${graceMs} ms; closing anyway\n`,
	);
	disposed.catch((cause: unknown) =>
		process.stderr.write(`senpi rpc binding dispose for session ${sessionId} failed: ${String(cause)}\n`),
	);
}

function createFinalization(): { promise: Promise<void>; resolve: () => void } {
	let resolveFinalization: (() => void) | undefined;
	const promise = new Promise<void>((resolve) => {
		resolveFinalization = resolve;
	});
	return { promise, resolve: () => resolveFinalization?.() };
}

/**
 * The park teardown of `evictIdleSession`, claimed synchronously and sealed as released: every
 * attachment is drained, the runtime disposed and the path reservation freed before this resolves.
 */
export async function tearDownReleased(host: RouterContext, sessionId: string, sessionPath: string): Promise<boolean> {
	const claim = tryClaimClose(host, sessionId, { drainAttachments: true });
	if (!claim) return false;
	const binding = host.bindings.get(sessionId);
	binding?.cancelPendingExtensionUiRequests?.();
	forgetSessionOwnership(host, sessionId);
	if (claim.finalizer) {
		// The file is another runtime's now: drop its handover-parked record entry as an explicit close does, or the
		// next host on this endpoint would reopen it (senpi#6444).
		if (host.handoverParkedDir !== undefined) await clearRetainedRecord(host, host.registry.peek(sessionId));
		await finalizeClose(host, sessionId, binding, () => host.writer.releaseSession(sessionId, sessionPath));
	} else await host.finalizations.get(sessionId)?.promise;
	host.writer.forgetSession(sessionId);
	return true;
}

/** The idle park on request: every attachment drained, sealed `session_parked { reason: "unloaded" }`. */
export async function tearDownUnloaded(host: RouterContext, sessionId: string, sessionPath: string): Promise<boolean> {
	const unloaded = host.registry.peek(sessionId);
	const claim = tryClaimClose(host, sessionId, { drainAttachments: true });
	if (!claim) return false;
	// The resident stamp said the session was live here; an unloaded session reopens dormant on the next host (senpi#7020).
	if (claim.finalizer && unloaded?.retainOnDisconnect === true && unloaded.recordedPath !== undefined)
		await recordRetainedSession(host, unloaded, unloaded.recordedPath, false, false).catch((cause: unknown) => {
			process.stderr.write(`senpi rpc unload park record ${sessionId} failed: ${String(cause)}\n`);
		});
	const binding = host.bindings.get(sessionId);
	binding?.cancelPendingExtensionUiRequests?.();
	forgetSessionOwnership(host, sessionId);
	if (claim.finalizer)
		await finalizeClose(host, sessionId, binding, () => host.writer.parkSession(sessionId, sessionPath, "unloaded"));
	else await host.finalizations.get(sessionId)?.promise;
	host.writer.forgetSession(sessionId);
	return true;
}

export async function dispose(host: RouterContext): Promise<void> {
	host.stopLimitBroadcast();
	host.drainExitRequested = true;
	stopSweep(host);
	if (host.drainTimer !== undefined) clearInterval(host.drainTimer);
	await host.parks.stop();
	if (host.admissions) await host.admissions.dispose();
	await Promise.all(
		[...host.bindings.entries()].map(async ([sessionId, binding]) => {
			const entry = host.registry.peek(sessionId);
			// A retained session outlives this process: it parks under the transcript it is on now (its record stays
			// for the next host on the endpoint, which reopens it) instead of closing, so attached clients do not read
			// it as ended.
			const parkedPath =
				host.handoverParkedDir !== undefined && entry?.retainOnDisconnect === true
					? (entry.runtime?.session.sessionFile ?? entry.sessionPath)
					: undefined;
			// Claimed before any await, like close(): the stop fences the session in the tick it starts.
			const claim = tryClaimClose(host, sessionId, { drainAttachments: true });
			if (!claim) return;
			if (claim.finalizer) {
				await abortForHostShutdownWithin(sessionId, entry);
				if (entry !== undefined && parkedPath !== undefined)
					await recordRetainedSession(host, entry, parkedPath, false, true).catch((cause: unknown) => {
						process.stderr.write(`senpi rpc host shutdown park record ${sessionId} failed: ${String(cause)}\n`);
					});
				await finalizeClose(host, sessionId, binding, () =>
					parkedPath !== undefined
						? host.writer.parkSession(sessionId, parkedPath, "host_shutdown")
						: host.writer.closeSession(
								sessionId,
								{ type: "response", command: "close_session", success: true, data: {} },
								"host_shutdown",
							),
				);
			} else await host.finalizations.get(sessionId)?.promise;
			host.writer.forgetSession(sessionId);
		}),
	);
	host.bindings.clear();
	host.uninstallEffectSink?.();
	host.uninstallEffectSink = undefined;
}
