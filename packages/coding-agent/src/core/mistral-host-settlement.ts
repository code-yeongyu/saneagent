import type { AgentLoopConfig, AgentMessage } from "@earendil-works/pi-agent-core";
import type { AssistantMessage, ToolResultMessage } from "@earendil-works/pi-ai";
import { isDeepStrictEqual } from "node:util";
import {
	getSettlementSeal,
	markSealedHookAnswer,
	SettlementFailure,
	type SettlementCause,
} from "./extensions/builtin/mistral-sub/seal.ts";
import type { ExtensionRunner } from "./extensions/runner.ts";
import type { SessionManager, SettlementEntryReceipt } from "./session-manager.ts";

interface Binding {
	readonly manager: () => SessionManager;
	readonly active: () => boolean;
	readonly progress: () => Promise<void>;
	readonly extensions: () => ExtensionRunner;
	/**
	 * Installs a value in the live object agent state keeps: a copy, in place, so the receipt keyed by that object
	 * still finds it and nothing a handler kept is shared with a reader.
	 */
	readonly replaceMessage: (target: AgentMessage, replacement: AgentMessage) => void;
	readonly reportWriteFailure: (role: "assistant" | "toolResult", error: unknown) => void;
}

export type MistralEpisodeCompletion =
	| { readonly kind: "other" }
	| { readonly kind: "answered" }
	| { readonly kind: "failed"; readonly terminal: AssistantMessage };

interface Episode {
	participated: boolean;
	signature?: string;
	streak: number;
	terminal?: AssistantMessage;
	action?: AssistantMessage;
	readonly batches: WeakMap<AssistantMessage, { readonly allErrors: boolean; readonly repeat: boolean }>;
}

function newEpisode(): Episode {
	return { participated: false, streak: 0, batches: new WeakMap() };
}

function failure(message: AssistantMessage, cause: SettlementCause, local = false): AssistantMessage {
	return {
		role: "assistant",
		api: message.api,
		provider: message.provider,
		model: message.model,
		content: [],
		timestamp: local ? Date.now() : message.timestamp,
		usage: local
			? {
					input: 0,
					output: 0,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 0,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				}
			: structuredClone(message.usage),
		stopReason: cause === "cancelled" ? "aborted" : "error",
		errorMessage: new SettlementFailure(cause).message,
		failureSource: "local",
	};
}

function sortedJson(value: unknown): unknown {
	if (Array.isArray(value)) return value.map(sortedJson);
	if (typeof value !== "object" || value === null) return value;
	return Object.fromEntries(
		Object.entries(value)
			.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
			.map(([key, nested]) => [key, sortedJson(nested)]),
	);
}

function signatureFor(message: AssistantMessage, results: readonly ToolResultMessage[]): string | undefined {
	const calls = message.content.filter((item) => item.type === "toolCall");
	if (calls.length === 0 || calls.length !== results.length) return undefined;
	const unmatched = new Map(calls.map((call) => [call.id, call.name]));
	if (unmatched.size !== calls.length) return undefined;
	for (const result of results) {
		if (result.isError !== true || unmatched.get(result.toolCallId) !== result.toolName) return undefined;
		unmatched.delete(result.toolCallId);
	}
	return JSON.stringify(calls.map((call) => [call.name, sortedJson(call.arguments)]));
}

/** Copy an already-cloned result for the transcript without serializing its immutable text and image strings again. */
function copySettledResult(message: ToolResultMessage): ToolResultMessage {
	const seen = new WeakMap<object, object>();
	let plain = true;
	function copy(value: unknown): unknown {
		if (typeof value !== "object" || value === null) return value;
		const existing = seen.get(value);
		if (existing !== undefined) return existing;
		const array = Array.isArray(value);
		if (!array && Object.getPrototypeOf(value) !== Object.prototype) {
			plain = false;
			return value;
		}
		const result = array ? new Array<unknown>(value.length) : { ...value };
		seen.set(value, result);
		const source = value as Record<string, unknown>;
		const target = result as Record<string, unknown>;
		for (const key of Object.keys(value)) {
			const original = source[key];
			if (!array && (typeof original !== "object" || original === null)) continue;
			const item = copy(original);
			if (array && key === "__proto__") {
				Object.defineProperty(result, key, { value: item, enumerable: true, writable: true, configurable: true });
			} else {
				target[key] = item;
			}
		}
		return result;
	}
	const result = copy(message);
	return plain ? (result as ToolResultMessage) : structuredClone(message);
}

export class MistralHostSettlement {
	readonly #binding: Binding;
	#episode = newEpisode();
	readonly #committed = new WeakMap<AssistantMessage | ToolResultMessage, SettlementEntryReceipt>();
	readonly #refusedResults = new WeakMap<ToolResultMessage, { readonly cause: unknown }>();
	readonly #consumedActions = new WeakSet<AssistantMessage>();

