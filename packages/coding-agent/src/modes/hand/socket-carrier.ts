/**
 * The local carrier a hand serves on (senpi#5840): one stream socket (an owner-only Unix socket, a named pipe on
 * Windows) carrying the reference transport's packets, one JSON object per LF-terminated line with the data payload in
 * base64. The carrier only moves packets; per-lane order, exactly-once delivery and resume after a re-attach are the
 * reference transport's (`createReliableTransport`). A local client (a device service, a test harness) speaks the same
 * lines with {@link attachSocketCarrier} on its end.
 */
import type { KeyObject } from "node:crypto";
import type { Server, Socket } from "node:net";
import type { TransportSide } from "@earendil-works/pi-agent-core";
import { attachJsonlLineReader, MAX_RPC_LINE_CHARACTERS } from "../rpc/jsonl.ts";
import { authenticateSocket } from "../rpc/socket-transport.ts";
import {
	answerHandChallenge,
	createHandChallenge,
	type HandDevice,
	verifyHandDeviceProof,
} from "./hand-device-auth.ts";

/** What a carrier drives on the transport endpoint it serves. */
export type CarrierSide = Pick<TransportSide, "attached" | "message" | "writable" | "detached">;

type WirePacket =
	| { readonly kind: "data"; readonly lane: string; readonly seq: number; readonly payload: string }
	| { readonly kind: "ack"; readonly lane: string; readonly seq: number };

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

/** A reference packet as one carrier line; anything else is not carried. */
function encodeCarrierLine(message: unknown): string | undefined {
	if (!isRecord(message) || typeof message.lane !== "string" || typeof message.seq !== "number") return undefined;
	if (message.kind === "ack") return `${JSON.stringify({ kind: "ack", lane: message.lane, seq: message.seq })}\n`;
	if (message.kind !== "data" || !(message.payload instanceof Uint8Array)) return undefined;
	const payload = Buffer.from(message.payload).toString("base64");
	return `${JSON.stringify({ kind: "data", lane: message.lane, seq: message.seq, payload } satisfies WirePacket)}\n`;
}

/** One carrier line back as the packet the reference transport reads; a malformed line is dropped as a lost message. */
function decodeCarrierLine(line: string): unknown {
	let parsed: unknown;
	try {
		parsed = JSON.parse(line);
	} catch {
		return undefined;
	}
	if (!isRecord(parsed) || typeof parsed.lane !== "string" || typeof parsed.seq !== "number") return undefined;
	if (parsed.kind === "ack") return { kind: "ack", lane: parsed.lane, seq: parsed.seq };
	if (parsed.kind !== "data" || typeof parsed.payload !== "string") return undefined;
	return {
		kind: "data",
		lane: parsed.lane,
		seq: parsed.seq,
		payload: new Uint8Array(Buffer.from(parsed.payload, "base64")),
	};
}

/** Ties `socket` to `side` as its current connection: `receive` takes the connection's lines, `detach` ends its hold. */
function bindCarrier(
	socket: Socket,
	side: CarrierSide,
	report: (message: string) => void,
): { readonly receive: (line: string) => void; readonly detach: () => void } {
	let live = true;
	let reportedError = false;
	const onDrain = (): void => {
		if (live) side.writable();
	};
	/**
	 * A failing carrier leaves one line per connection - the code and the message, never a packet payload - and then
	 * the socket is destroyed as before, so the transport resumes on a fresh connection and the failure is visible
	 * in the hand's stderr instead of only as a stalled lane (senpi#5993).
	 */
	const onError = (error: Error): void => {
		if (live && !reportedError) {
			reportedError = true;
			const code = (error as NodeJS.ErrnoException).code;
			report(`carrier socket error${code === undefined ? "" : ` ${code}`}: ${error.message}`);
		}
		socket.destroy();
	};
	const detach = (): void => {
		if (!live) return;
		live = false;
		socket.off("drain", onDrain);
		side.detached();
	};
	socket.on("drain", onDrain);
	socket.once("close", detach);
	socket.on("error", onError);
	side.attached({
		// `false` means "not taken": the side resends after `writable()`. So refuse while the socket is over its
		// high-water mark instead of queueing a line the side will send again.
		send: (message) => {
			if (!live || socket.destroyed || socket.writableNeedDrain) return false;
			const line = encodeCarrierLine(message);
			if (line !== undefined) socket.write(line);
			return true;
		},
		close: () => socket.destroy(),
	});
	return {
		receive: (line) => {
			if (live) side.message(decodeCarrierLine(line));
		},
		detach,
	};
}

