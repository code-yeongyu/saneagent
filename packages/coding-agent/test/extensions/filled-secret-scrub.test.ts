import { describe, expect, it } from "vitest";
import {
	FILLED_SECRET_MASK,
	FilledSecretScrub,
	FilledSecretScrubError,
	UNCLONEABLE_ARGS_PLACEHOLDER,
} from "../../src/core/secret-fill/scrub.ts";

// senpi#7945 security contract: once a filled value joins the session scrub, no string in an output graph carries it
// in any encoding the scrub knows, and a graph it cannot rewrite is refused rather than passed through.

// Its nine encodings are pairwise distinct, so each one is asserted on its own.
const VALUE = 'a b"~?>';
const BYTES = Buffer.from(VALUE);
const FORMS = {
	raw: VALUE,
	json: JSON.stringify(VALUE).slice(1, -1),
	uri: encodeURIComponent(VALUE),
	form: new URLSearchParams([["", VALUE]]).toString().slice(1),
	base64: BYTES.toString("base64"),
	base64Unpadded: BYTES.toString("base64").replace(/=+$/, ""),
	base64url: BYTES.toString("base64url"),
	hex: BYTES.toString("hex"),
	hexUpper: BYTES.toString("hex").toUpperCase(),
};

function scrubOf(...values: string[]): FilledSecretScrub {
	const scrub = new FilledSecretScrub();
	for (const value of values) scrub.add(value);
	return scrub;
}

describe("FilledSecretScrub (senpi#7945)", () => {
	it.each(Object.entries(FORMS))("masks the %s form", (_name, form) => {
		expect(new Set(Object.values(FORMS)).size).toBe(Object.keys(FORMS).length);
		expect(scrubOf(VALUE).text(`<${form}>`)).toBe(`<${FILLED_SECRET_MASK}>`);
	});

	it("leaves values shorter than 4 characters alone", () => {
		expect(scrubOf("123").text("pin 123")).toBe("pin 123");
	});

	it("never rescans its own mask, so a value inside [secret] does not nest it", () => {
		const scrub = scrubOf("secret");
		const once = scrub.text("the secret is out");
		expect(once).toBe(`the ${FILLED_SECRET_MASK} is out`);
		expect(scrub.text(once)).toBe(once);
	});

	it("records a value with a lone surrogate without throwing, and masks it", () => {
		const value = "ab\uD800cd";
		const scrub = scrubOf(value);
		expect(scrub.active).toBe(true);
		expect(scrub.text(`x ${value} x`)).toBe(`x ${FILLED_SECRET_MASK} x`);
	});

	it("rewrites object keys that carry the value, keeping their values", () => {
		const graph: Record<string, unknown> = { [`k-${VALUE}`]: { inner: VALUE } };
		scrubOf(VALUE).inPlace(graph);
		expect(graph).toEqual({ [`k-${FILLED_SECRET_MASK}`]: { inner: FILLED_SECRET_MASK } });
	});

	it("descends into class instances (tool result details)", () => {
		class Details {
			readonly nested = { echoed: VALUE };
			echoed = VALUE;
		}
		const details = new Details();
		scrubOf(VALUE).inPlace({ details });
		expect(details.echoed).toBe(FILLED_SECRET_MASK);
		expect(details.nested.echoed).toBe(FILLED_SECRET_MASK);
	});

	it("throws instead of passing through a frozen node that carries the value", () => {
		const scrub = scrubOf(VALUE);
		expect(() => scrub.inPlace({ content: Object.freeze({ text: VALUE }) })).toThrow(FilledSecretScrubError);
		expect(() => scrub.inPlace(Object.freeze({ [VALUE]: 1 }))).toThrow(FilledSecretScrubError);
		expect(() => scrub.inPlace(Object.freeze({ text: "clean" }))).not.toThrow();
	});

	it("keeps only an image block's bytes; other fields of the block and look-alike objects are masked", () => {
		const image = { type: "image", mimeType: "image/png", data: FORMS.base64, alt: VALUE };
		const lookAlike = { type: "image", data: VALUE };
		scrubOf(VALUE).inPlace({ content: [image, lookAlike] });
		expect(image).toEqual({ type: "image", mimeType: "image/png", data: FORMS.base64, alt: FILLED_SECRET_MASK });
		expect(lookAlike).toEqual({ type: "image", data: FILLED_SECRET_MASK });
	});

	it("masks a copy of arguments and leaves the caller's object untouched", () => {
		const args = { text: VALUE };
		expect(scrubOf(VALUE).masked(args)).toEqual({ text: FILLED_SECRET_MASK });
		expect(args).toEqual({ text: VALUE });
	});

	it.each([
		["a function", { text: VALUE, onDone: () => {} }],
		[
			"a class with private fields",
			{
				text: VALUE,
				holder: new (class {
					#held = VALUE;
					read = () => this.#held;
				})(),
			},
		],
	])("withholds arguments holding %s as a fixed placeholder, never the raw object", (_name, args) => {
		expect(scrubOf(VALUE).masked(args)).toBe(UNCLONEABLE_ARGS_PLACEHOLDER);
		expect(args.text).toBe(VALUE);
	});

	it("copies an AbortSignal argument as an empty object (structuredClone does not throw on it), still masked", () => {
		const args = { text: VALUE, signal: new AbortController().signal };
		expect(scrubOf(VALUE).masked(args)).toEqual({ text: FILLED_SECRET_MASK, signal: {} });
	});

	it("leaves byte buffers untouched", () => {
		const bytes = new Uint8Array(BYTES);
		scrubOf(VALUE).inPlace({ bytes });
		expect(Buffer.from(bytes).toString()).toBe(VALUE);
	});
});
