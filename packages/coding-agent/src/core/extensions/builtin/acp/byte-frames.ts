export const MAX_VIBE_STDOUT_FRAME_BYTES = 8 * 1024 * 1024;

interface FrameSink {
	readonly active: () => boolean;
	readonly line: (line: string) => void;
	readonly fault: (cause: "wire_corrupt" | "raw_frame_limit") => void;
}

/** One bounded byte reader; a damaged record is never decoded or resynchronized within the line. */
export class AcpByteFrames {
	readonly #sink: FrameSink;
	readonly #buffer: Uint8Array;
	readonly #decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
	#length = 0;
	#continuations = 0;
	#lower = 0x80;
	#upper = 0xbf;
	#damaged = false;

	constructor(sink: FrameSink, limit = MAX_VIBE_STDOUT_FRAME_BYTES) {
		this.#sink = sink;
		this.#buffer = new Uint8Array(limit);
	}

	push(bytes: Uint8Array): void {
		for (const byte of bytes) {
			if (!this.#sink.active()) return;
			if (byte === 0x0a) {
				if (!this.#damaged && this.#continuations !== 0) this.#sink.fault("wire_corrupt");
				else if (!this.#damaged) {
					const end = this.#buffer[this.#length - 1] === 0x0d ? this.#length - 1 : this.#length;
					this.#sink.line(this.#decoder.decode(this.#buffer.subarray(0, end)));
				}
				this.#length = 0;
				this.#continuations = 0;
				this.#lower = 0x80;
				this.#upper = 0xbf;
				this.#damaged = false;
				continue;
			}
			if (this.#length === this.#buffer.length) {
				this.#sink.fault("raw_frame_limit");
				return;
			}
			if (!this.#damaged && !this.#validate(byte)) {
				this.#damaged = true;
				this.#sink.fault("wire_corrupt");
			}
			if (!this.#damaged) this.#buffer[this.#length] = byte;
			this.#length++;
		}
	}

	finish(): void {
		if (this.#sink.active() && this.#length > 0 && !this.#damaged) this.#sink.fault("wire_corrupt");
	}

	#validate(byte: number): boolean {
		if (this.#continuations > 0) {
			if (byte < this.#lower || byte > this.#upper) return false;
			this.#continuations--;
			this.#lower = 0x80;
			this.#upper = 0xbf;
		} else if (byte >= 0xc2 && byte <= 0xdf) {
			this.#continuations = 1;
		} else if (byte >= 0xe0 && byte <= 0xef) {
			this.#continuations = 2;
			if (byte === 0xe0) this.#lower = 0xa0;
			if (byte === 0xed) this.#upper = 0x9f;
		} else if (byte >= 0xf0 && byte <= 0xf4) {
			this.#continuations = 3;
			if (byte === 0xf0) this.#lower = 0x90;
			if (byte === 0xf4) this.#upper = 0x8f;
		} else if (byte >= 0x80) return false;
		return true;
	}
}
