import { inflateSync } from "node:zlib";

const MAX_PNG_DIMENSION = 32_768;
const MAX_PNG_INFLATE_BYTES = 64 * 1024 * 1024;

function pngChannels(colorType: number): number | undefined {
	switch (colorType) {
		case 0:
		case 3:
			return 1;
		case 2:
			return 3;
		case 4:
			return 2;
		case 6:
			return 4;
		default:
			return undefined;
	}
}

function crc32(bytes: Uint8Array): number {
	let crc = 0xffffffff;
	for (const byte of bytes) {
		crc ^= byte;
		for (let bit = 0; bit < 8; bit += 1) {
			crc = (crc & 1) === 1 ? (crc >>> 1) ^ 0xedb88320 : crc >>> 1;
		}
	}
	return (crc ^ 0xffffffff) >>> 0;
}

function readU32BE(bytes: Uint8Array, offset: number): number {
	return (
		(((bytes[offset] ?? 0) << 24) |
			((bytes[offset + 1] ?? 0) << 16) |
			((bytes[offset + 2] ?? 0) << 8) |
			(bytes[offset + 3] ?? 0)) >>>
		0
	);
}

function readU32LE(bytes: Uint8Array, offset: number): number {
	return (
		((bytes[offset] ?? 0) |
			((bytes[offset + 1] ?? 0) << 8) |
			((bytes[offset + 2] ?? 0) << 16) |
			((bytes[offset + 3] ?? 0) << 24)) >>>
		0
	);
}

function readU16BE(bytes: Uint8Array, offset: number): number {
	return ((bytes[offset] ?? 0) << 8) | (bytes[offset + 1] ?? 0);
}

function readU16LE(bytes: Uint8Array, offset: number): number {
	return (bytes[offset] ?? 0) | ((bytes[offset + 1] ?? 0) << 8);
}

function asciiAt(bytes: Uint8Array, start: number, length: number): string {
	return Buffer.from(bytes.subarray(start, start + length)).toString("ascii");
}

function validatePng(bytes: Uint8Array): string | undefined {
	if (bytes.length < 33) return "truncated PNG";
	const sig = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
	for (let index = 0; index < sig.length; index += 1) {
		if (bytes[index] !== sig[index]) return "invalid PNG signature";
	}
	let offset = 8;
	let sawIhdr = false;
	let sawIend = false;
	let maxInflateBytes = MAX_PNG_INFLATE_BYTES;
	const idatChunks: Uint8Array[] = [];
	while (offset + 12 <= bytes.length) {
		const chunkLen = readU32BE(bytes, offset);
		const chunkType = asciiAt(bytes, offset + 4, 4);
		const dataStart = offset + 8;
		const dataEnd = dataStart + chunkLen;
		const crcEnd = dataEnd + 4;
		if (crcEnd > bytes.length) return `truncated PNG chunk ${chunkType}`;
		const expectedCrc = readU32BE(bytes, dataEnd);
		const actualCrc = crc32(bytes.subarray(offset + 4, dataEnd));
		if (actualCrc !== expectedCrc) return `corrupted PNG chunk ${chunkType}`;
		if (offset === 8) {
			if (chunkType !== "IHDR" || chunkLen !== 13) return "invalid PNG IHDR";
			const width = readU32BE(bytes, dataStart);
			const height = readU32BE(bytes, dataStart + 4);
			const bitDepth = bytes[dataStart + 8] ?? 0;
			const colorType = bytes[dataStart + 9] ?? 255;
			const interlace = bytes[dataStart + 12] ?? 255;
			const channels = pngChannels(colorType);
			if (
				width === 0 ||
				height === 0 ||
				width > MAX_PNG_DIMENSION ||
				height > MAX_PNG_DIMENSION ||
				channels === undefined ||
				![1, 2, 4, 8, 16].includes(bitDepth) ||
				(interlace !== 0 && interlace !== 1)
			) {
				return "invalid PNG IHDR parameters";
			}
			const rowBytes = Math.ceil((width * channels * bitDepth) / 8) + 1;
			const expectedBytes = Math.ceil(rowBytes * height * (interlace === 1 ? 2 : 1)) + 1024;
			if (expectedBytes > MAX_PNG_INFLATE_BYTES) return "PNG decoded size exceeds safety limit";
			maxInflateBytes = expectedBytes;
			sawIhdr = true;
		} else if (chunkType === "IDAT") {
			idatChunks.push(bytes.subarray(dataStart, dataEnd));
		} else if (chunkType === "IEND") {
			if (chunkLen !== 0) return "invalid PNG IEND";
			sawIend = true;
			break;
		}
		offset = crcEnd;
	}
	if (!sawIhdr || !sawIend || idatChunks.length === 0) return "incomplete PNG stream";
	try {
		inflateSync(Buffer.concat(idatChunks), { maxOutputLength: maxInflateBytes });
	} catch (error) {
		if (error instanceof Error) return `corrupted PNG image data (${error.message})`;
		throw error;
	}
	return undefined;
}

