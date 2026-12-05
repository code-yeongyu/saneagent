import { redactImageValue } from "./image-payload-guard.js";
import { isPromiseLike, markPromiseNoticed, promisePlaceholder } from "./promise-tracker.js";

const MAX_VALUE_REPR_BYTES = 8_192;

function isHighSurrogate(codeUnit) {
	return codeUnit >= 0xd800 && codeUnit <= 0xdbff;
}

function truncateUtf8Bytes(text, maxBytes) {
	if (maxBytes <= 0) return "";
	if (Buffer.byteLength(text, "utf8") <= maxBytes) return text;
	let low = 0;
	let high = text.length;
	while (low < high) {
		const mid = Math.ceil((low + high) / 2);
		const cut = mid > 0 && isHighSurrogate(text.charCodeAt(mid - 1)) ? mid - 1 : mid;
		if (Buffer.byteLength(text.slice(0, cut), "utf8") <= maxBytes) low = mid;
		else high = mid - 1;
	}
	const finalCut = low > 0 && isHighSurrogate(text.charCodeAt(low - 1)) ? low - 1 : low;
	return text.slice(0, finalCut);
}

export function formatValueRepr(value, { autoDisplay = true } = {}) {
	if (value === undefined) return undefined;
	const sanitized = redactImageValue(value);
	const serialized = JSON.stringify(sanitized, (_key, entry) => {
		if (!isPromiseLike(entry)) return entry;
		markPromiseNoticed(entry);
		return promisePlaceholder(entry);
	});
	if (serialized === undefined || !autoDisplay) return serialized;
	const totalBytes = Buffer.byteLength(serialized, "utf8");
	if (totalBytes <= MAX_VALUE_REPR_BYTES) return serialized;
	const marker = `\n... [truncated: ${totalBytes} bytes total]`;
	const budget = MAX_VALUE_REPR_BYTES - Buffer.byteLength(marker, "utf8");
	return `${truncateUtf8Bytes(serialized, budget)}${marker}`;
}
