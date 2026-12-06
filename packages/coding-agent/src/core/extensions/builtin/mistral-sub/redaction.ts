import type { JsonObject, JsonValue } from "@earendil-works/pi-ai";

/**
 * Masks the one credential value senpi forwarded to the agent, in everything the agent sends
 * back. A trailing fragment that could be the start of the value is held back, so a value split
 * across progress chunks is masked as well. Vibe's own login store is never read.
 */
export function credentialMask(credential: string | undefined) {
	const secret = credential?.trim() ?? "";
	// Walk all match starts, including those inside a previous match. If the next
	// start is undecidable, hold it along with how far the last match covered it.
	// This merges overlapping matches without exposing any part of either match.
	const scan = (text: string, final: boolean, covered = 0) => {
		let output = "";
		let index = 0;
		for (; index < text.length; index++) {
			if (!final && index + secret.length > text.length && secret.startsWith(text.slice(index))) break;
			if (text.startsWith(secret, index)) {
				if (index >= covered) output += "[REDACTED]";
				covered = index + secret.length;
			}
			if (index >= covered) output += text[index];
		}
		return { output, held: text.slice(index), covered: Math.max(0, covered - index) };
	};
	const mask = (text: string): string => (secret.length === 0 ? text : scan(text, true).output);
	const maskValue = (value: JsonValue): JsonValue => {
		if (typeof value === "string") return mask(value);
		if (value === null || typeof value !== "object") return value;
		if (Array.isArray(value)) return value.map(maskValue);
		return Object.fromEntries(Object.entries(value).map(([key, nested]) => [mask(key), maskValue(nested)]));
	};
	let held = "";
	let covered = 0;
	return {
		mask,
		maskArguments(args: JsonObject): JsonObject {
			if (secret.length === 0) return args;
			return Object.fromEntries(Object.entries(args).map(([key, value]) => [mask(key), maskValue(value)]));
		},
		push(text: string): string {
			if (secret.length === 0) return text;
			const next = scan(held + text, false, covered);
			held = next.held;
			covered = next.covered;
			return next.output;
		},
		finish(): string {
			const tail = scan(held, true, covered).output;
			held = "";
			covered = 0;
			return tail;
		},
	};
}