function validateJpeg(bytes: Uint8Array): string | undefined {
	if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return "invalid JPEG header";
	let end = bytes.length;
	while (end > 2 && bytes[end - 1] === 0x00) end -= 1;
	if (end < 4 || bytes[end - 2] !== 0xff || bytes[end - 1] !== 0xd9) return "truncated JPEG (missing EOI)";
	let offset = 2;
	let sawSof = false;
	while (offset + 2 <= end) {
		if (bytes[offset] !== 0xff) return "malformed JPEG marker";
		while (offset < end && bytes[offset] === 0xff) offset += 1;
		if (offset >= end) break;
		const marker = bytes[offset] ?? 0;
		offset += 1;
		if (marker === 0xd9 || marker === 0xda) break;
		if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
		if (offset + 2 > end) return "truncated JPEG segment";
		const segLen = readU16BE(bytes, offset);
		if (segLen < 2 || offset + segLen > end) return "truncated JPEG segment body";
		if (
			(marker >= 0xc0 && marker <= 0xc3) ||
			(marker >= 0xc5 && marker <= 0xc7) ||
			(marker >= 0xc9 && marker <= 0xcb) ||
			(marker >= 0xcd && marker <= 0xcf)
		) {
			if (segLen < 7) return "invalid JPEG SOF";
			const height = readU16BE(bytes, offset + 3);
			const width = readU16BE(bytes, offset + 5);
			if (width === 0 || height === 0) return "invalid JPEG dimensions";
			sawSof = true;
		}
		offset += segLen;
	}
	return sawSof ? undefined : "incomplete JPEG (missing frame header)";
}

function validateGif(bytes: Uint8Array): string | undefined {
	if (bytes.length < 14) return "truncated GIF";
	const header = asciiAt(bytes, 0, 6);
	if (header !== "GIF87a" && header !== "GIF89a") return "invalid GIF header";
	const width = readU16LE(bytes, 6);
	const height = readU16LE(bytes, 8);
	if (width === 0 || height === 0) return "invalid GIF dimensions";
	let end = bytes.length;
	while (end > 13 && bytes[end - 1] === 0x00) end -= 1;
	return bytes[end - 1] === 0x3b ? undefined : "truncated GIF (missing trailer)";
}

function validateWebp(bytes: Uint8Array): string | undefined {
	if (bytes.length < 20) return "truncated WebP";
	if (asciiAt(bytes, 0, 4) !== "RIFF" || asciiAt(bytes, 8, 4) !== "WEBP") return "invalid WebP header";
	const riffSize = readU32LE(bytes, 4);
	if (riffSize < 12 || bytes.length < 8 + riffSize) return "truncated WebP container";
	const chunkType = asciiAt(bytes, 12, 4);
	if (chunkType !== "VP8 " && chunkType !== "VP8L" && chunkType !== "VP8X") return "invalid WebP chunk";
	const chunkSize = readU32LE(bytes, 16);
	if (20 + chunkSize > bytes.length) return "truncated WebP chunk";
	return undefined;
}

export function validateEncodedImageBytes(bytes: Uint8Array, mimeType: string): string | undefined {
	switch (mimeType) {
		case "image/png":
			return validatePng(bytes);
		case "image/jpeg":
			return validateJpeg(bytes);
		case "image/gif":
			return validateGif(bytes);
		case "image/webp":
			return validateWebp(bytes);
		default:
			return undefined;
	}
}
