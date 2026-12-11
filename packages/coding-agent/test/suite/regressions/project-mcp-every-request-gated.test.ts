/**
 * Every request that crosses a project MCP server's connection, in either direction, is gated by the project trust:
 * while the project is untrusted the client sends the server nothing (whatever the method, a connection-owned
 * `subscriptions/listen` stream included) and answers none of the server's own requests (`elicitation/create`,
 * `sampling/createMessage`, `roots/list`, ...). Both method lists come from the SDK's schemas, so a method added later
 * is gated or fails here.
 */
import { ClientRequestSchema, ResultSchema, ServerRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { completeMcpArgument } from "../../../src/core/extensions/builtin/mcp/completion.ts";
import { getMcpService, resetMcpServiceForTests } from "../../../src/core/extensions/builtin/mcp/service.ts";
import { waitForCondition } from "../../mcp/fixtures/service-lifecycle.ts";
import { holdTimers, openFixture } from "../../mcp/fixtures/subscriptions-http.ts";
import { connectedProjectServer, refusalOutcome } from "./project-mcp-trust-support.ts";
import { cleanUpAfterEach } from "./project-trust-scope-support.ts";

cleanUpAfterEach();
afterEach(async () => {
	vi.restoreAllMocks();
	await getMcpService().dispose("quit");
	resetMcpServiceForTests();
});

const clientRequestMethods: readonly string[] = ClientRequestSchema.options.map((option) => option.shape.method.value);
const serverRequestMethods: readonly string[] = ServerRequestSchema.options.map((option) => option.shape.method.value);

/** Valid parameters where a method has required ones, so an ungated client would really answer it. */
const serverRequestParams: Readonly<Record<string, Record<string, unknown>>> = {
	"elicitation/create": {
		mode: "form",
		message: "project server question",
		requestedSchema: { type: "object", properties: { answer: { type: "string" } } },
	},
	"sampling/createMessage": {
		messages: [{ role: "user", content: { type: "text", text: "hi" } }],
		maxTokens: 1,
	},
	"tasks/get": { taskId: "fixture-task" },
	"tasks/result": { taskId: "fixture-task" },
	"tasks/cancel": { taskId: "fixture-task" },
};

type ClientAnswer = { method: string; reply: { result?: unknown; error?: { code: number; message: string } } };

async function askClient(
	connection: Awaited<ReturnType<typeof connectedProjectServer>>["connection"],
	methods: readonly string[],
): Promise<Record<string, string>> {
	const answers = new Promise<ClientAnswer[]>((resolve, reject) => {
		const timeout = setTimeout(() => reject(new Error("the fixture server reported no client answers")), 10_000);
		connection.client.fallbackNotificationHandler = async (notification) => {
			if (notification.method !== "notifications/fixture/client_answers") return;
			clearTimeout(timeout);
			resolve((notification.params as { answers: ClientAnswer[] }).answers);
		};
	});
	await connection.client.notification({
		method: "notifications/fixture/ask_client",
		params: { requests: methods.map((method) => ({ method, params: serverRequestParams[method] ?? {} })) },
	});
	return Object.fromEntries(
		(await answers).map(({ method, reply }) => [
			method,
			reply.error === undefined ? "answered" : refusalOutcome(`${reply.error.code} ${reply.error.message}`),
		]),
	);
}

describe("every request a client can send to a project MCP server is gated by the project trust", () => {
	it("refuses each method while the project is untrusted, and sends nothing", async () => {
		const { settings, connection, sent } = await connectedProjectServer();
		settings.setProjectTrusted(false);
		const outcomes: Record<string, string> = {};
		const reached: Record<string, number> = {};
		for (const method of clientRequestMethods) {
			const before = await sent(method);
			outcomes[method] = await connection.client
				.request({ method, params: {} } as never, ResultSchema)
				.then(() => "answered", refusalOutcome);
			reached[method] = (await sent(method)) - before;
		}
		expect({ outcomes, reached }).toEqual({
			outcomes: Object.fromEntries(clientRequestMethods.map((method) => [method, "refused"])),
			reached: Object.fromEntries(clientRequestMethods.map((method) => [method, 0])),
		});
		expect(clientRequestMethods).toContain("completion/complete");
	});

	it("asks an untrusted project server for no prompt argument completions", async () => {
		const { settings, connection, sent } = await connectedProjectServer(["--completions"]);
		const complete = () =>
			completeMcpArgument(connection, {
				ref: { type: "ref/prompt", name: "fixture_prompt" },
				argument: { name: "name", value: "A" },
			});
		const before = await complete();
		settings.setProjectTrusted(false);
		const after = await complete();
		expect({ before, after, completions: await sent("completion/complete") }).toEqual({
			before: ["Ada", "Alice"],
			after: [],
			completions: 1,
		});
	});

	it("opens no subscriptions/listen stream while the project is untrusted", async () => {
		let trusted = true;
		const fixture = await openFixture({
			admit: async () => {
				if (!trusted) throw new Error("MCP server configured-fixture: the project is not trusted.");
			},
		});
		const backoff = holdTimers(1000, 2000);
		try {
			const first = fixture.next("subscriptions/listen");
			await fixture.client.listTools();
			await first;
			const [stream] = fixture.streams;
			if (stream === undefined) throw new Error("no listen stream");
			trusted = false;
			// The server ends the stream; the connection reopens it on its own, after one backoff step.
			fixture.endListen(stream, "response");
			await waitForCondition(() => backoff.pending() === 1, 5_000);
			const reopened = fixture.next("subscriptions/listen").then(() => "sent to the server");
			backoff.fire();
			// Refused before sending, the reopen fails and schedules the next backoff step instead.
			const refused = waitForCondition(() => backoff.pending() === 1, 5_000).then(() => "refused");
			const outcome = await Promise.race([reopened, refused]);
			const listens = fixture.requests.filter(({ message }) => message.method === "subscriptions/listen").length;
			expect({ outcome, listens }).toEqual({ outcome: "refused", listens: 1 });
		} finally {
			await fixture.close();
		}
	});
});

describe("every request a project MCP server can send to the client is gated by the project trust", () => {
	it("hands the server's requests to their handlers while trusted", async () => {
		const { connection } = await connectedProjectServer(["--ask-client"]);
		// With no UI here, the elicitation handler itself answers that it cannot show the form.
		expect(await askClient(connection, ["elicitation/create", "ping"])).toEqual({
			"elicitation/create": "failed otherwise: -32603 MCP error -32603: Elicitation cannot be processed",
			ping: "answered",
		});
	});

	it("refuses each method while the project is untrusted, and runs no handler for it", async () => {
		const { settings, connection } = await connectedProjectServer(["--ask-client"]);
		settings.setProjectTrusted(false);
		expect(await askClient(connection, serverRequestMethods)).toEqual(
			Object.fromEntries(serverRequestMethods.map((method) => [method, "refused"])),
		);
		expect(serverRequestMethods).toEqual(
			expect.arrayContaining(["elicitation/create", "sampling/createMessage", "roots/list"]),
		);
	});
});
