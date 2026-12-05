import { createHash } from "node:crypto";

/**
 * A fixed-size digest of a JSON-serializable value, for state that is kept only to tell whether the value changed.
 * Keeping the serialized value itself costs its whole size for as long as the comparison is wanted: tens of
 * kilobytes per session on a shared host (senpi#7770).
 */
export function contentDigest(value: object): string {
	return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}
