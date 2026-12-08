// Regression for senpi#3624 (oh-my-openagent#14810): Cursor-routed models that are not
// Composer got no account of which tools this client actually advertises, so they called
// Cursor-namespace tool names until a user corrected them.
import { createHash } from "node:crypto";
import http2 from "node:http2";
import type { AddressInfo } from "node:net";
import { create, fromBinary, toBinary } from "@bufbuild/protobuf";
import { Type } from "typebox";
import { afterEach, describe, expect, it } from "vitest";
import {
	AgentClientMessageSchema,
	AgentServerMessageSchema,
	InteractionUpdateSchema,
	TurnEndedUpdateSchema,
} from "../src/api/cursor-agent/gen/agent_pb.ts";
import {
	buildCursorSystemPromptJsons,
	buildMcpToolDefinitions,
	stream as streamCursorAgent,
} from "../src/api/cursor-agent.ts";
import { CURSOR_COMPOSER_PROMPT } from "../src/cursor/composer-prompt.ts";
import type { Model } from "../src/model.ts";
import type { Tool } from "../src/types.ts";
import { normalizeContext } from "../src/utils/transcript.ts";

function hostTool(name: string): Tool {
	return { name, description: `${name} tool`, parameters: Type.Object({ value: Type.String() }) };
}

const HOST_TOOLS = ["read", "bash", "grep", "todo", "edit", "eval", "task"].map(hostTool);
const NATIVE_STAND_INS: Record<string, string> = { read: "read", bash: "shell", grep: "grep", todo: "todo" };

function contentsOf(jsons: readonly string[]): string[] {
	return jsons.map((json) => (JSON.parse(json) as { content: string }).content);
}

function assertToolMap(prefix: string): void {
	const mcpNames = buildMcpToolDefinitions(HOST_TOOLS).map((definition) => definition.name);
	expect(mcpNames).toEqual(["edit", "eval", "task"]);
	for (const name of mcpNames) {
		expect(prefix).toContain(name);
	}
	const lines = prefix.split("\n");
	for (const [hostName, nativeName] of Object.entries(NATIVE_STAND_INS)) {
		const line = lines.find((candidate) => candidate.startsWith(`- ${hostName} `));
		expect(line, `missing stand-in line for ${hostName}`).toBeDefined();
		expect(line?.slice(`- ${hostName} `.length)).toContain(nativeName);
	}
	for (const absent of ["ls", "write", "delete"]) {
		expect(lines.some((candidate) => candidate.startsWith(`- ${absent} `))).toBe(false);
	}
}

describe("cursor tool map preamble (senpi#3624)", () => {
	it("gives a non-composer cursor model a tool map built from the advertised tools", () => {
		const contents = contentsOf(buildCursorSystemPromptJsons("Host system prompt.", "claude-4.5-sonnet", HOST_TOOLS));
		expect(contents).toHaveLength(2);
		expect(contents[1]).toBe("Host system prompt.");
		assertToolMap(contents[0]);
	});

	it("puts the same tool map ahead of the composer operating rules", () => {
		const [prefix] = contentsOf(buildCursorSystemPromptJsons("Host system prompt.", "composer-2.6", HOST_TOOLS));
		assertToolMap(prefix);
		const composerRules = CURSOR_COMPOSER_PROMPT.slice(CURSOR_COMPOSER_PROMPT.indexOf("\n\n") + 2);
		expect(prefix.endsWith(composerRules)).toBe(true);
	});
});

let server: http2.Http2Server | undefined;

function turnEndedFrame(): Buffer {
	const message = create(AgentServerMessageSchema, {
		message: {
			case: "interactionUpdate",
			value: create(InteractionUpdateSchema, {
				message: { case: "turnEnded", value: create(TurnEndedUpdateSchema, {}) },
			}),
		},
	});
	const payload = toBinary(AgentServerMessageSchema, message);
	const frame = Buffer.alloc(5 + payload.length);
	frame.writeUInt32BE(payload.length, 1);
	frame.set(payload, 5);
	return frame;
}

async function captureRootPromptHead(model: Model<"cursor-agent">, tools: Tool[]): Promise<Uint8Array> {
	const listening = http2.createServer();
	server = listening;
	let captured: ReturnType<typeof fromBinary<typeof AgentClientMessageSchema>> | undefined;
	listening.on("stream", (stream: http2.ServerHttp2Stream) => {
		const chunks: Buffer[] = [];
		stream.on("data", (chunk: Buffer) => {
			chunks.push(chunk);
			if (captured !== undefined) return;
			const buffer = Buffer.concat(chunks);
			if (buffer.length < 5) return;
			const length = buffer.readUInt32BE(1);
			if (buffer.length < 5 + length) return;
			captured = fromBinary(AgentClientMessageSchema, buffer.subarray(5, 5 + length));
		});
		stream.respond({ ":status": 200, "content-type": "application/connect+proto" });
		stream.write(turnEndedFrame());
		stream.end();
	});
	await new Promise<void>((resolve) => listening.listen(0, "127.0.0.1", resolve));
	const { port } = listening.address() as AddressInfo;
	const stream = streamCursorAgent(
		{ ...model, baseUrl: `http://127.0.0.1:${port}` },
		normalizeContext({
			systemPrompt: "Host system prompt.",
			tools,
			messages: [{ role: "user", content: "hello", timestamp: 0 }],
		}),
		{ apiKey: "test-token", signal: new AbortController().signal },
	);
	for await (const _event of stream) {
		void _event;
	}
	await stream.result();
	if (captured?.message.case !== "runRequest") throw new Error("no Run request captured");
	const head = captured.message.value.conversationState?.rootPromptMessagesJson[0];
	if (!head) throw new Error("Run request carries no root prompt");
	return head;
}

describe("cursor Run request tool map (senpi#3624)", () => {
	afterEach(async () => {
		const open = server;
		if (open) {
			await new Promise<void>((resolve) => open.close(() => resolve()));
			server = undefined;
		}
	});

	it("leads the Run request's root prompt with the tool map blob for a non-composer model", async () => {
		const model: Model<"cursor-agent"> = {
			id: "claude-4.5-sonnet",
			name: "claude-4.5-sonnet",
			api: "cursor-agent",
			provider: "cursor",
			baseUrl: "",
			reasoning: false,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 200000,
			maxTokens: 64000,
		};
		const head = await captureRootPromptHead(model, HOST_TOOLS);
		const [prefixJson] = buildCursorSystemPromptJsons("Host system prompt.", model.id, HOST_TOOLS);
		assertToolMap((JSON.parse(prefixJson) as { content: string }).content);
		const expectedId = createHash("sha256").update(new TextEncoder().encode(prefixJson)).digest();
		expect(Buffer.from(head).equals(expectedId)).toBe(true);
	});
});
