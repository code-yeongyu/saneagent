import { randomUUID } from "node:crypto";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import type { JSONRPCMessage } from "@modelcontextprotocol/sdk/types.js";
import { mcpElapsedClock } from "../wrap.ts";
import type { DiscoveryResult } from "./era.ts";
import { isRecord } from "./form-schema.ts";

const subscriptionKey = "io.modelcontextprotocol/subscriptionId";
const listenPrefix = "senpi-subscription-";
const INTEREST_DEBOUNCE_MS = 300;
const listFilters = {
	"notifications/tools/list_changed": "toolsListChanged",
	"notifications/prompts/list_changed": "promptsListChanged",
	"notifications/resources/list_changed": "resourcesListChanged",
} as const;
type Filter = {
	toolsListChanged?: boolean;
	promptsListChanged?: boolean;
	resourcesListChanged?: boolean;
	resourceSubscriptions?: string[];
};
type Subscription = { id: string; requested: Filter; accepted?: Filter };

/** The connection-owned set of resource URIs the client showed interest in by reading them. */
export interface ModernResourceInterest {
	uris(): readonly string[];
	onChange(listener: () => void): () => void;
}

const interestByMessage = new WeakMap<JSONRPCMessage, ModernResourceInterest>();

/**
 * Hands a connection's resource interest to the subscriptions behind `transport`: every outgoing message carries it
 * locally (never on the wire), so the stream opened on a fresh client after a reconnect starts with the same URIs.
 */
export function bindModernResourceInterest(transport: Transport, interest: ModernResourceInterest): void {
	const send = transport.send.bind(transport);
	transport.send = (message, options) => {
		interestByMessage.set(message, interest);
		return send(message, options);
	};
}

/** Connection-owned streams bypass the SDK's finite request timeout and MRTR consent lifecycle. */
export class ModernSubscriptions {
	readonly #send: Transport["send"];
	readonly #capabilities: DiscoveryResult["capabilities"];
	readonly #sendCompletesStream: boolean;
	#interest?: ModernResourceInterest;
	#stopInterest?: () => void;
	#active?: Subscription;
	#pending?: Subscription;
	#timer?: ReturnType<typeof setTimeout>;
	#refilter?: ReturnType<typeof setTimeout>;
	#retry = 0;
	#closed = false;
	#started = false;

	constructor(send: Transport["send"], capabilities: DiscoveryResult["capabilities"], sendCompletesStream = false) {
		this.#send = send;
		this.#capabilities = capabilities;
		this.#sendCompletesStream = sendCompletesStream;
	}

