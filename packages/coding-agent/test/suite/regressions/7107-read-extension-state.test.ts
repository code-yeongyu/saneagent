// senpi#7107: a status client reads an extension's state through `read_extension_state` without attaching to,
// resuming, reopening or touching the idle clock of any session, and reaches only handlers registered as observable.
import { join } from "node:path";
import { expect, it } from "vitest";
import { contextHost, responseData } from "../rpc-session-context-support.ts";

const extension = `export default function (pi) {
	pi.rpc.handle("probe.device", (_data, context) => ({ hasContext: context !== undefined, label: pi.sessionContext?.label }), { observe: "device" });
	pi.rpc.handle("probe.session", (_data, context) => ({ hasContext: context !== undefined, label: pi.sessionContext?.label }), { observe: "session" });
	pi.rpc.handle("probe.write", (_data, context) => ({ hasContext: context !== undefined }));
}`;

type Host = Awaited<ReturnType<typeof contextHost>>;

async function openLabelled(host: Host, label: string): Promise<string> {
	const opened = await host.open("owner", { sessionPath: join(host.scratch, `${label}.jsonl`), context: { label } });
	return String(opened.sessionId);
}

function read(host: Host, name: string, sessionId?: string) {
	return host.send("observer", {
		type: "read_extension_state",
		name,
		observe: true,
		...(sessionId === undefined ? {} : { sessionId }),
	});
}

it("answers a device-scoped read from a loaded session without attaching, emitting events or refreshing its idle clock", async () => {
	await using host = await contextHost({ extension });
	const sessionId = await openLabelled(host, "a");
	host.clock.now += 5_000;

	const answer = responseData(await read(host, "probe.device"));

	expect(answer).toEqual({ hasContext: false, label: "a" });
	const [row] = await host.list("owner");
	expect(row?.sessionId).toBe(sessionId);
	const listed = await host.send("owner", { type: "list_sessions" });
	const session = (responseData(listed).sessions as Array<{ attachments: number; idleMs: number }>)[0];
	expect(session?.attachments).toBe(1);
	expect(session?.idleMs).toBe(5_000);
	expect(host.inbox("observer").filter((record) => record.type !== "response")).toEqual([]);
}, 120_000);

it("without a session name, the oldest loaded session answers", async () => {
	await using host = await contextHost({ extension });
	await openLabelled(host, "first");
	await openLabelled(host, "second");

	expect(responseData(await read(host, "probe.device")).label).toBe("first");
	expect(responseData(await read(host, "probe.device")).label).toBe("first");
}, 120_000);

it("a session-scoped handler refuses a read that names no session and answers the session it names", async () => {
	await using host = await contextHost({ extension });
	await openLabelled(host, "first");
	const second = await openLabelled(host, "second");

	const unnamed = await read(host, "probe.session");
	expect(unnamed).toMatchObject({ success: false, errorCode: "ambiguous_observable_request" });
	expect(responseData(await read(host, "probe.session", second))).toEqual({ hasContext: false, label: "second" });
}, 120_000);

it("a handler not registered as observable is refused exactly like an unknown name", async () => {
	await using host = await contextHost({ extension });
	const sessionId = await openLabelled(host, "a");

	const write = await read(host, "probe.write", sessionId);
	const missing = await read(host, "probe.missing", sessionId);

	expect(write).toMatchObject({ success: false, errorCode: "unknown_observable_request" });
	expect(missing).toMatchObject({ success: false, errorCode: "unknown_observable_request" });
}, 120_000);

it("the handler gets no request context even when the caller is the session's own attached owner", async () => {
	await using host = await contextHost({ extension });
	const sessionId = await openLabelled(host, "a");

	const asRequest = await host.send("owner", { type: "extension_request", sessionId, name: "probe.device" });
	const asRead = await host.send("owner", {
		type: "read_extension_state",
		sessionId,
		name: "probe.device",
		observe: true,
	});

	expect(responseData(asRequest).hasContext).toBe(true);
	expect(responseData(asRead).hasContext).toBe(false);
}, 120_000);

it("with nothing loaded, or a session the host has closed, it answers extension_runtime_unavailable and loads nothing", async () => {
	await using host = await contextHost({ extension });

	expect(await read(host, "probe.device")).toMatchObject({ success: false, error: "extension_runtime_unavailable" });

	const sessionId = await openLabelled(host, "a");
	expect((await host.send("owner", { type: "close_session", sessionId }))?.success).toBe(true);
	expect(await read(host, "probe.device", sessionId)).toMatchObject({
		success: false,
		error: "extension_runtime_unavailable",
	});
	expect(await host.list("owner")).toEqual([]);
}, 120_000);
