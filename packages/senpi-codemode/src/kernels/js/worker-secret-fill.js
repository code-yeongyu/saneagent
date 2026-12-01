// The JS kernel's end of fill by secret reference (senpi#7945). A browser library in the cell (omowright's
// fillSecret) finds the session's resolver on this realm under the symbol below and asks it for a reference with
// the origin the browser reports; the host resolves it, adds the value to the session scrub and answers. The value
// reaches only that library: every output of the session is scrubbed of it.
const SECRET_RESOLVER_HOOK = Symbol.for("omowright/secret-resolver/v1");
// Mirrors RESERVED_SECRET_FILL_TOOL in src/bridge/reserved.ts (this worker file cannot import TypeScript).
const RESERVED_SECRET_FILL_TOOL = "__secret_fill__";

export function installSecretResolverHook(callTool) {
	Object.defineProperty(globalThis, SECRET_RESOLVER_HOOK, {
		value: ({ ref, origin }) => callTool(RESERVED_SECRET_FILL_TOOL, { ref, origin }),
		writable: false,
		enumerable: false,
		configurable: true,
	});
}
