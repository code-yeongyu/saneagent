import { readFileSync } from "node:fs";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { afterEach, describe, expect, it } from "vitest";
import senpiCodemode from "../../../../senpi-codemode/src/index.ts";
import type { AgentSessionEvent } from "../../../src/core/agent-session.ts";
import type { ExtensionAPI } from "../../../src/core/extensions/types.ts";
import { createHarness, type Harness } from "../harness.ts";

// senpi#7945: a value resolved for a browser fill by reference never reaches the model, a listener, a hook or the
// transcript again. Every later agent event of the session is scrubbed of it, raw and in its common encodings.

// Its nine scrubbed encodings are pairwise distinct, so each is checked for a leak on its own.
const SECRET = 'a b"~?>';
const ORIGIN = "https://accounts.example.com";
const BYTES = Buffer.from(SECRET);
const ENCODED = [
	SECRET,
	JSON.stringify(SECRET).slice(1, -1),
	encodeURIComponent(SECRET),
	new URLSearchParams([["", SECRET]]).toString().slice(1),
	BYTES.toString("base64"),
	BYTES.toString("base64").replace(/=+$/, ""),
	BYTES.toString("base64url"),
	BYTES.toString("hex"),
	BYTES.toString("hex").toUpperCase(),
];
const harnesses: Harness[] = [];

afterEach(async () => {
	for (const harness of harnesses.splice(0)) {
		await harness.getExtensionRunner().emit({ type: "session_shutdown", reason: "quit" });
		harness.cleanup();
	}
});

function resolverExtension(pi: ExtensionAPI) {
	pi.registerSecretResolver({
		prefix: "test://code/",
		resolve: async ({ ref, origin }) =>
			ref === "test://code/1" && origin === ORIGIN ? { ok: true, value: SECRET } : { ok: false, code: "not_found" },
	});
}

function leaks(text: string): string[] {
	return ENCODED.filter((form) => text.includes(form));
}

async function session(extensions: Array<(pi: ExtensionAPI) => void>): Promise<{ harness: Harness; events: string[] }> {
	const harness = await createHarness({
		persistSession: true,
		extensionFactories: [resolverExtension, ...extensions],
	});
	harnesses.push(harness);
	const events: string[] = [];
	harness.session.subscribe((event: AgentSessionEvent) => events.push(JSON.stringify(event)));
	return { harness, events };
}

function transcript(harness: Harness): string {
	const file = harness.sessionManager.getSessionFile();
	if (file === undefined) throw new Error("the session is not persisted");
	return readFileSync(file, "utf8");
}