/**
 * Makes `socket` the current connection of `side` until it closes. Returns `detach`, which ends this connection's
 * hold on the side (the socket's own close does the same) without signalling it twice. With `deviceKey` (a client of a
 * hand, senpi#5924) the connection first answers the hand's device challenge with that key and attaches only then.
 */
export function attachSocketCarrier(
	socket: Socket,
	side: CarrierSide,
	report: (message: string) => void,
	deviceKey?: KeyObject,
): () => void {
	let bound: ReturnType<typeof bindCarrier> | undefined;
	let ended = false;
	const stopReading = attachJsonlLineReader(
		socket,
		(line) => {
			if (bound !== undefined) return bound.receive(line);
			if (ended || deviceKey === undefined) return;
			const proof = answerHandChallenge(line, deviceKey);
			if (proof === undefined) return void socket.destroy();
			socket.write(proof);
			bound = bindCarrier(socket, side, report);
		},
		{ maxLineLength: MAX_RPC_LINE_CHARACTERS },
	);
	if (deviceKey === undefined) bound = bindCarrier(socket, side, report);
	return () => {
		ended = true;
		stopReading();
		bound?.detach();
	};
}

/** How long a new connection has to answer the hand's device challenge before it is closed. */
export const HAND_DEVICE_PROOF_TIMEOUT_MS = 10_000;

/** The transport endpoint a hand serves an authenticated device's carrier on. */
export type CarrierBinding = (device: HandDevice) => CarrierSide;

/**
 * Serves a hand on `server` (senpi#5924): every connection is sent a device challenge, and only a connection whose first
 * line is a valid device proof is carried, on the side `bind` returns for that device. For each device the newest
 * connection is the carrier; an older one of the same device is dropped when a new one arrives, and `bind` decides
 * what a connection of another device does to the current one. A connection without a valid proof never reaches
 * `bind`: it is closed, and none of its lines is read as a packet. With a `secret` (the Windows named pipe; the same
 * handshake the shared RPC host uses), the secret's bytes come first (`authenticateSocket`), then the challenge.
 */
export function serveSocketCarrier(
	server: Server,
	bind: CarrierBinding,
	secret: Uint8Array | undefined,
	report: (message: string) => void,
): void {
	const current = new Map<HandDevice, { readonly socket: Socket; readonly detach: () => void }>();
	const challenge = (socket: Socket): void => {
		const issued = createHandChallenge();
		let bound: ReturnType<typeof bindCarrier> | undefined;
		const timer = setTimeout(() => {
			report("carrier refused: no device proof in time");
			socket.destroy();
		}, HAND_DEVICE_PROOF_TIMEOUT_MS);
		socket.once("close", () => clearTimeout(timer));
		// A connection that fails before it proved a device is only closed; once carried, `bindCarrier` reports it.
		const onEarlyError = (): void => void socket.destroy();
		socket.on("error", onEarlyError);
		const stopReading = attachJsonlLineReader(
			socket,
			(line) => {
				if (bound !== undefined) return bound.receive(line);
				if (socket.destroyed) return;
				clearTimeout(timer);
				const device = verifyHandDeviceProof(issued, line);
				if (device === undefined) {
					report("carrier refused: device proof invalid");
					return void socket.destroy();
				}
				const previous = current.get(device);
				previous?.detach();
				previous?.socket.destroy();
				socket.off("error", onEarlyError);
				const carrier = bindCarrier(socket, bind(device), report);
				bound = carrier;
				current.set(device, { socket, detach: carrier.detach });
				socket.once("close", () => {
					if (current.get(device)?.socket === socket) current.delete(device);
				});
			},
			{ maxLineLength: MAX_RPC_LINE_CHARACTERS },
		);
		socket.once("close", stopReading);
		socket.write(issued.line);
	};
	server.on("connection", (socket) => {
		if (secret === undefined) challenge(socket);
		else authenticateSocket(socket, secret, () => challenge(socket));
	});
}
