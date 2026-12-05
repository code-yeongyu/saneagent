import { createWriteStream, mkdirSync, type WriteStream } from "node:fs";
import { appendFile, truncate } from "node:fs/promises";
import { dirname } from "node:path";
import { TailBuffer, truncateHeadBytes } from "./streaming-output-buffer.ts";

const DEFAULT_ARTIFACT_MAX_BYTES = 16 * 1024 * 1024;
const DEFAULT_ARTIFACT_HEAD_BYTES = 3 * 1024 * 1024;
const ARTIFACT_MARKER_RESERVE_BYTES = 512;

export interface BoundedArtifactWriterOptions {
	readonly path: string;
	readonly maxBytes?: number;
	readonly headBytes?: number;
}

export class BoundedArtifactWriter {
	readonly #path: string;
	readonly #maxBytes: number;
	readonly #headLimit: number;
	readonly #tailLimit: number;
	readonly #stream: WriteStream;
	#fileError: Error | undefined;
	#totalBytes = 0;
	#headBytes = 0;
	#headFull: boolean;
	#diskBytes = 0;
	#overflowed = false;
	#tail: TailBuffer | undefined;

	constructor(options: BoundedArtifactWriterOptions) {
		this.#path = options.path;
		this.#maxBytes = Math.max(1024, Math.floor(options.maxBytes ?? DEFAULT_ARTIFACT_MAX_BYTES));
		this.#headLimit = Math.min(
			Math.max(0, Math.floor(options.headBytes ?? DEFAULT_ARTIFACT_HEAD_BYTES)),
			Math.max(0, this.#maxBytes - ARTIFACT_MARKER_RESERVE_BYTES),
		);
		this.#headFull = this.#headLimit === 0;
		this.#tailLimit = Math.max(0, this.#maxBytes - this.#headLimit - ARTIFACT_MARKER_RESERVE_BYTES);
		mkdirSync(dirname(this.#path), { recursive: true });
		const stream = createWriteStream(this.#path, { encoding: "utf8" });
		stream.on("error", (error) => {
			this.#fileError = error;
		});
		this.#stream = stream;
	}

	write(chunk: string): void {
		if (chunk.length === 0) return;
		const chunkBytes = Buffer.byteLength(chunk, "utf8");
		let remainder = chunk;
		if (!this.#headFull) {
			const headSlice = truncateHeadBytes(chunk, this.#headLimit - this.#headBytes);
			this.#headBytes += headSlice.bytes;
			remainder = chunk.slice(headSlice.text.length);
			if (headSlice.text.length < chunk.length || this.#headBytes >= this.#headLimit) {
				this.#headFull = true;
			}
		}
		this.#totalBytes += chunkBytes;
		if (this.#headFull && remainder.length > 0) {
			this.#tail ??= new TailBuffer(this.#tailLimit);
			this.#tail.append(remainder);
		}
		if (this.#overflowed) return;
		if (this.#diskBytes + chunkBytes <= this.#maxBytes) {
			this.#stream.write(chunk);
			this.#diskBytes += chunkBytes;
			return;
		}
		const remainingDisk = this.#maxBytes - this.#diskBytes;
		if (remainingDisk > 0) {
			const headRoom = truncateHeadBytes(chunk, remainingDisk);
			if (headRoom.text.length > 0) {
				this.#stream.write(headRoom.text);
				this.#diskBytes += headRoom.bytes;
			}
		}
		this.#overflowed = true;
	}

	async close(): Promise<void> {
		if (this.#fileError !== undefined) throw this.#fileError;
		await new Promise<void>((resolve, reject) => {
			const onError = (error: Error) => {
				this.#stream.off("finish", onFinish);
				reject(error);
			};
			const onFinish = () => {
				this.#stream.off("error", onError);
				resolve();
			};
			this.#stream.once("error", onError);
			this.#stream.once("finish", onFinish);
			this.#stream.end();
		});
		if (!this.#overflowed) {
			this.#tail = undefined;
			return;
		}
		const tailText = this.#tail?.text() ?? "";
		this.#tail = undefined;
		const tailBytes = Buffer.byteLength(tailText, "utf8");
		const omittedBytes = Math.max(0, this.#totalBytes - this.#headBytes - tailBytes);
		const marker = `\n[... ${omittedBytes} bytes omitted from artifact (kept ${this.#headBytes}B head + ${tailBytes}B tail of ${this.#totalBytes}B total) ...]\n`;
		await truncate(this.#path, this.#headBytes);
		await appendFile(this.#path, `${marker}${tailText}`, "utf8");
	}
}
