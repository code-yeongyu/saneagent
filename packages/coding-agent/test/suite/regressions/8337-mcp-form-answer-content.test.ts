// senpi#8337: a private MCP form answer (`mcp_form_response.content`) is bounded and checked against the
// `requestedSchema` of the form it answers before anything reaches the MCP server. A remote-origin connection's
// oversized or deeply nested answer is refused at the record boundary with `remote_record_invalid`, before the
// presenter handler runs. On the presenter authority both the remote host and the terminal share, an answer that
// violates the schema or the cap is refused with `invalid_form_response` and settles nothing; a valid one is
// forwarded unchanged.
import { afterEach, expect, it, vi } from "vitest";
import {
	MCP_FORM_CONTENT_MAX_BYTES,
	mcpFormContentWithinLimits,
} from "../../../src/core/extensions/builtin/mcp/modern/form-schema.ts";
import { markMcpFormPresented, type McpFormRequest } from "../../../src/core/mcp-form-types.ts";
import { registerLocalMcpPresenter } from "../../../src/modes/interactive/mcp-local-presenter.ts";
import { mrtrTui } from "../../mcp/fixtures/mrtr-presentation.ts";
import { type Frame, presenterHost, runCleanups, SESSION } from "../rpc-presenter-routing-harness.ts";

afterEach(runCleanups);

const OVERSIZED = "x".repeat(1024 * 1024 + 1);
function nested(depth: number): unknown {
	let value: unknown = "leaf";
	for (let level = 0; level < depth; level++) value = [value];
	return value;
}

const FORM = {
	sessionId: SESSION,
	bindingEpoch: "binding-epoch",
	attachmentEpoch: "attachment-epoch",
	grantId: "grant-8337",
	dialogId: "dialog-8337",
	dialogToken: "dialog-token",
	formRevision: "revision-8337",
};

async function remotePresenter() {
	const host = await presenterHost();
	const authority = host.writer.enableMcpPresenters();
	await host.connect("remote", "remote", []);
	const form = vi.spyOn(authority, "receive");
	const send = async (record: Frame): Promise<Frame[]> => {
		await host.handle("remote", record);
		return host.received("remote").then((frames) => frames.splice(0));
	};
	return { send, form };
}

it.each<[string, unknown]>([
	["an oversized", { value: OVERSIZED }],
	["a deeply nested", { value: nested(64) }],
])("refuses a remote-origin connection's %s answer before the presenter handler runs", async (_name, content) => {
	const { send, form } = await remotePresenter();
	const record = { type: "mcp_form_response", id: "r", ...FORM, action: "accept", content };
	expect(await send(record)).toEqual([
		expect.objectContaining({
			type: "response",
			id: "r",
			command: "mcp_form_response",
			success: false,
			errorCode: "remote_record_invalid",
			error: expect.stringMatching(/^remote_record_invalid: mcp_form_response: content exceeds/),
		}),
	]);
	expect(form).not.toHaveBeenCalled();
});

it("refuses an answer with more entries than the byte cap without reading any of them", () => {
	let reads = 0;
	const wide = new Proxy(new Array<number>(MCP_FORM_CONTENT_MAX_BYTES + 1).fill(0), {
		get(target, key, receiver) {
			if (typeof key === "string" && /^\d+$/.test(key)) reads++;
			return Reflect.get(target, key, receiver);
		},
	});
	expect(mcpFormContentWithinLimits({ value: wide })).toBe(false);
	expect(reads).toBe(0);
	expect(mcpFormContentWithinLimits({ value: new Array<number>(1024).fill(0) })).toBe(true);
});

it("hands a remote-origin connection's bounded answer to the handler, which owns the schema check", async () => {
	const { send, form } = await remotePresenter();
	expect(
		await send({ type: "mcp_form_response", id: "r", ...FORM, action: "accept", content: { value: "ok" } }),
	).toEqual([{ type: "mcp_form_reply", id: "r", error: "presenter_not_authorized" }]);
	expect(form).toHaveBeenCalledOnce();
});

it("the terminal's presenter authority refuses an answer off its schema or over the cap and forwards a valid one unchanged", async () => {
	// The terminal keeps its form open (rendered, unanswered) so a second presenter on its authority answers.
	const tui = mrtrTui(
		(_title, _choices, options) =>
			new Promise((resolve) => {
				markMcpFormPresented(options);
				options?.signal?.addEventListener("abort", () => resolve(undefined), { once: true });
			}),
	);
	const lifetime = new AbortController();
	const admission = vi.fn();
	try {
		const local = registerLocalMcpPresenter(tui.ui, SESSION, lifetime.signal, admission);
		const delivered = Promise.withResolvers<McpFormRequest>();
		const presenter = local.authority.connect("desktop", (frame) => {
			if (frame.type === "mcp_form_request") delivered.resolve(frame);
			return true;
		});
		local.authority.attach(presenter, local.binding);
		const owner = local.authority.enroll();
		owner.acquire(owner.register(local.binding, presenter, { kind: "desktop" }));
		const presentation = local.capture();
		if (!presentation) throw new Error("Missing local presenter");
		const outcome = presentation.present({
			operationId: "operation",
			inputId: "input",
			round: 0,
			server: { label: "server-8337", source: "user" },
			message: "message-8337",
			schema: { type: "object", properties: { value: { type: "string" } }, required: ["value"] },
			operationSignal: new AbortController().signal,
			presentationSignal: new AbortController().signal,
			deadlineMs: 10_000,
		});
		const { sessionId, bindingEpoch, attachmentEpoch, grantId, dialogId, dialogToken, formRevision } =
			await delivered.promise;
		const envelope = { sessionId, bindingEpoch, attachmentEpoch, grantId, dialogId, dialogToken, formRevision };
		expect(local.authority.receive(presenter, { ...envelope, type: "mcp_form_presented" })).toEqual({ ok: true });
		const answer = (content: unknown) =>
			local.authority.receive(presenter, { ...envelope, type: "mcp_form_response", action: "accept", content });
		for (const content of [
			{ value: 8337 },
			{ value: "ok", extra: "not in requestedSchema" },
			{},
			{ value: OVERSIZED },
			{ value: nested(64) },
			nested(64),
		])
			expect(answer(content)).toEqual({ error: "invalid_form_response" });
		// Settlement is synchronous: a refused answer that settled would have admitted and left nothing to answer.
		expect(admission).not.toHaveBeenCalled();
		const valid = { value: "answer-8337" };
		expect(answer(valid)).toEqual({ ok: true });
		expect(await outcome).toEqual({
			kind: "result",
			result: { action: "accept", content: valid },
			source: "presenter_action",
			humanAdmission: true,
		});
		expect(admission).toHaveBeenCalledOnce();
	} finally {
		lifetime.abort();
		tui.lose();
	}
});
