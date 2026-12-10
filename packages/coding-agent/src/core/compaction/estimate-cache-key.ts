import type { AgentMessage } from "@earendil-works/pi-agent-core";

/**
 * The message's JSON text with each image block's base64 payload left out, or undefined when it cannot be
 * serialized (such a message is never cached). No estimator reads an image payload: `estimateTokens` charges an
 * image block a fixed size where it counts images at all, never by its bytes, and the wire estimate's CJK scan
 * finds nothing in base64, so both estimates are unchanged, while keying a screenshot no longer serializes and
 * hashes megabytes per message on every pass (senpi#8494). A message without image blocks is serialized as is.
 */
export function serializeForEstimate(message: AgentMessage): string | undefined {
	try {
		return JSON.stringify(withoutImagePayloads(message));
	} catch {
		return undefined;
	}
}

/** A shallow copy whose image blocks carry an empty payload; a message without image blocks is returned as is. */
function withoutImagePayloads(message: AgentMessage): object {
	if (!("content" in message) || !Array.isArray(message.content)) return message;
	// One pass that reads only `type` until an image turns up, so a message without images pays one property
	// read per block on top of the serialization, not a second scan.
	const content: readonly ContentBlockFields[] = message.content;
	let stripped: ContentBlockFields[] | undefined;
	for (let index = 0; index < content.length; index++) {
		const block = content[index];
		if (block.type === "image" && typeof block.data === "string") {
			stripped ??= content.slice(0, index);
			stripped.push({ ...block, data: "" });
		} else if (stripped !== undefined) {
			stripped.push(block);
		}
	}
	return stripped === undefined ? message : { ...message, content: stripped };
}

/** The block fields the payload check reads: every content block has a `type`, only an image block a `data`. */
type ContentBlockFields = { readonly type?: unknown; readonly data?: unknown };

type BunHash = { wyhash(input: string, seed: bigint): bigint };
const bunHash: BunHash | undefined = (globalThis as { Bun?: { hash?: BunHash } }).Bun?.hash;

/**
 * The reuse key for the per-message estimate caches, derived from {@link serializeForEstimate}: it differs
 * whenever any estimate-relevant field differs (strings of any length, numbers, booleans, shape, the number
 * of image blocks), including the resident store's in-place token/text swaps; it does not differ when only an
 * image's payload changes, which no estimate reads. Under Bun the key is the text's length plus a 128-bit
 * digest (two seeded wyhash passes), so a cache entry does not hold a second copy of the message's text
 * (review of senpi#2884: the text key retained about 1.4x the message's JSON per cached message). Other
 * runtimes keep the exact text. The input must be `JSON.stringify` output: Bun.hash maps lone surrogates
 * to U+FFFD, and JSON serialization escapes them, so distinct messages never meet that collision.
 */
export function estimateCacheKey(serialized: string): string {
	if (bunHash === undefined) return serialized;
	return `${serialized.length}:${bunHash.wyhash(serialized, 1n).toString(36)}:${bunHash.wyhash(serialized, 2n).toString(36)}`;
}

/**
 * Messages that exist for one request only: the runner's per-turn deep clone when a `context` handler has
 * not declared `mutatesMessages: false`, and admission's sizing probes. Each is a fresh object, so an
 * estimate cache keyed on it can never hit; the estimators compute such messages directly instead of
 * paying for a key and a cache entry (review of senpi#2884, M1). The marker is a non-enumerable symbol
 * property: serialization, spreads and deep equality all ignore it, so it never reaches a request or a key.
 */
const TRANSIENT = Symbol("senpi.transientEstimateMessage");

export function markTransientMessage<T extends AgentMessage>(message: T): T {
	Object.defineProperty(message, TRANSIENT, { value: true });
	return message;
}

export function isTransientMessage(message: AgentMessage): boolean {
	return (message as AgentMessage & { [TRANSIENT]?: true })[TRANSIENT] === true;
}
