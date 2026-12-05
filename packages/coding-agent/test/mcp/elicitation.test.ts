// Legacy (2025-11-25) MCP form elicitation through the shared collector (D-50, D-51): every prompt names the
// requesting server, Decline is distinct from a dismissal, and titled/multi-select/default/constraint rules hold.

import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { ErrorCode, type ElicitRequestFormParams } from "@modelcontextprotocol/sdk/types.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runElicitationForm } from "../../src/core/extensions/builtin/mcp/elicitation.ts";
import { createMcpRequestClient, mcpClientInfo } from "../../src/core/extensions/builtin/mcp/modern/client.ts";

type Prompt = { title: string; choices?: string[] };
type Answer = (prompt: Prompt) => string | undefined;

function scriptedUi(answer: Answer) {
	const prompts: Prompt[] = [];
	const ui = {
		select: vi.fn(async (title: string, choices: string[]) => {
			prompts.push({ title, choices });
			return answer({ title, choices });
		}),
		input: vi.fn(async (title: string) => {
			prompts.push({ title });
			return answer({ title });
		}),
	};
	return { prompts, ui };
}
const queue =
	(...answers: Array<string | undefined>): Answer =>
	() =>
		answers.shift();

const cleanup: Array<() => Promise<unknown>> = [];
afterEach(async () => {
	for (const close of cleanup.splice(0)) await close();
});

async function legacyServer(serverLabel: string, ui: ReturnType<typeof scriptedUi>["ui"]) {
	const client = await createMcpRequestClient({
		protocol: { legacy: true },
		clientInfo: mcpClientInfo(),
		uiProvider: () => ui,
		serverLabel,
	});
	const server = new Server({ name: "fixture", version: "1" }, { capabilities: {} });
	const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
	await server.connect(serverTransport);
	await client.connect(clientTransport);
	cleanup.push(() => Promise.all([client.close(), server.close()]));
	return server;
}

const form = (properties: Record<string, unknown>, required?: string[]): ElicitRequestFormParams => ({
	message: "Server asks",
	requestedSchema: { type: "object", properties, ...(required ? { required } : {}) } as never,
});

describe("legacy elicitation names the server and offers Decline (D-50)", () => {
	it("shows the server label on the first prompt and returns an explicit decline", async () => {
		const { prompts, ui } = scriptedUi(queue("Decline"));
		const server = await legacyServer("acme", ui);
		expect(await server.elicitInput(form({ name: { type: "string" } }))).toEqual({ action: "decline" });
		expect(prompts[0]?.title.split("\n")[0]).toContain("acme");
		expect(ui.input).not.toHaveBeenCalled();
	});

	it("cancels a dismissed dialog and accepts a reviewed submission with typed content", async () => {
		const dismissed = scriptedUi(() => undefined);
		expect(await (await legacyServer("acme", dismissed.ui)).elicitInput(form({ name: { type: "string" } }))).toEqual({
			action: "cancel",
		});
		const submitted = scriptedUi(({ title, choices }) =>
			choices === undefined
				? title.includes("count")
					? "42"
					: "Ada"
				: choices.includes("Continue")
					? "Continue"
					: choices.includes("Submit")
						? "Submit"
						: "true",
		);
		const server = await legacyServer("acme", submitted.ui);
		const schema = { name: { type: "string" }, count: { type: "integer" }, ok: { type: "boolean" } };
		expect(await server.elicitInput(form(schema, ["name", "count", "ok"]))).toEqual({
			action: "accept",
			content: { name: "Ada", count: 42, ok: true },
		});
	});
});

