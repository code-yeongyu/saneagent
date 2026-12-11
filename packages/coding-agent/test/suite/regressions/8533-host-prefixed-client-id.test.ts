import { describe, expect, it } from "vitest";
import { rpcCommandPayloadError } from "../../../src/modes/rpc/rpc-input-validation.ts";

describe("senpi#8533: a client id under the host-minted prefix", () => {
	it.each(["prompt", "steer", "follow_up"])("is refused on %s", (type) => {
		expect(rpcCommandPayloadError({ type, message: "hi", clientMessageId: "host:s1:abc" })).toBe(
			'clientMessageId must not start with "host:", which is reserved for host-minted ids.',
		);
	});

	it("leaves other client ids admitted", () => {
		expect(rpcCommandPayloadError({ type: "prompt", message: "hi", clientMessageId: "hostile:1" })).toBeUndefined();
	});
});
