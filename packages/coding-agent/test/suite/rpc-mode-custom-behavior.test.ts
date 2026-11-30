import { describe, expect, it } from "vitest";
import { buildCustomUnsupportedRequest, CUSTOM_UNSUPPORTED_CAPABILITY } from "../../src/modes/rpc/custom-capability.ts";

// Characterization coverage for the capability-gated RPC ctx.ui.custom behavior.
// Default clients receive no wire request; clients that advertise the capability
// receive one additive custom_unsupported extension UI request.

describe("rpc-mode ctx.ui.custom characterization", () => {
	it("behavior (unflagged): the gate yields no request — byte-identical default", () => {
		// A default client sends no capabilities: the gate returns undefined, so the
		// handler emits NOTHING and custom() resolves to undefined.
		expect(buildCustomUnsupportedRequest(undefined, "ext")).toBeUndefined();
		expect(buildCustomUnsupportedRequest([], "ext")).toBeUndefined();
	});

	it("behavior (flagged): the gate yields exactly one additive custom_unsupported request", () => {
		const request = buildCustomUnsupportedRequest([CUSTOM_UNSUPPORTED_CAPABILITY], "third-party-ext");
		expect(request).toMatchObject({
			type: "extension_ui_request",
			method: "custom_unsupported",
			extensionName: "third-party-ext",
		});
	});
});
