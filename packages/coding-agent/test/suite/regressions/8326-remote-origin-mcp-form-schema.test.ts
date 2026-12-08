// senpi#8326: the private MCP presenter records (`handleMcpForm`) of a connection that declared a `remoteOrigin` are
// checked against their schema before the handler runs, like every other record of that connection (senpi#4324). A
// schema-invalid or unknown one gets the typed `remote_record_invalid` refusal and never reaches the presenter
// authority or the sealed secret route; a valid one still does. A delegated connection keeps senpi#5632, pinned in
// `rpc-delegated-connection.test.ts`.
import { afterEach, expect, it, vi } from "vitest";
import type { SecretInputPresentations } from "../../../src/modes/rpc/secret-input-presentations.ts";
import { type Frame, presenterHost, runCleanups, SESSION } from "../rpc-presenter-routing-harness.ts";

afterEach(runCleanups);

const SIG = "a".repeat(128);
const FORM = {
	sessionId: SESSION,
	bindingEpoch: "binding-epoch",
	attachmentEpoch: "attachment-epoch",
	grantId: "grant-8326",
	dialogId: "dialog-8326",
	dialogToken: "dialog-token",
	formRevision: "revision-8326",
};

async function remotePresenter() {
	const host = await presenterHost();
	const authority = host.writer.enableMcpPresenters();
	await host.connect("remote", "remote", []);
	const secrets = Reflect.get(host.writer, "secretPresentations") as SecretInputPresentations;
	const handler = {
		form: vi.spyOn(authority, "receive"),
		context: vi.spyOn(authority, "connectionContext"),
		secret: vi.spyOn(secrets, "answerSealed"),
	};
	const send = async (record: Frame): Promise<Frame[]> => {
		await host.handle("remote", record);
		return host.received("remote").then((frames) => frames.splice(0));
	};
	return { send, handler };
}

it.each<[string, Frame]>([
	["a context with a non-string sessionId", { type: "mcp_presenter_context", id: "c", sessionId: 8326 }],
	["a context with an unknown field", { type: "mcp_presenter_context", id: "c", sessionId: SESSION, extra: 1 }],
	["a response with a non-string action", { type: "mcp_form_response", id: "r", ...FORM, action: 7 }],
	["a presented with an unknown field", { type: "mcp_form_presented", id: "p", ...FORM, extra: true }],
	["an invented mcp_form_ type", { type: "mcp_form_bind", id: "b", ...FORM }],
	[
		"a secret answer of an unknown version",
		{ type: "mcp_presenter_secret_answer", id: "s", v: 2, grantId: "g", uiRequestId: "u", answerId: "a" },
	],
])("refuses a remote-origin connection's %s before the handler runs", async (_name, record) => {
	const { send, handler } = await remotePresenter();
	const frames = await send(record);
	expect(frames).toEqual([
		expect.objectContaining({
			type: "response",
			id: record.id,
			command: record.type,
			success: false,
			errorCode: "remote_record_invalid",
		}),
	]);
	expect(handler.form).not.toHaveBeenCalled();
	expect(handler.context).not.toHaveBeenCalled();
	expect(handler.secret).not.toHaveBeenCalled();
});

it("still hands a remote-origin connection's valid presenter records to the handler", async () => {
	const { send, handler } = await remotePresenter();
	expect(await send({ type: "mcp_presenter_context", id: "c", sessionId: SESSION, discover: true })).toEqual([
		{ type: "mcp_form_reply", id: "c", error: "presenter_not_authorized" },
	]);
	expect(handler.context).toHaveBeenCalledOnce();
	expect(await send({ type: "mcp_form_response", id: "r", ...FORM, action: "decline" })).toEqual([
		{ type: "mcp_form_reply", id: "r", error: "presenter_not_authorized" },
	]);
	expect(await send({ type: "mcp_form_sync", id: "y", ...FORM })).toEqual([
		{ type: "mcp_form_reply", id: "y", error: "presenter_not_authorized" },
	]);
	expect(handler.form).toHaveBeenCalledTimes(2);
	const cancel = {
		type: "mcp_presenter_secret_answer",
		id: "s",
		v: 1,
		grantId: "grant-8326",
		uiRequestId: "ui-8326",
		answerId: "answer-8326",
		cancelled: true,
		sig: SIG,
	};
	await send(cancel);
	expect(handler.secret).toHaveBeenCalledOnce();
});
