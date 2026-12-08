/**
 * senpi#8326: the private presenter records `handleMcpForm` takes are outside the inbound RPC schemas
 * (`method-classes-schema.ts`), so a remote-origin connection's ones are checked here, closed to unknown fields as
 * their handlers are. `mcp_presenter_secret_answer` reuses its own exact parser (`parseSealedAnswer`).
 */

import Type, { type TSchema } from "typebox";
import { Check, Errors } from "typebox/value";
import {
	MCP_FORM_CONTENT_MAX_BYTES,
	MCP_FORM_CONTENT_MAX_DEPTH,
	mcpFormContentWithinLimits,
} from "../../core/extensions/builtin/mcp/modern/form-schema.ts";
import type { RpcInboundValidation } from "./method-classes-schema.ts";
import { Id, literals, Opt, OptBool, OptId } from "./method-classes-schema-fields.ts";
import { parseSealedAnswer } from "./secret-sealed-answers.ts";

const SECRET_ANSWER = "mcp_presenter_secret_answer";

const closed = { additionalProperties: false } as const;
const grantScope = { id: OptId, sessionId: Id, bindingEpoch: Id, attachmentEpoch: Id, grantId: Id };
const dialog = { dialogId: Id, dialogToken: Id, formRevision: Id };

const PRESENTER_RECORD_SCHEMAS: Readonly<Record<string, TSchema>> = {
	mcp_presenter_context: Type.Object(
		{ type: Type.Literal("mcp_presenter_context"), id: OptId, sessionId: Id, discover: OptBool },
		closed,
	),
	mcp_form_sync: Type.Object(
		{
			type: Type.Literal("mcp_form_sync"),
			...grantScope,
			dialogId: OptId,
			dialogToken: OptId,
			formRevision: OptId,
		},
		closed,
	),
	mcp_form_presented: Type.Object({ type: Type.Literal("mcp_form_presented"), ...grantScope, ...dialog }, closed),
	mcp_form_response: Type.Object(
		{
			type: Type.Literal("mcp_form_response"),
			...grantScope,
			...dialog,
			action: literals("accept", "decline", "cancel"),
			content: Opt(Type.Unknown()),
		},
		closed,
	),
};

/** A type `handleMcpForm` would take: every one of them is validated here, never by the inbound RPC schemas. */
export function isPresenterRecordType(type: unknown): type is string {
	return (
		typeof type === "string" &&
		(type.startsWith("mcp_form_") || type === "mcp_presenter_context" || type === SECRET_ANSWER)
	);
}

/** Whether a presenter record of a remote-origin connection may reach `handleMcpForm`. */
export function validatePresenterRecord(record: Record<string, unknown>, type: string): RpcInboundValidation {
	if (type === SECRET_ANSWER)
		return parseSealedAnswer(record) ? { ok: true } : { ok: false, reason: `${type}: does not match its schema.` };
	const schema = Object.hasOwn(PRESENTER_RECORD_SCHEMAS, type) ? PRESENTER_RECORD_SCHEMAS[type] : undefined;
	if (!schema) return { ok: false, reason: `unknown record type: ${JSON.stringify(type.slice(0, 64))}.` };
	if (Check(schema, record)) {
		// senpi#8337: the answer is bounded here, before the handler; its schema check needs the form it answers.
		if (type === "mcp_form_response" && !mcpFormContentWithinLimits(record.content))
			return {
				ok: false,
				reason: `${type}: content exceeds ${MCP_FORM_CONTENT_MAX_DEPTH} levels or ${MCP_FORM_CONTENT_MAX_BYTES} bytes.`,
			};
		return { ok: true };
	}
	const [first] = Errors(schema, record);
	const at = first?.instancePath ? ` at ${first.instancePath.slice(0, 64)}` : "";
	return { ok: false, reason: `${type}: does not match its schema${at}${first ? `: ${first.message}` : ""}.` };
}
