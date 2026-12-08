// senpi#4324: a connection that declared a `remoteOrigin` speaks for another device, not the local interactive user,
// so every record it sends afterwards must match its inbound schema (`validateRpcInboundRecord`, senpi#4957). A record
// with no schema, or one its schema refuses, is answered with the typed `remote_record_invalid` refusal and never
// dispatched. A local connection is unchanged, and so is a delegated one: senpi#5632 runs a delegated connection's
// schema-invalid record exactly as a local connection does (`rpc-delegated-connection.test.ts` pins that).
import { expect, it } from "vitest";
import { dataOf, statusHost } from "../rpc-session-status-support.ts";
import { drainRig, expectAdmitting } from "./6819-conditional-drain-support.ts";

const ORIGIN = { deviceId: "device-4324" };

async function prepared() {
	const rig = await statusHost();
	const local = rig.client("local");
	const remote = rig.client("remote");
	const opened = dataOf(await local.request({ type: "open_session", cwd: rig.cwd, retain_on_disconnect: true }));
	expect(await remote.request({ type: "set_client_info", width: 80, remoteOrigin: ORIGIN })).toMatchObject({
		success: true,
	});
	return { rig, local, remote, sessionId: String(opened.sessionId) };
}

it("refuses a remote-origin connection's schema-invalid and unknown records with a typed error", async () => {
	const { rig, remote, sessionId } = await prepared();
	await using _rig = rig;
	expect(await remote.request({ type: "prompt", sessionId })).toMatchObject({
		type: "response",
		command: "prompt",
		success: false,
		errorCode: "remote_record_invalid",
		error: expect.stringMatching(/^remote_record_invalid: prompt: does not match its schema/),
	});
	expect(await remote.request({ type: "x4324_not_a_method" })).toMatchObject({
		command: "x4324_not_a_method",
		success: false,
		errorCode: "remote_record_invalid",
	});
});

it("still runs a remote-origin connection's valid records", async () => {
	const { rig, remote, sessionId } = await prepared();
	await using _rig = rig;
	expect(await remote.request({ type: "get_state", sessionId })).toMatchObject({ success: true });
});

// The host core's own intercepts run a schema-covered record too: `drain_if_idle` is checked before the drain runs.
it("refuses a remote-origin connection's schema-invalid drain_if_idle and leaves the host admitting", async () => {
	await using rig = await drainRig();
	await rig.detach();
	const remote = await rig.proven();
	expect(await remote.send({ type: "set_client_info", width: 80, remoteOrigin: ORIGIN })).toMatchObject({
		success: true,
	});
	expect(await remote.send({ ...rig.command, admissionId: 123 })).toMatchObject({
		command: "drain_if_idle",
		success: false,
		errorCode: "remote_record_invalid",
	});
	await expectAdmitting(rig);
});

// `begin_handover` has no inbound schema: it stays the handover gate's own control record on any connection.
it("still hands a remote-origin connection's begin_handover to the handover gate", async () => {
	await using rig = await drainRig();
	const remote = await rig.proven();
	expect(await remote.send({ type: "set_client_info", width: 80, remoteOrigin: ORIGIN })).toMatchObject({
		success: true,
	});
	const answer = await remote.send({ type: "begin_handover" });
	expect(answer).toMatchObject({ command: "begin_handover" });
	expect(answer).not.toMatchObject({ errorCode: "remote_record_invalid" });
});

it("leaves a local connection's schema-invalid record to the local path", async () => {
	const { rig, local, sessionId } = await prepared();
	await using _rig = rig;
	expect(await local.request({ type: "prompt", sessionId })).not.toMatchObject({ errorCode: "remote_record_invalid" });
});
