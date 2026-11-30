import { randomBytes } from "node:crypto";
import type { Socket } from "node:net";
import { Duplex, PassThrough } from "node:stream";
import { attachJsonlLineReader, MAX_RPC_LINE_CHARACTERS, serializeJsonLine } from "./jsonl.ts";
import {
	authRecord,
	authRefusal,
	challengeAnswer,
	launchProofRecordRefusal,
	RPC_AUTH_HEX,
	RPC_HOST_OVERLOADED,
	RPC_LAUNCH_PROOF_RECORD,
	rpcAuthProof,
	rpcProofMatches,
} from "./rpc-auth-proof.ts";
import type { RpcPublicEndpoint } from "./rpc-public-key.ts";
import { type ChallengeBudget, preAuthDeadline } from "./socket-transport.ts";

const PREAUTH_BYTES = 8 * 1024;

/** Filters public input before it can reach either the proxy or the bare host's router. */
export class PublicRpcConnection {
	readonly input = new PassThrough();
	private readonly raw = new PassThrough();
	private readonly cancelDeadline: () => void;
	private bytes = 0;
	private active = false;
	private failed = false;
	private first = true;
	private challenge: { readonly id: unknown; readonly client: string; readonly server: string } | undefined;
	private protocolPending = false;
	private cancelBudget: (() => void) | undefined;
	/**
	 * The admitted connection as one duplex for a router that reads and writes a single stream: it reads only
	 * frames this filter released and writes through `response()`, so the challenge answer gains its proof.
	 */
	get stream(): Duplex {
		this.view ??= this.duplex();
		return this.view;
	}
	private view: Duplex | undefined;

	private readonly socket: Socket;
	private readonly endpoint: RpcPublicEndpoint;
	/** Enforcement: refuse an unauthenticated client. Off by default for one release of logged grace. */
	private readonly requireToken: boolean;
	private readonly budget: ChallengeBudget | undefined;

	constructor(
		socket: Socket,
		endpoint: RpcPublicEndpoint,
		requireToken = process.env.SENPI_RPC_REQUIRE_TOKEN === "1",
		budget?: ChallengeBudget,
	) {
		this.socket = socket;
		this.endpoint = endpoint;
		this.requireToken = requireToken;
		this.budget = budget;
		socket.pause();
		// Enforcing: a client that has not proven the key by the deadline is dropped. Grace: a silent or slow legacy client
		// (a passive observer) is served as before, with its one deprecation line; a challenge in flight is left to
		// finish, so its `authenticate` still reaches this filter instead of the router.
		this.cancelDeadline = preAuthDeadline(() => {
			if (this.requireToken) this.drop("pre-auth deadline");
			else if (!this.active && !this.failed && this.challenge === undefined) this.grace();
		});
		const detach = attachJsonlLineReader(this.raw, (line) => this.line(line), {
			maxLineLength: MAX_RPC_LINE_CHARACTERS,
			onOversizedLine: () => (this.active ? socket.destroy() : this.drop("first frame over the line limit")),
		});
		socket.on("error", () => socket.destroy());
		socket.once("close", () => {
			if (!this.active && !this.failed && !this.requireToken && !this.first) this.grace();
			this.cancelDeadline();
			this.cancelBudget?.();
			detach();
			this.raw.destroy();
			this.input.end();
		});
		socket.once("end", () => this.raw.end());
		// The peer's FIN ends the released input once its last line (flushed by the reader above) is in it, so the
		// connection's owner sees the end of input while it can still answer: it ends the socket itself (omo#14725).
		this.raw.once("end", () => this.input.end());
		this.input.on("drain", () => socket.resume());
		socket.on("data", (chunk: Buffer) => {
			// Feed a coalesced chunk one LF segment at a time: proof verification can remove
			// the 8 KiB budget before a large authenticated command in that same chunk.
			for (let offset = 0; offset < chunk.length && !this.failed;) {
				const newline = chunk.indexOf(0x0a, offset);
				const end = newline === -1 ? chunk.length : newline + 1;
				const segment = chunk.subarray(offset, end);
				if (!this.active) this.bytes += segment.length;
				// Only enforcement bounds pre-auth input: in grace a keyless legacy client is served whatever its first frame
				// (a long prompt, an image), with or without a challenge it could not answer (no key record).
				if (!this.active && this.requireToken && this.bytes > PREAUTH_BYTES) {
					this.drop("pre-auth budget exceeded");
					return;
				}
				this.raw.write(segment);
				offset = end;
			}
		});
		void endpoint.ready.then(
			() => {
				if (!socket.destroyed) socket.resume();
			},
			() => this.drop("key publication failed"),
		);
	}

	private duplex(): Duplex {
		const input = this.input;
		const stream = new Duplex({
			read: () => input.resume(),
			write: (chunk: Buffer | string, _encoding, callback) => {
				const output = this.response(chunk.toString());
				if (output === "") callback();
				else this.socket.write(output, callback);
			},
			final: (callback) => this.socket.end(callback),
			destroy: (error, callback) => {
				this.socket.destroy();
				callback(error);
			},
		});
		input.on("data", (chunk: Buffer) => {
			if (!stream.push(chunk)) input.pause();
		});
		// Released frames already queued when the peer goes away are still delivered, then the view closes. After a FIN
		// with the socket still open, the view only ends its readable side: its owner still writes the replies it owes.
		input.once("end", () => {
			stream.push(null);
			if (this.socket.destroyed) stream.destroy();
		});
		this.socket.once("close", () => {
			if (input.readableEnded) stream.destroy();
		});
		if (input.readableEnded && this.socket.destroyed) stream.destroy();
		return stream;
	}