	constructor(binding: Binding) {
		this.#binding = binding;
	}

	newInput(): void {
		this.#episode = newEpisode();
	}

	episodeReceipt(): { readonly participated: () => boolean; readonly completion: () => MistralEpisodeCompletion } {
		const episode = this.#episode;
		return {
			participated: () => episode.participated,
			completion: () => {
				if (!episode.participated) return { kind: "other" };
				const terminal = episode.terminal;
				if (terminal === undefined) throw new Error("Mistral episode ended without a committed terminal");
				return terminal.stopReason === "stop" ? { kind: "answered" } : { kind: "failed", terminal };
			},
		};
	}

	get port(): NonNullable<AgentLoopConfig["assistantSettlement"]> {
		return {
			protects: (provider) => this.#binding.active() && provider === "mistral-sub",
			admit: () => {
				this.#binding.manager().settlementBackend();
				const terminal = this.#episode.terminal;
				if (terminal?.stopReason === "aborted" || terminal?.errorMessage?.startsWith("senpi:no-turn-retry:")) {
					throw new Error("Mistral episode is already settled");
				}
				this.#episode.participated = true;
			},
			commit: (message, signal) => this.#commitAssistant(message, signal),
			takeAction: (message) => {
				const receipt = this.#committed.get(message);
				const manager = this.#binding.manager();
				if (
					!this.#binding.active() ||
					this.#episode.action !== message ||
					this.#consumedActions.has(message) ||
					receipt?.message.role !== "assistant" ||
					receipt.message.stopReason !== "toolUse" ||
					receipt.manager !== manager ||
					receipt.sessionId !== manager.getSessionId() ||
					receipt.kind !== manager.settlementBackend() ||
					!manager.isSettlementEntryOnActiveBranch(receipt.entryId, receipt.order) ||
					!isDeepStrictEqual(message, receipt.message)
				) {
					throw new Error("Mistral tool step did not have an unused matching action receipt");
				}
				this.#consumedActions.add(message);
				return structuredClone(receipt.message);
			},
			protectsResult: (message) => this.protectsResult(message),
			commitResult: async (message) => {
				await this.commitResult(message);
			},
			completeBatch: async (turn, ending, signal) => {
				await this.#binding.progress();
				const episode = this.#episode;
				if (episode.terminal !== undefined) return undefined;
				if (episode.action !== turn.message || !this.#committed.has(turn.message)) {
					throw new Error("Mistral tool step has no verified action receipt");
				}
				const results = turn.toolResults.flatMap((result) => {
					const entry = this.#committed.get(result);
					return entry?.message.role === "toolResult" ? [entry.message] : [];
				});
				if (results.length !== turn.toolResults.length) {
					for (const result of turn.toolResults) {
						const refusal = this.#refusedResults.get(result);
						if (refusal !== undefined) throw refusal.cause;
					}
					throw new Error("Mistral tool result did not commit");
				}
				let observed = episode.batches.get(turn.message);
				if (observed === undefined) {
					const signature = signatureFor(turn.message, results);
					episode.streak = signature === undefined ? 0 : signature === episode.signature ? episode.streak + 1 : 1;
					episode.signature = signature;
					observed = { allErrors: signature !== undefined, repeat: episode.streak >= 2 };
					episode.batches.set(turn.message, observed);
				}
				if (signal?.aborted) return failure(turn.message, "cancelled", true);
				if (observed.repeat) return failure(turn.message, "host_error_loop", true);
				if (ending)
					return failure(
						turn.message,
						observed.allErrors ? "host_tool_batch_failed" : "host_batch_without_answer",
						true,
					);
				return undefined;
			},
		};
	}

	receipt(message: AssistantMessage | ToolResultMessage): SettlementEntryReceipt | undefined {
		return this.#committed.get(message);
	}

