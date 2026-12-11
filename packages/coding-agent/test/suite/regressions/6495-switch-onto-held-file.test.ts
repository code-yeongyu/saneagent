/**
 * senpi#6495: `switch_session` onto a session file another handle of the same host holds open is refused before
 * anything is replaced, so the host never runs two handles over one transcript and no `session_released` is
 * written into a file a live handle still holds. A target no handle holds still switches.
 */
import { dirname } from "node:path";
import { describe, expect, it } from "vitest";
import type { RpcCommand } from "../../../src/modes/rpc/rpc-types.ts";
import { gatewayFixture } from "../rpc-release-gateway-fixture.ts";
import { startReleaseHost } from "../rpc-release-host-support.ts";
import { replaceInSameFolder, sealedTranscripts, storedRecord } from "../rpc-replacement-follow-support.ts";

type Wire = Record<string, unknown>;
const send = (command: Wire): RpcCommand & { id: string } => command as unknown as RpcCommand & { id: string };

describe("switch_session onto a file another handle of this host holds (senpi#6495)", () => {
	it("is refused with session_path_in_use and leaves both handles on their own sessions", async () => {
		await using host = await startReleaseHost(gatewayFixture().extension);
		const a = await host.open("held-a");
		const b = await host.open("held-b");
		const stateOf = async (handle: string) =>
			(await host.send(send({ type: "get_state", id: `state-${handle}`, sessionId: handle }))).data as Wire;
		const beforeA = await stateOf(a.sessionId);
		const beforeB = await stateOf(b.sessionId);

		const answer = await host.send(
			send({ type: "switch_session", id: "switch-onto-held", sessionId: b.sessionId, sessionPath: a.sessionPath }),
		);

		expect(answer).toMatchObject({
			success: false,
			error: "session_path_in_use",
			errorCode: "session_path_in_use",
			errorData: { reason: "held_by_another_handle" },
		});
		const afterA = await stateOf(a.sessionId);
		const afterB = await stateOf(b.sessionId);
		expect({ file: afterA.sessionFile, id: afterA.sessionId }).toEqual({
			file: beforeA.sessionFile,
			id: beforeA.sessionId,
		});
		expect({ file: afterB.sessionFile, id: afterB.sessionId }).toEqual({
			file: beforeB.sessionFile,
			id: beforeB.sessionId,
		});
		expect(storedRecord(host, a.sessionId).sessionPath).toBe(a.sessionPath);
		expect(storedRecord(host, b.sessionId).sessionPath).toBe(b.sessionPath);
		expect(sealedTranscripts(dirname(a.sessionPath))).toEqual([]);
	});

	it("still switches onto a file no handle holds", async () => {
		await using host = await startReleaseHost(gatewayFixture().extension);

		const { handle, next } = await replaceInSameFolder(host, "switch_session");

		expect(storedRecord(host, handle)).toEqual({ sessionPath: next.sessionFile, durableSessionId: next.sessionId });
	});
});
