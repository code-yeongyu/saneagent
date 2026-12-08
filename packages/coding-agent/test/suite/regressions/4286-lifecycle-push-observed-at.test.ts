// senpi#4286: a typed client reads the wire-only `observedAt` off a live `session_lifecycle` push without a cast.
import { describe, expectTypeOf, it } from "vitest";
import type { RpcClientEvent } from "../../../src/index.ts";

describe("session_lifecycle push type", () => {
	it("carries the wire lifecycle with observedAt", () => {
		type LifecyclePush = Extract<RpcClientEvent, { type: "session_lifecycle" }>;
		expectTypeOf<LifecyclePush["lifecycle"]["observedAt"]>().toEqualTypeOf<string | undefined>();
	});
});