	replaySuppressedTerminal(leaf: AssistantMessage): SettlementEntryReceipt | undefined {
		if (!this.#binding.active() || this.#episode.terminal !== leaf) return undefined;
		if (leaf.stopReason !== "aborted" && !leaf.errorMessage?.startsWith("senpi:no-turn-retry:")) return undefined;
		const receipt = this.#committed.get(leaf);
		const manager = this.#binding.manager();
		if (
			receipt?.manager !== manager ||
			receipt.sessionId !== manager.getSessionId() ||
			receipt.kind !== manager.settlementBackend() ||
			!manager.isSettlementEntryOnActiveBranch(receipt.entryId, receipt.order) ||
			!isDeepStrictEqual(receipt.message, leaf)
		) {
			throw new Error("Mistral terminal does not have a matching transcript receipt");
		}
		return receipt;
	}

	observeFallback(message: AssistantMessage): void {
		if (this.#episode.participated && message.provider !== "mistral-sub" && message.stopReason === "stop") {
			this.#episode.terminal = message;
		}
	}

	protectsResult(message: ToolResultMessage): boolean {
		return this.#episode.action !== undefined && this.#binding.active() && message.role === "toolResult";
	}

	/**
	 * The receipt a protected result must already carry once it reaches history: the loop committed it before emitting it.
	 * Like every other receipt reader it is verified by value: the object keeps its identity, so identity alone would
	 * accept a result that changed after its acknowledgement.
	 */
	resultReceipt(message: ToolResultMessage): SettlementEntryReceipt | undefined {
		if (!this.protectsResult(message)) return undefined;
		const receipt = this.#committed.get(message);
		if (receipt === undefined) throw new Error("Mistral tool result reached history without its transcript receipt");
		if (!isDeepStrictEqual(receipt.message, message)) {
			throw new Error("Mistral tool result changed after its transcript receipt");
		}
		return receipt;
	}

	/**
	 * Give hooks a separate message wrapper but keep transient details intact until the chain can materialize them.
	 * Before awaiting the append, detach the live result from every value the chain could have retained.
	 */
	async commitResult(message: ToolResultMessage): Promise<SettlementEntryReceipt> {
		try {
			const working = { ...message };
			const replacement = await this.#binding.extensions().emitMessageEnd({ type: "message_end", message: working });
			this.#binding.replaceMessage(message, replacement ?? working);
			return await this.#append(message, message);
		} catch (cause) {
			this.#refusedResults.set(message, { cause });
			this.#binding.reportWriteFailure(message.role, cause);
			throw cause;
		}
	}

	async #commitAssistant(message: AssistantMessage, signal?: AbortSignal): Promise<AssistantMessage> {
		await this.#binding.progress();
		const episode = this.#episode;
		let final = structuredClone(message);
		if (message.stopReason === "stop" || message.stopReason === "toolUse") {
			const seal = getSettlementSeal(message);
			if (seal === undefined) {
				final = failure(message, "host_delivery_guard");
			} else {
				const expected = structuredClone(seal.expected);
				expected.timing = message.timing;
				expected.thinkingLevel = message.thinkingLevel;
				for (const [index, block] of expected.content.entries()) {
					const stamped = message.content[index];
					if (block.type !== "thinking" || stamped?.type !== "thinking") continue;
					block.startedAt = stamped.startedAt;
					block.endedAt = stamped.endedAt;
				}
				const working = structuredClone(expected);
				if (expected.stopReason === "stop") markSealedHookAnswer(working);
				try {
					const replacement = await this.#binding
						.extensions()
						.emitMessageEnd({ type: "message_end", message: working }, true);
					final =
						isDeepStrictEqual(message, expected) &&
						isDeepStrictEqual(structuredClone(replacement ?? working), expected)
							? expected
							: failure(message, "host_delivery_guard");
				} catch {
					final = failure(message, "host_delivery_guard");
				}
				if ((final.stopReason === "stop" || final.stopReason === "toolUse") && seal.clock.now() >= seal.cutoff) {
					final = failure(message, "budget");
				}
			}
		}
		if (signal?.aborted) final = failure(message, "cancelled");
		try {
			await this.#append(final, final);
		} catch (error) {
			this.#binding.reportWriteFailure(final.role, error);
			throw error;
		}
		if (final.stopReason === "toolUse") episode.action = final;
		else {
			episode.action = undefined;
			episode.terminal = final;
		}
		return final;
	}

	/**
	 * Appends a clone of the settled value and keys the receipt by the live object; the receipt is verified against the
	 * settled value, which nothing outside this owner held, so a change to the live object cannot make the transcript
	 * disagree with the acknowledgement.
	 */
	async #append(
		message: AssistantMessage | ToolResultMessage,
		settled: AssistantMessage | ToolResultMessage,
	): Promise<SettlementEntryReceipt> {
		const manager = this.#binding.manager();
		const episode = this.#episode;
		const kind = manager.settlementBackend();
		const parentId = manager.getLeafId();
		const fixed = settled.role === "toolResult" ? copySettledResult(settled) : structuredClone(settled);
		const receipt = await manager.appendSettlementMessage(fixed);
		if (
			!this.#binding.active() ||
			this.#binding.manager() !== manager ||
			episode !== this.#episode ||
			receipt.manager !== manager ||
			receipt.kind !== kind ||
			receipt.sessionId !== manager.getSessionId() ||
			receipt.parentId !== parentId ||
			manager.getMessageEntryPosition(fixed)?.entryId !== receipt.entryId ||
			manager.getEntryOrder(receipt.entryId) !== receipt.order ||
			!manager.isSettlementEntryOnActiveBranch(receipt.entryId, receipt.order) ||
			!isDeepStrictEqual(receipt.message, settled)
		) {
			throw new Error("Mistral settlement could not verify the transcript receipt");
		}
		this.#committed.set(message, receipt);
		return receipt;
	}
}
