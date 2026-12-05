import { isPlausibleBmp, sniffImageMimeType } from "./display-image.js";

const BASE64_IMAGE_PREFIX_RE = /^(?:data:(image\/[a-z0-9.+-]+);base64,|iVBORw0KGg|\/9j\/(?!9)|R0lGOD[dl]h|UklG.{8}RUJQ)/u;
const MIN_OMIT_BASE64_CHARS = 64;
const MIN_STANDALONE_BASE64_CHARS = 256;

function formatKb(bytes) {
	if (bytes < 1024) return `${bytes} B`;
	return `${Math.round(bytes / 1024)} KB`;
}

function estimateBase64Bytes(text) {
	const compactLen = text.replace(/\s+/gu, "").replace(/=+$/u, "").length;
	return Math.floor((compactLen * 3) / 4);
}

function detectBase64Mime(text, declaredMime) {
	if (typeof declaredMime === "string" && declaredMime.startsWith("image/")) return declaredMime;
	const match = BASE64_IMAGE_PREFIX_RE.exec(text.slice(0, 64));
	if (!match) return "image";
	if (match[1]) return match[1];
	if (text.startsWith("iVBORw0KGg")) return "image/png";
	if (text.startsWith("/9j/")) return "image/jpeg";
	if (text.startsWith("R0lGOD")) return "image/gif";
	if (text.startsWith("UklG")) return "image/webp";
	return "image";
}

function omittedMarker(mimeType, bytes, kind) {
	return `[${mimeType} ${formatKb(bytes)} ${kind} omitted; use display() to view]`;
}

function rawBytesOf(value) {
	if (value instanceof Uint8Array) return value;
	if (value instanceof ArrayBuffer) return new Uint8Array(value);
	if (ArrayBuffer.isView(value)) return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
	return undefined;
}

function sniffReliableImageMime(bytes) {
	const mimeType = sniffImageMimeType(bytes);
	if (mimeType === "image/bmp" && !isPlausibleBmp(bytes)) return undefined;
	return mimeType;
}

function serializedBufferImage(value) {
	if (
		typeof value !== "object" ||
		value === null ||
		Object.getPrototypeOf(value) !== Object.prototype ||
		value.type !== "Buffer" ||
		!Array.isArray(value.data) ||
		value.data.length < 12
	) {
		return undefined;
	}
	const head = new Uint8Array(value.data.slice(0, 26));
	const mimeType = sniffImageMimeType(head);
	if (mimeType === undefined) return undefined;
	if (mimeType === "image/bmp") {
		if (value.data.length < 26) return undefined;
		const declared = (head[2] | (head[3] << 8) | (head[4] << 16) | (head[5] << 24)) >>> 0;
		if (declared < 26 || value.data.length < declared) return undefined;
	}
	return { mimeType, bytes: value.data.length };
}

export function redactImageValue(root) {
	const seen = new Map();
	function walk(value) {
		if (typeof value === "string") {
			if (value.length >= MIN_STANDALONE_BASE64_CHARS && BASE64_IMAGE_PREFIX_RE.test(value.slice(0, 64))) {
				const mimeType = detectBase64Mime(value);
				return omittedMarker(mimeType, estimateBase64Bytes(value), "base64");
			}
			return value;
		}
		if (value === null || typeof value !== "object") return value;
		if (seen.has(value)) return seen.get(value);
		const rawBytes = rawBytesOf(value);
		if (rawBytes !== undefined) {
			const mimeType = sniffReliableImageMime(rawBytes);
			if (mimeType !== undefined) return omittedMarker(mimeType, rawBytes.byteLength, "bytes");
			return value;
		}
		const serializedBuf = serializedBufferImage(value);
		if (serializedBuf !== undefined) return omittedMarker(serializedBuf.mimeType, serializedBuf.bytes, "bytes");
		if (Array.isArray(value)) {
			let changed = false;
			const copy = new Array(value.length);
			seen.set(value, copy);
			for (let index = 0; index < value.length; index += 1) {
				const next = walk(value[index]);
				copy[index] = next;
				if (next !== value[index]) changed = true;
			}
			return changed ? copy : value;
		}
		const proto = Object.getPrototypeOf(value);
		if (proto !== Object.prototype && proto !== null) return value;
		const keys = Object.keys(value);
		const hasImageMime = typeof value.mimeType === "string" && value.mimeType.startsWith("image/");
		const isImageObj = value.type === "image" && hasImageMime;
		let changed = false;
		const copy = {};
		seen.set(value, copy);
		for (const key of keys) {
			const original = value[key];
			let next = original;
			if (
				key === "dataBase64" &&
				typeof original === "string" &&
				original.length >= MIN_OMIT_BASE64_CHARS &&
				(hasImageMime || BASE64_IMAGE_PREFIX_RE.test(original.slice(0, 64)))
			) {
				const mimeType = detectBase64Mime(original, value.mimeType);
				next = omittedMarker(mimeType, estimateBase64Bytes(original), "base64");
			} else if (isImageObj && key === "data" && typeof original === "string" && original.length >= MIN_OMIT_BASE64_CHARS) {
				const mimeType = detectBase64Mime(original, value.mimeType);
				next = omittedMarker(mimeType, estimateBase64Bytes(original), "base64");
			} else {
				next = walk(original);
			}
			copy[key] = next;
			if (next !== original) changed = true;
		}
		return changed ? copy : value;
	}
	return walk(root);
}