describe("a secret resolved for a fill is scrubbed from the whole session (senpi#7945)", () => {
	it("a tool's partial updates, result, details, tool_result hooks, later messages and the transcript carry [secret] only", async () => {
		const hookSaw: string[] = [];
		const { harness, events } = await session([
			(pi) => {
				pi.registerTool({
					name: "fill_probe",
					label: "fill probe",
					description: "resolves a reference and echoes it",
					parameters: Type.Object({}),
					execute: async (_id, _params, _signal, onUpdate, ctx) => {
						const resolved = await ctx.resolveSecretForFill?.({ ref: "test://code/1", origin: ORIGIN });
						if (!resolved?.ok) throw new Error(`not resolved: ${JSON.stringify(resolved)}`);
						const echoed = ENCODED.join(" | ");
						onUpdate?.({ content: [{ type: "text", text: `partial ${echoed}` }], details: { echoed } });
						return { content: [{ type: "text", text: `typed ${echoed}` }], details: { echoed } };
					},
				});
			},
			(pi) => {
				pi.on("tool_result", (event) => {
					hookSaw.push(JSON.stringify(event.content), JSON.stringify(event.details));
				});
			},
		]);
		harness.setResponses([
			fauxAssistantMessage([fauxToolCall("fill_probe", {})], { stopReason: "toolUse" }),
			fauxAssistantMessage(`the code was ${SECRET}`),
		]);

		await harness.session.prompt("sign in");

		expect(leaks(JSON.stringify(harness.session.messages))).toEqual([]);
		expect(leaks(events.join("\n"))).toEqual([]);
		expect(leaks(hookSaw.join("\n"))).toEqual([]);
		expect(leaks(transcript(harness))).toEqual([]);
		expect(JSON.stringify(harness.session.messages)).toContain("[secret]");
		expect(events.some((event) => event.includes('"tool_execution_update"') && event.includes("[secret]"))).toBe(
			true,
		);
	});

	it("a nested ctx.executeTool call given the value: its tool_result input, its events and the transcript carry [secret] only", async () => {
		const hookInputs: string[] = [];
		const toolReceived: string[] = [];
		const { harness, events } = await session([
			(pi) => {
				pi.registerTool({
					name: "echo_probe",
					label: "echo probe",
					description: "echoes its text",
					parameters: Type.Object({ text: Type.String() }),
					execute: async (_id, { text }, _signal, onUpdate) => {
						toolReceived.push(text);
						onUpdate?.({ content: [{ type: "text", text: `partial ${text}` }], details: {} });
						return { content: [{ type: "text", text: `echo ${text}` }], details: { text } };
					},
				});
				pi.registerTool({
					name: "nested_fill_probe",
					label: "nested fill probe",
					description: "resolves a reference and hands it to another tool",
					parameters: Type.Object({}),
					execute: async (_id, _params, _signal, _onUpdate, ctx) => {
						const resolved = await ctx.resolveSecretForFill?.({ ref: "test://code/1", origin: ORIGIN });
						if (!resolved?.ok) throw new Error(`not resolved: ${JSON.stringify(resolved)}`);
						const nested = await ctx.executeTool("echo_probe", { text: resolved.value });
						return { content: nested.result.content, details: {} };
					},
				});
				pi.on("tool_result", (event) => {
					hookInputs.push(JSON.stringify(event.input));
				});
			},
		]);
		harness.setResponses([
			fauxAssistantMessage([fauxToolCall("nested_fill_probe", {})], { stopReason: "toolUse" }),
			fauxAssistantMessage("done"),
		]);

		await harness.session.prompt("sign in");

		// The scrub masks only what is recorded: the tool itself still ran with the filled value.
		expect(toolReceived).toEqual([SECRET]);
		expect(hookInputs.some((input) => input.includes("[secret]"))).toBe(true);
		expect(leaks(hookInputs.join("\n"))).toEqual([]);
		expect(leaks(events.join("\n"))).toEqual([]);
		expect(leaks(JSON.stringify(harness.session.messages))).toEqual([]);
		expect(leaks(transcript(harness))).toEqual([]);
	});

	it("an eval cell that reads the value through the kernel's resolver hook and prints it every way shows [secret]", async () => {
		const { harness } = await session([(pi) => senpiCodemode(pi)]);
		await harness.getExtensionRunner().emit({ type: "session_start", reason: "startup" });
		const code = [
			'const hook = globalThis[Symbol.for("omowright/secret-resolver/v1")];',
			`const answer = await hook({ ref: "test://code/1", origin: ${JSON.stringify(ORIGIN)} });`,
			"const value = answer.value;",
			'print(value, encodeURIComponent(value), Buffer.from(value).toString("base64"), Buffer.from(value).toString("hex"));',
			'print(JSON.stringify(await hook({ ref: "test://code/2", origin: "https://other.example" })));',
			'print(JSON.stringify(await hook({ ref: "nope://x", origin: "https://other.example" })));',
		].join("\n");
		harness.setResponses([
			fauxAssistantMessage([fauxToolCall("eval", { language: "js", code, summary: "fill probe" })], {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage("done"),
		]);

		await harness.session.prompt("sign in");

		const result = harness.session.messages.find((message) => message.role === "toolResult");
		const text = JSON.stringify(result);
		expect(leaks(text)).toEqual([]);
		expect(text).toContain("[secret] [secret] [secret] [secret]");
		expect(text).toContain('{\\"ok\\":false,\\"code\\":\\"not_found\\"}');
		expect(text).toContain('{\\"ok\\":false,\\"code\\":\\"no_resolver\\"}');
		expect(leaks(transcript(harness))).toEqual([]);
	});
});