	outgoing(message: JSONRPCMessage): void {
		const interest = interestByMessage.get(message);
		if (interest && !this.#interest && !this.#closed) {
			this.#interest = interest;
			this.#stopInterest = interest.onChange(() => this.#interestChanged());
		}
		if (this.#started || !("method" in message) || !("id" in message)) return;
		if (!["tools/list", "prompts/list", "resources/list"].includes(message.method)) return;
		this.#started = true;
		this.#open();
	}

	/** Returns true only for application messages that may reach the existing SDK notification handlers. */
	incoming(message: JSONRPCMessage): boolean {
		if ("id" in message) {
			const stream = [this.#active, this.#pending].find((entry) => entry?.id === message.id);
			if (stream) {
				// A final response is a graceful server-side end (shutdown, rotation): reopen with backoff (D-43).
				this.#failed(stream);
				return false;
			}
			// A late response to a stream this client already replaced or cancelled is not the SDK's request.
			return "method" in message || typeof message.id !== "string" || !message.id.startsWith(listenPrefix);
		}
		if (!("method" in message)) return true;
		if (message.method === "notifications/cancelled") {
			const stream = [this.#active, this.#pending].find((entry) => entry?.id === message.params?.requestId);
			if (stream) {
				this.#failed(stream);
				return false;
			}
		}
		const meta = message.params?._meta;
		const id = isRecord(meta) ? meta[subscriptionKey] : undefined;
		const acknowledged = message.method === "notifications/subscriptions/acknowledged";
		const list = Object.hasOwn(listFilters, message.method);
		const resource = message.method === "notifications/resources/updated";
		if (!acknowledged && !list && !resource) return true;
		const active = [this.#active, this.#pending].find((entry) => entry?.id === id);
		if (!active) return false;
		if (acknowledged) {
			if (active.accepted) return false;
			if (!isRecord(message.params?.notifications)) {
				this.#failed(active);
				this.#cancel(active);
				return false;
			}
			const offered = message.params.notifications;
			const accepted: Filter = {};
			for (const key of Object.values(listFilters))
				if (active.requested[key] && offered[key] === true) accepted[key] = true;
			const uris = offered.resourceSubscriptions;
			if (Array.isArray(uris))
				accepted.resourceSubscriptions = active.requested.resourceSubscriptions?.filter((uri) =>
					uris.includes(uri),
				);
			active.accepted = accepted;
			this.#retry = 0;
			const previous = this.#active;
			this.#pending = undefined;
			this.#active = active;
			if (previous && previous !== active) this.#cancel(previous);
			if (!Object.values(accepted).some((value) => value === true) && !accepted.resourceSubscriptions?.length)
				this.#cancel(active);
			return false;
		}
		if (active !== this.#active || !active.accepted) return false;
		const deliver = resource
			? typeof message.params?.uri === "string" &&
				active.accepted.resourceSubscriptions?.includes(message.params.uri) === true
			: active.accepted[listFilters[message.method as keyof typeof listFilters]] === true;
		if (deliver) this.#retry = 0;
		return deliver;
	}

	/** No per-request state is kept; a failed send leaves the subscription state unchanged. */
	failedSend(_message: JSONRPCMessage): void {}

	dispose(): void {
		this.#closed = true;
		if (this.#timer) mcpElapsedClock.cancel(this.#timer);
		this.#timer = undefined;
		if (this.#refilter) mcpElapsedClock.cancel(this.#refilter);
		this.#refilter = undefined;
		this.#stopInterest?.();
		this.#stopInterest = undefined;
		if (this.#pending) this.#cancel(this.#pending);
		if (this.#active) this.#cancel(this.#active);
	}

	#supports(feature: string, flag: string): boolean {
		const capability = this.#capabilities[feature];
		return isRecord(capability) && capability[flag] === true;
	}

	#filter(): Filter {
		const filter: Filter = {};
		if (this.#supports("tools", "listChanged")) filter.toolsListChanged = true;
		if (this.#supports("prompts", "listChanged")) filter.promptsListChanged = true;
		if (this.#supports("resources", "listChanged")) filter.resourcesListChanged = true;
		const uris = this.#supports("resources", "subscribe") ? [...(this.#interest?.uris() ?? [])].sort() : [];
		if (uris.length > 0) filter.resourceSubscriptions = uris;
		return filter;
	}

	#interestChanged(): void {
		if (!this.#started || this.#closed || this.#refilter) return;
		this.#refilter = mcpElapsedClock.schedule(() => {
			this.#refilter = undefined;
			this.#open();
		}, INTEREST_DEBOUNCE_MS);
		this.#refilter.unref?.();
	}

	#retire(active: Subscription): void {
		if (this.#active === active) this.#active = undefined;
		if (this.#pending === active) this.#pending = undefined;
	}

	#cancel(active: Subscription): void {
		this.#retire(active);
		void this.#send({
			jsonrpc: "2.0",
			method: "notifications/cancelled",
			params: { requestId: active.id },
		}).catch(() => {});
	}

	#open(): void {
		if (this.#closed) return;
		const filter = this.#filter();
		if (JSON.stringify((this.#pending ?? this.#active)?.requested) === JSON.stringify(filter)) return;
		if (this.#timer) mcpElapsedClock.cancel(this.#timer);
		this.#timer = undefined;
		if (this.#pending) this.#cancel(this.#pending);
		if (!Object.values(filter).some((value) => value === true) && !filter.resourceSubscriptions?.length) {
			if (this.#active) this.#cancel(this.#active);
			return;
		}
		const active = { id: `${listenPrefix}${randomUUID()}`, requested: filter };
		this.#pending = active;
		// HTTP send remains pending for the entire SSE lifetime. No caller awaits it.
		void this.#send({
			jsonrpc: "2.0",
			id: active.id,
			method: "subscriptions/listen",
			params: { notifications: structuredClone(active.requested) },
		}).then(
			() => {
				if (this.#sendCompletesStream) this.#failed(active);
			},
			() => this.#failed(active),
		);
	}

	#failed(active: Subscription): void {
		if (this.#closed || (this.#active !== active && this.#pending !== active)) return;
		this.#retire(active);
		if (this.#pending || this.#timer) return;
		this.#timer = mcpElapsedClock.schedule(
			() => {
				this.#timer = undefined;
				this.#open();
			},
			Math.min(30_000, 1000 * 2 ** Math.min(this.#retry++, 5)),
		);
		this.#timer.unref?.();
	}
}
