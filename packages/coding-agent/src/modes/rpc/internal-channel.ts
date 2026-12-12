import { randomBytes } from "node:crypto";
import type { Socket } from "node:net";
import type { Duplex } from "node:stream";
import { createInternalRecordStream } from "./internal-record-stream.ts";
import { MAX_RPC_LINE_CHARACTERS } from "./jsonl.ts";
import { RPC_AUTH_HEX, rpcAuthProof, rpcProofMatches } from "./rpc-auth-proof.ts";
import { armServedDeadline } from "./served-deadline.ts";

type Frame = Record<string, unknown>;
const INTERNAL_LAUNCH_ID = "internal";

/** One HMAC and constant-time comparison for both endpoints (wire contract v1.1); the hop's launch id is "internal". */
function proof(key: Buffer, label: "server" | "client", first: string, second: string): string {
	return rpcAuthProof(key, label, INTERNAL_LAUNCH_ID, first, second);
}
function matches(actual: unknown, expected: string): boolean {
	return rpcProofMatches(expected, actual);
}
function object(value: unknown): Frame {
	if (!isObject(value)) throw new Error("auth_failed");
	return value;
}
function isObject(value: unknown): value is Frame {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}
function nonce(value: unknown): string {
	if (typeof value !== "string" || !RPC_AUTH_HEX.test(value)) throw new Error("auth_failed");
	return value;
}

/**
 * The host (server) side guards its pre-auth reads with the 8 KiB / 2 s budget (design 2b/2e), fragmented frames and
 * bytes coalesced after authentication included. The supervisor-side client bounds a line by the normal RPC ceiling;
 * its deadline is the caller's: the readiness probe and the activity observer pass one (a child that accepts and never
 * answers must fail, senpi#3816 review), while the proxy forwarding a public connection passes none, so a host whose
 * event loop stalls still serves the connections made meanwhile, as raw connections were.
 *
 * The host's 2 s is charged only for time its loop could run (`served-deadline.ts`, senpi#7168): frames the supervisor
 * sent during a stall are read before the deadline is judged. A peer that stays silent is answered `host_busy` with
 * `retry_after_ms` as a frame, so the supervisor can tell a busy host from a dead one. Widening the 2 s would only move
 * the stall that trips it.
 */
const HOST_PRE_AUTH_BUDGET = { maxBytes: 8192, timeoutMs: 2000, served: true } as const;

/** The host answered the hop `host_busy` before authenticating it (senpi#7168): retry after `retryAfterMs`. */
export class InternalHopBusyError extends Error {
	readonly retryAfterMs: number;
	constructor(retryAfterMs: number) {
		super("the host answered its connection busy before authenticating it");
		this.name = "InternalHopBusyError";
		this.retryAfterMs = retryAfterMs;
	}
}

function busyRefusal(retryAfterMs: number): Frame {
	return {
		type: "response",
		success: false,
		error: "host_busy",
		errorCode: "host_busy",
		errorData: { reason: "internal_auth_timeout", retry_after_ms: retryAfterMs },
	};
}

/** A frame is the host's typed busy refusal; anything else is left to the caller's checks. */
function throwIfBusy(frame: Frame): Frame {
	if (frame.errorCode !== "host_busy") return frame;
	const data = isObject(frame.errorData) ? frame.errorData.retry_after_ms : undefined;
	throw new InternalHopBusyError(typeof data === "number" && Number.isFinite(data) && data >= 0 ? data : 0);
}

async function handshake<T>(
	socket: Socket,
	budget: { readonly maxBytes: number; readonly timeoutMs: number | undefined; readonly served?: boolean },
	run: (read: () => Promise<Frame>, send: (frame: Frame) => Promise<void>) => Promise<T>,
): Promise<T> {
	let readBytes = 0;
	let ended = false;
	let rejectPending: ((cause: Error) => void) | undefined;
	const fail = (error: Error) => {
		ended = true;
		rejectPending?.(error);
		socket.destroy();
	};
	const timeoutMs = budget.timeoutMs;
	const expire = (): void => {
		if (!budget.served || timeoutMs === undefined) return fail(new Error("internal_auth_timeout"));
		if (!socket.writable) return fail(new Error("internal_auth_timeout: peer unwritable, closed without an answer"));
		ended = true;
		// The handshake's own error handler goes in `finally`, before this refusal finishes flushing: the refusal owns
		// the socket's errors until it closes, so a transport error now ends this hop instead of the process.
		const refusalError = (): void => void socket.destroy();
		socket.on("error", refusalError);
		socket.once("close", () => socket.off("error", refusalError));
		rejectPending?.(new Error("internal_auth_timeout"));
		socket.end(`${JSON.stringify(busyRefusal(timeoutMs))}\n`, () => socket.destroy());
	};
	const disarm =
		timeoutMs === undefined
			? undefined
			: budget.served
				? armServedDeadline(timeoutMs, () => readBytes + socket.readableLength, expire)
				: wallClockDeadline(timeoutMs, expire);
	const onError = (error: Error) => fail(error);
	const onClose = () => fail(new Error("internal_hop_lost"));
	socket.on("error", onError);
	socket.once("close", onClose);
	const read = (): Promise<Frame> =>
		new Promise((resolve, reject) => {
			if (ended) return reject(new Error("internal_hop_lost"));
			let buffer = Buffer.alloc(0);
			rejectPending = (cause) => {
				socket.off("data", data);
				reject(cause);
			};
			const data = (chunk: Buffer) => {
				const newline = chunk.indexOf(10);
				const used = newline === -1 ? chunk.length : newline + 1;
				readBytes += used;
				if (readBytes > budget.maxBytes) return fail(new Error("internal_auth_oversized"));
				buffer = Buffer.concat([buffer, chunk.subarray(0, used)]);
				if (newline === -1) return;
				socket.pause();
				socket.off("data", data);
				rejectPending = undefined;
				if (used < chunk.length) socket.unshift(chunk.subarray(used));
				try {
					resolve(object(JSON.parse(buffer.toString("utf8"))));
				} catch {
					reject(new Error("auth_failed"));
				}
			};
			socket.on("data", data);
			socket.resume();
		});
	try {
		return await run(
			read,
			(frame) =>
				new Promise<void>((resolve, reject) => {
					socket.write(`${JSON.stringify(frame)}\n`, (error) => (error ? reject(error) : resolve()));
				}),
		);
	} catch (cause) {
		if (!ended) socket.destroy();
		throw cause;
	} finally {
		disarm?.();
		socket.off("error", onError);
		socket.off("close", onClose);
	}
}

