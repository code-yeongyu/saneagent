import { describe, expect, it } from "vitest";
import { assertHostKeySlot, HOST_CHILD_KEY_FD, hostChildStdio } from "../../../src/modes/rpc/host-lifecycle-startup.ts";
import { preparePrivateFdSpawn } from "../../../src/private-fd-spawn.ts";

// senpi#4839 (#8202 review): a private-fd spawn places every forwarded descriptor at its own number, so a key slot a
// forwarded channel can use (the launch key and the CLI test channels sit at 5) lost the key pipe and the host died
// waiting for its key. The key slot is above every adoptable and startup slot, and an occupied one refuses the spawn.

function finalStdio(reportsStartup: boolean, forwarded: ReadonlyMap<string, number>): unknown[] {
	const { stdio } = hostChildStdio(false, reportsStartup, true);
	return preparePrivateFdSpawn({ stdio }, { final: true }, { kind: "entries", entries: forwarded }).options.stdio;
}

describe("host key slot (senpi#4839)", () => {
	it.each([false, true])(
		"keeps the key pipe when the private-fd table carries fd 5 (coordinated start: %s)",
		(reportsStartup) => {
			const stdio = finalStdio(reportsStartup, new Map([["channel", 5]]));
			expect(stdio[5]).toBe(5);
			expect(stdio[HOST_CHILD_KEY_FD]).toBe("pipe");
			expect(() => assertHostKeySlot(stdio, true)).not.toThrow();
		},
	);

	it("refuses the spawn with internal_key_unavailable when a forwarded descriptor occupies the key slot", () => {
		const stdio = finalStdio(false, new Map([["channel", HOST_CHILD_KEY_FD]]));
		expect(stdio[HOST_CHILD_KEY_FD]).toBe(HOST_CHILD_KEY_FD);
		expect(() => assertHostKeySlot(stdio, true)).toThrow(/^internal_key_unavailable/);
		expect(() => assertHostKeySlot(stdio, false)).not.toThrow();
	});

	it("fills every slot below the key pipe, so no pipe sits above an unfilled slot", () => {
		const { stdio, fillers } = hostChildStdio(false, false, true);
		for (let slot = 3; slot <= HOST_CHILD_KEY_FD; slot += 1) expect(stdio[slot]).toBe("pipe");
		expect(fillers).toEqual(Array.from({ length: HOST_CHILD_KEY_FD - 4 }, (_, index) => index + 4));
	});
});