describe("legacy elicitation honours the requested schema (D-51)", () => {
	it("returns the const values of a titled multi-select", async () => {
		const { ui } = scriptedUi(queue("Continue", "1. Alpha", "2. Beta", "Done", "Submit"));
		const server = await legacyServer("acme", ui);
		const tags = {
			type: "array",
			items: {
				anyOf: [
					{ const: "a", title: "Alpha" },
					{ const: "b", title: "Beta" },
				],
			},
		};
		expect(await server.elicitInput(form({ tags }, ["tags"]))).toEqual({
			action: "accept",
			content: { tags: ["a", "b"] },
		});
	});

	it("returns the const of a titled single choice and applies a default left unchanged", async () => {
		const size = {
			type: "string",
			oneOf: [
				{ const: "s", title: "Small" },
				{ const: "m", title: "Medium" },
			],
		};
		const picked = await (
			await legacyServer("acme", scriptedUi(queue("Continue", "1. Small", "Submit")).ui)
		).elicitInput(form({ size }, ["size"]));
		expect(picked).toEqual({ action: "accept", content: { size: "s" } });
		const defaulted = await (
			await legacyServer("acme", scriptedUi(queue("Continue", "Use default", "Submit")).ui)
		).elicitInput(form({ size: { ...size, default: "m" } }));
		expect(defaulted).toEqual({ action: "accept", content: { size: "m" } });
	});

	it("re-prompts an answer that breaks a constraint and never sends it", async () => {
		const { prompts, ui } = scriptedUi(({ choices }) =>
			choices === undefined
				? ui.input.mock.calls.length === 1
					? "abcd"
					: "abc"
				: choices.includes("Continue")
					? "Continue"
					: choices.includes("Try again")
						? "Try again"
						: "Submit",
		);
		const server = await legacyServer("acme", ui);
		expect(await server.elicitInput(form({ code: { type: "string", maxLength: 3 } }, ["code"]))).toEqual({
			action: "accept",
			content: { code: "abc" },
		});
		expect(prompts.filter((prompt) => prompt.choices?.includes("Try again"))).toHaveLength(1);
	});
});

describe("runElicitationForm", () => {
	const request = (requestedSchema: unknown) => ({ serverLabel: "acme", message: "Server asks", requestedSchema });

	it.each([
		["Yes", true],
		[" NO ", false],
		["y", true],
		["false", false],
	] as const)("keeps an automated %s answer's boolean meaning", async (answer, expected) => {
		const { ui } = scriptedUi(({ choices }) =>
			choices?.includes("Continue") ? "Continue" : choices?.includes("Submit") ? "Submit" : answer,
		);
		const schema = { type: "object", properties: { ok: { type: "boolean" } }, required: ["ok"] };
		expect(await runElicitationForm(ui, request(schema))).toEqual({ action: "accept", content: { ok: expected } });
	});

	it("never turns an unrecognized boolean answer into false", async () => {
		const { ui } = scriptedUi(({ choices }) =>
			choices?.includes("Continue") ? "Continue" : choices?.includes("Try again") ? "Cancel" : "maybe",
		);
		const schema = { type: "object", properties: { ok: { type: "boolean" } }, required: ["ok"] };
		expect(await runElicitationForm(ui, request(schema))).toEqual({ action: "cancel" });
	});

	it("requires an explicit submission for a form without fields", async () => {
		expect(
			await runElicitationForm(
				scriptedUi(queue("Continue", "Submit")).ui,
				request({ type: "object", properties: {} }),
			),
		).toEqual({
			action: "accept",
			content: {},
		});
	});

	it("rejects a schema it cannot show faithfully without prompting", async () => {
		const { ui } = scriptedUi(() => "Continue");
		const schema = { type: "object", properties: { nested: { type: "object" } } };
		await expect(runElicitationForm(ui, request(schema))).rejects.toMatchObject({
			code: ErrorCode.InternalError,
			data: undefined,
		});
		expect(ui.select).not.toHaveBeenCalled();
	});

	it("cancels via the bounded timeout without wedging", async () => {
		vi.useFakeTimers();
		try {
			const hanging = { select: () => new Promise<string>(() => undefined), input: vi.fn() };
			const response = runElicitationForm(hanging, request({ type: "object", properties: {} }), 50);
			await vi.advanceTimersByTimeAsync(50);
			expect(await response).toEqual({ action: "cancel" });
		} finally {
			vi.useRealTimers();
		}
	});
});
