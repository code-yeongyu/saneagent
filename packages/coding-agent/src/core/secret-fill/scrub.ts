/** What a scrubbed secret reads as in every output of the session. */
export const FILLED_SECRET_MASK = "[secret]";
/** A shorter value would blank unrelated text; the browser library masks its own reads of the filled field instead. */
export const FILLED_SECRET_MIN_LENGTH = 4;

function encodings(value: string): string[] {
	const bytes = Buffer.from(value, "utf8");
	const base64 = bytes.toString("base64");
	const hex = bytes.toString("hex");
	return [
		value,
		JSON.stringify(value).slice(1, -1),
		encodeURIComponent(value),
		new URLSearchParams([["", value]]).toString().slice(1),
		base64,
		base64.replace(/=+$/, ""),
		bytes.toString("base64url"),
		hex,
		hex.toUpperCase(),
	];
}

function isPlainContainer(value: object): boolean {
	if (Array.isArray(value)) return true;
	const prototype = Object.getPrototypeOf(value);
	return prototype === Object.prototype || prototype === null;
}

/**
 * The session's resolved secrets (senpi#7945). Append-only for the session's lifetime: a value once handed to a
 * browser field stays masked in every later output, raw or in a common encoding (JSON, URL, base64, hex).
 */
export class FilledSecretScrub {
	readonly #values = new Set<string>();
	#forms: readonly string[] = [];

	get active(): boolean {
		return this.#values.size > 0;
	}

	add(value: string): void {
		if (value.length < FILLED_SECRET_MIN_LENGTH || this.#values.has(value)) return;
		this.#values.add(value);
		this.#forms = [...new Set([...this.#values].flatMap(encodings))]
			.filter((form) => form.length >= FILLED_SECRET_MIN_LENGTH)
			.sort((left, right) => right.length - left.length);
	}

	text(text: string): string {
		let scrubbed = text;
		for (const form of this.#forms) {
			if (scrubbed.includes(form)) scrubbed = scrubbed.split(form).join(FILLED_SECRET_MASK);
		}
		return scrubbed;
	}

	/**
	 * Rewrites every string in a plain JSON-shaped graph in place, so the object agent state keeps, the transcript
	 * persists and every listener reads is the scrubbed one. Image blocks keep their bytes; class instances are left
	 * alone (they are not part of a message or a tool result's JSON).
	 */
	inPlace(root: unknown): void {
		if (!this.active || typeof root !== "object" || root === null) return;
		const seen = new WeakSet<object>();
		const pending: object[] = [root];
		for (let node = pending.pop(); node !== undefined; node = pending.pop()) {
			if (seen.has(node) || !isPlainContainer(node) || Reflect.get(node, "type") === "image") continue;
			seen.add(node);
			for (const key of Object.keys(node)) {
				const child: unknown = Reflect.get(node, key);
				if (typeof child === "string") {
					const scrubbed = this.text(child);
					if (scrubbed !== child) Reflect.set(node, key, scrubbed);
				} else if (typeof child === "object" && child !== null) {
					pending.push(child);
				}
			}
		}
	}
}