	private line(line: string): void {
		if (this.failed || this.socket.destroyed) return;
		let request: Readonly<Record<string, unknown>> | undefined;
		try {
			request = authRecord(JSON.parse(line));
		} catch {
			// Malformed JSON is left to the existing router only after admission.
		}
		if (request?.type === RPC_LAUNCH_PROOF_RECORD) {
			if (!this.active && this.requireToken) {
				this.refuse(request, "auth_required");
				return;
			}
			this.first = false;
			this.socket.write(serializeJsonLine(launchProofRecordRefusal(request.id)));
			return;
		}
		if (!this.active) {
			if (this.first && request?.type === "get_protocol_info") {
				this.first = false;
				this.protocolPending = true;
				const nonce = authRecord(request.auth)?.client_nonce;
				if (nonce !== undefined) {
					if (typeof nonce !== "string" || !RPC_AUTH_HEX.test(nonce)) {
						this.refuse(request, "auth_failed");
						return;
					}
					this.challenge = { id: request.id, client: nonce, server: randomBytes(32).toString("hex") };
					const budget = this.budget;
					if (budget) this.cancelBudget = budget.schedule(budget.ms, () => this.overloaded(request, budget.ms));
				} else if (this.requireToken) {
					// Wire contract frame 5: under enforcement any other first frame, a keyless get_protocol_info included.
					this.refuse(request, "auth_required");
					return;
				} else this.grace();
				this.forward(line);
				return;
			}
			this.first = false;
			if (request?.type === "authenticate") {
				const c = this.challenge;
				if (
					!c ||
					!rpcProofMatches(
						rpcAuthProof(this.endpoint.key, "client", this.endpoint.launchId, c.server, c.client),
						request.client_proof,
					)
				) {
					this.refuse(request, "auth_failed");
					return;
				}
				this.active = true;
				this.cancelDeadline();
				this.socket.write(
					serializeJsonLine({ id: request.id, type: "response", command: "authenticate", success: true }),
				);
				// The host core learns the proof in order, before the client's next record (senpi#5632).
				this.forward(JSON.stringify({ type: RPC_LAUNCH_PROOF_RECORD }));
				return;
			}
			if (this.requireToken) {
				this.refuse(request, "auth_required");
				return;
			}
			this.grace();
		}
		this.forward(line);
	}

	private forward(line: string): void {
		if (!this.input.write(`${line}\n`)) this.socket.pause();
	}

	private grace(): void {
		this.active = true;
		this.cancelDeadline();
		process.stderr.write(
			`senpi rpc host: served a client that did not prove the endpoint key on ${this.endpoint.endpoint} (deprecated, refused from the next release; see docs/rpc.md#authentication)\n`,
		);
	}

	/** Every pre-auth drop says why on stderr, by reason code only: never a frame, a nonce or key material. */
	private logDrop(reason: string): void {
		process.stderr.write(
			`senpi rpc host: dropped an unauthenticated connection on ${this.endpoint.endpoint}: ${reason}\n`,
		);
	}

	private drop(reason: string): void {
		if (this.failed) return;
		this.failed = true;
		this.cancelDeadline();
		this.logDrop(reason);
		this.socket.destroy();
	}

	private refuse(request: Readonly<Record<string, unknown>> | undefined, code: "auth_required" | "auth_failed"): void {
		this.end(code, authRefusal(request, code));
	}

	/** The engine did not answer the challenge within the budget: the late answer is dropped, the hop closes with us. */
	private overloaded(request: Readonly<Record<string, unknown>>, retryAfterMs: number): void {
		if (this.failed || !this.protocolPending) return;
		this.end(RPC_HOST_OVERLOADED, authRefusal(request, RPC_HOST_OVERLOADED, { retry_after_ms: retryAfterMs }));
	}

	private end(reason: string, refusal: Readonly<Record<string, unknown>>): void {
		this.failed = true;
		this.cancelDeadline();
		this.cancelBudget?.();
		this.logDrop(reason);
		this.socket.end(serializeJsonLine(refusal), () => this.socket.destroy());
	}

	/**
	 * Writer/proxy batches contain whole JSONL records; ordinary authenticated bytes stay untouched. Before
	 * admission only the challenge answer leaves an enforcing host; a grace host keeps delivering records (the
	 * lifecycle broadcasts a passive legacy observer relies on).
	 */
	response(chunk: string): string {
		if (this.failed) return "";
		if (this.active && !this.protocolPending) return chunk;
		let output = "";
		for (const line of chunk.split("\n")) {
			if (!line) continue;
			const record = authRecord(JSON.parse(line));
			if (record?.type === "response" && record.command === "get_protocol_info" && record.success === true) {
				this.protocolPending = false;
				this.cancelBudget?.();
				output += serializeJsonLine(
					challengeAnswer(record, this.challenge, this.endpoint.key, this.endpoint.launchId),
				);
			} else if (this.active || !this.requireToken) output += `${line}\n`;
		}
		return output;
	}
}
