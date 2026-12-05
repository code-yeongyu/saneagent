/** What a scrubbed secret reads as in every output of the session. */
export const FILLED_SECRET_MASK = "[secret]";
/** A shorter value would blank unrelated text; the browser library masks its own reads of the filled field instead. */
const FILLED_SECRET_MIN_LENGTH = 4;
/** What the record carries in place of arguments the scrub could not copy. */
export const UNCLONEABLE_ARGS_PLACEHOLDER = "[secret-scrub: uncloneable args]";

/** Thrown when a graph holding a filled secret cannot be rewritten (a frozen or non-writable node): the output must not leave. */
export class FilledSecretScrubError extends Error {
	readonly name = "FilledSecretScrubError";
	constructor() {
		super("A filled secret could not be masked in a read-only value; the output was withheld.");
	}
}

function uriComponent(value: string): string | undefined {
	try {
		return encodeURIComponent(value);
	} catch {
		// A lone surrogate has no URI form, so no URI-encoded copy of it can exist to mask.
		return undefined;
	}
}

function encodings(value: string): string[] {
	const bytes = Buffer.from(value, "utf8");
	const base64 = bytes.toString("base64");
	const hex = bytes.toString("hex");
	const forms = [
		value,
		JSON.stringify(value).slice(1, -1),
		uriComponent(value),
		new URLSearchParams([["", value]]).toString().slice(1),
		base64,
		base64.replace(/=+$/, ""),
		bytes.toString("base64url"),
		hex,
		hex.toUpperCase(),
	];
	return forms.filter((form): form is string => form !== undefined);
}

function escapeRegExp(text: string): string {
	return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function isByteBuffer(value: object): boolean {
	return ArrayBuffer.isView(value) || value instanceof ArrayBuffer || value instanceof SharedArrayBuffer;
}

/** An image block's bytes are pixels, not text: masking them would corrupt the image without hiding anything. */
function isImageBytes(node: object, key: string): boolean {
	return key === "data" && Reflect.get(node, "type") === "image" && typeof Reflect.get(node, "mimeType") === "string";
}

/**
 * The session's resolved secrets (senpi#7945). Append-only for the session's lifetime: a value once handed to a
 * browser field stays masked in every later output, raw or in a common encoding (JSON, URL, base64, hex).
 */
export class FilledSecretScrub {
	readonly #values = new Set<string>();
	#pattern: RegExp | undefined;

	get active(): boolean {
		return this.#values.size > 0;
	}

	add(value: string): void {
		if (value.length < FILLED_SECRET_MIN_LENGTH || this.#values.has(value)) return;
		// Build every form before recording the value, so a failure can never leave a value recorded without its forms.
		const forms = [...new Set([...this.#values, value].flatMap(encodings))]
			.filter((form) => form.length >= FILLED_SECRET_MIN_LENGTH)
			.sort((left, right) => right.length - left.length);
		// The mask leads the alternation, so text scrubbed earlier keeps its masks whole on a later pass.
		const pattern = new RegExp([FILLED_SECRET_MASK, ...forms].map(escapeRegExp).join("|"), "g");
		this.#values.add(value);
		this.#pattern = pattern;
	}

	/** One left-to-right pass, longest form first; idempotent, since an existing mask matches as itself. */
	text(text: string): string {
		return this.#pattern ? text.replace(this.#pattern, FILLED_SECRET_MASK) : text;
	}

	/**
	 * A scrubbed copy, for values the session records but does not own (a tool call's arguments): the original is
	 * untouched. A value that cannot be copied (it holds a function, a signal or a private-field class) is withheld
	 * from the record as {@link UNCLONEABLE_ARGS_PLACEHOLDER}, never passed on raw.
	 */
	masked(value: unknown): unknown {
		if (!this.active || typeof value !== "object" || value === null) return value;
		let copy: unknown;
		try {
			copy = structuredClone(value);
		} catch {
			return UNCLONEABLE_ARGS_PLACEHOLDER;
		}
		this.inPlace(copy);
		return copy;
	}

	/**
	 * Rewrites every string key and string value in a graph in place, so the object agent state keeps, the transcript
	 * persists and every listener reads is the scrubbed one. Only an image block's `data` bytes are left as they are.
	 * A node that cannot be rewritten throws {@link FilledSecretScrubError} instead of letting the value through.
	 */
	inPlace(root: unknown): void {
		if (!this.active || typeof root !== "object" || root === null) return;
		const seen = new WeakSet<object>();
		const pending: object[] = [root];
		for (let node = pending.pop(); node !== undefined; node = pending.pop()) {
			if (seen.has(node) || isByteBuffer(node)) continue;
			seen.add(node);
			for (const key of Object.keys(node)) {
				const child: unknown = Reflect.get(node, key);
				let target = key;
				const scrubbedKey = this.text(key);
				if (scrubbedKey !== key) {
					if (
						!Reflect.defineProperty(node, scrubbedKey, {
							value: child,
							writable: true,
							enumerable: true,
							configurable: true,
						}) ||
						!Reflect.deleteProperty(node, key)
					) {
						throw new FilledSecretScrubError();
					}
					target = scrubbedKey;
				}
				if (typeof child === "string") {
					if (isImageBytes(node, key)) continue;
					const scrubbed = this.text(child);
					if (scrubbed !== child && !Reflect.set(node, target, scrubbed)) throw new FilledSecretScrubError();
				} else if (typeof child === "object" && child !== null) {
					pending.push(child);
				}
			}
		}
	}
}