function wallClockDeadline(timeoutMs: number, expire: () => void): () => void {
	const timer = setTimeout(expire, timeoutMs);
	timer.unref();
	return () => clearTimeout(timer);
}

/**
 * `timeoutMs` bounds the whole client handshake on a monotonic timer; omitted, there is no deadline. `clientConnectedAt`
 * (epoch ms) is when the public client this hop carries connected to the supervisor: the host judges by it whether that
 * client arrived before a drain, since the hop itself can land after the drain began (senpi#5188).
 */
export function connectInternalConnection(
	socket: Socket,
	key: Buffer,
	options: { readonly timeoutMs?: number; readonly clientConnectedAt?: number } = {},
): Promise<Duplex> {
	return handshake(socket, { maxBytes: MAX_RPC_LINE_CHARACTERS, timeoutMs: options.timeoutMs }, async (read, send) => {
		const clientNonce = randomBytes(32).toString("hex");
		const [response] = await Promise.all([
			read().then(throwIfBusy),
			send({
				id: "internal-protocol",
				type: "get_protocol_info",
				observe: true,
				auth: { client_nonce: clientNonce },
			}),
		]);
		// A reply without a server proof is a host that cannot prove the key (or speaks another protocol).
		const data = response.data;
		if (!isObject(data) || !isObject(data.auth)) throw new Error("host_identity_unproven");
		const auth = data.auth;
		const serverNonce = nonce(auth.server_nonce);
		if (
			response.id !== "internal-protocol" ||
			response.success !== true ||
			auth.launch_id !== INTERNAL_LAUNCH_ID ||
			!matches(auth.server_proof, proof(key, "server", clientNonce, serverNonce))
		)
			throw new Error("host_identity_unproven");
		const [result] = await Promise.all([
			read().then(throwIfBusy),
			send({
				id: "internal-auth",
				type: "authenticate",
				client_proof: proof(key, "client", serverNonce, clientNonce),
				...(options.clientConnectedAt === undefined ? {} : { client_connected_at: options.clientConnectedAt }),
			}),
		]);
		if (result.id !== "internal-auth" || result.command !== "authenticate" || result.success !== true)
			throw new Error("auth_failed");
		return createInternalRecordStream(
			socket,
			key,
			Buffer.from(clientNonce, "hex"),
			Buffer.from(serverNonce, "hex"),
			"client",
		);
	});
}

/**
 * `observe.clientConnectedAt` receives the public connect time an authenticated supervisor sent with the hop; a
 * supervisor that sends none (an older one, a probe, a spare hop taken later) leaves it unset.
 */
export function acceptInternalConnection(
	socket: Socket,
	key: Buffer,
	protocol: Frame = {},
	observe: { readonly clientConnectedAt?: (at: number) => void } = {},
): Promise<Duplex> {
	return handshake(socket, HOST_PRE_AUTH_BUDGET, async (read, send) => {
		// Wire contract frame 5: any other first frame, a first frame without a valid nonce, or a command before
		// authenticate is answered auth_required naming that command, then the connection closes.
		const refuse = async (frame: Frame): Promise<never> => {
			await send({
				id: frame.id,
				type: "response",
				command: frame.type,
				success: false,
				error: "auth_required",
				errorCode: "auth_required",
			});
			throw new Error("auth_required");
		};
		const first = await read();
		const offered = isObject(first.auth) ? first.auth.client_nonce : undefined;
		if (first.type !== "get_protocol_info" || typeof offered !== "string" || !RPC_AUTH_HEX.test(offered))
			return refuse(first);
		const clientNonce = offered;
		const serverNonce = randomBytes(32).toString("hex");
		const [frame] = await Promise.all([
			read(),
			send({
				id: first.id,
				type: "response",
				command: first.type,
				success: true,
				data: {
					...protocol,
					capabilities: [...(Array.isArray(protocol.capabilities) ? protocol.capabilities : []), "socket_auth"],
					auth: {
						launch_id: INTERNAL_LAUNCH_ID,
						server_nonce: serverNonce,
						server_proof: proof(key, "server", clientNonce, serverNonce),
					},
				},
			}),
		]);
		if (frame.type !== "authenticate") return refuse(frame);
		const valid = matches(frame.client_proof, proof(key, "client", serverNonce, clientNonce));
		await send({
			id: frame.id,
			type: "response",
			command: "authenticate",
			success: valid,
			...(valid ? {} : { error: "auth_failed", errorCode: "auth_failed" }),
		});
		if (!valid) throw new Error("auth_failed");
		const connectedAt = frame.client_connected_at;
		if (typeof connectedAt === "number" && Number.isFinite(connectedAt) && connectedAt > 0)
			observe.clientConnectedAt?.(connectedAt);
		return createInternalRecordStream(
			socket,
			key,
			Buffer.from(clientNonce, "hex"),
			Buffer.from(serverNonce, "hex"),
			"server",
		);
	});
}
