import { spawn } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import type { JSONRPCMessage } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { passGate } from "./list-tools-gate.ts";
import { delaySlowStart, type FixtureOptions, logFixtureRequest, maybeWedge, parseFixtureOptions } from "./options.ts";
import { createFixtureServer } from "./sdk-server.ts";

async function main(): Promise<void> {
	const options = parseFixtureOptions(process.argv.slice(2));
	recordSpawn(options.spawnCounterFile);
	recordPid(options.pidFile);
	if (options.fatalMissingToken !== undefined) {
		process.stderr.write(`FATAL: missing ${options.fatalMissingToken}\n`);
		process.exit(1);
	}
	if (options.crashOnStart) {
		process.stderr.write("stdio fixture crash-on-start\n");
		process.exit(42);
	}
	if (options.crashAfterCalls === 0) {
		process.stderr.write("stdio fixture crash-after 0\n");
		process.exit(42);
	}
	if (maybeWedge(options)) return;
	recordShutdown(options);
	await delaySlowStart(options);
	if (options.startGate !== undefined) await passGate(options.startGate, "start");
	if (options.spawnGrandchild) {
		const child = spawn(process.execPath, ["-e", "setInterval(() => undefined, 60000);"], { stdio: "ignore" });
		process.stderr.write(`stdio fixture grandchild pid=${child.pid ?? "unknown"}\n`);
	}
	const server = createFixtureServer(options);
	const transport = new StdioServerTransport();
	await server.connect(transport);
	observeRequests(transport, options);
	if (options.askClient) askClientOnNotice(transport);
	if (options.serial) serializeRequests(transport);
	process.stderr.write(`stdio fixture ready pid=${process.pid}\n`);
}

/** Wraps the connected transport's inbound path for `--request-log` and `--mute-after-unknown-request`. */
function observeRequests(transport: StdioServerTransport, options: ReturnType<typeof parseFixtureOptions>): void {
	if (options.requestLog === undefined && !options.muteAfterUnknownRequest) return;
	const deliver = transport.onmessage;
	let first = true;
	let muted = false;
	transport.onmessage = (message) => {
		logFixtureRequest(options.requestLog, message);
		if ("method" in message && "id" in message) {
			if (first && message.method !== "initialize" && options.muteAfterUnknownRequest) muted = true;
			first = false;
		}
		if (!muted) deliver?.(message);
	};
}

const askClientNotice = z.object({
	method: z.literal("notifications/fixture/ask_client"),
	params: z.object({
		requests: z.array(z.object({ method: z.string(), params: z.record(z.string(), z.unknown()).optional() })),
	}),
});

/** `--ask-client`: the server asks the client what the notice names, whenever the test says so. */
function askClientOnNotice(transport: StdioServerTransport): void {
	const deliver = transport.onmessage;
	const pending = new Map<string, (reply: JSONRPCMessage) => void>();
	let nextId = 0;
	const ask = async (requests: z.infer<typeof askClientNotice>["params"]["requests"]): Promise<void> => {
		const answers = await Promise.all(
			requests.map(
				({ method, params }) =>
					new Promise<{ method: string; reply: JSONRPCMessage }>((resolve) => {
						const id = `fixture-ask-${nextId++}`;
						pending.set(id, (reply) => resolve({ method, reply }));
						void transport.send({ jsonrpc: "2.0", id, method, params: params ?? {} });
					}),
			),
		);
		await transport.send({ jsonrpc: "2.0", method: "notifications/fixture/client_answers", params: { answers } });
	};
	transport.onmessage = (message) => {
		const answered = "id" in message && !("method" in message) ? pending.get(String(message.id)) : undefined;
		if (answered !== undefined && "id" in message) {
			pending.delete(String(message.id));
			answered(message);
			return;
		}
		const notice = askClientNotice.safeParse(message);
		if (notice.success) {
			void ask(notice.data.params.requests);
			return;
		}
		deliver?.(message);
	};
}

function recordSpawn(counterFile: string | undefined): void {
	if (counterFile === undefined) return;
	let current = 0;
	try {
		current = Number(readFileSync(counterFile, "utf8").trim()) || 0;
	} catch (error) {
		if (!isNodeErrorCode(error, "ENOENT")) throw error;
	}
	writeFileSync(counterFile, `${current + 1}\n`);
}

function serializeRequests(transport: StdioServerTransport): void {
	const deliver = transport.onmessage;
	const send = transport.send.bind(transport);
	const queue: JSONRPCMessage[] = [];
	let current: string | number | undefined;
	const pump = (): void => {
		if (current !== undefined) return;
		const message = queue.shift();
		if (message === undefined) return;
		if ("id" in message) current = message.id;
		deliver?.(message);
	};
	transport.onmessage = (message) => {
		if (!("method" in message && "id" in message)) {
			deliver?.(message);
			return;
		}
		queue.push(message);
		pump();
	};
	transport.send = async (message) => {
		await send(message);
		if (!("method" in message) && "id" in message && message.id === current) {
			current = undefined;
			pump();
		}
	};
}

function recordShutdown(options: FixtureOptions): void {
	const { sigtermMarker, eofMarker, exitGate, doneMarker } = options;
	if (sigtermMarker !== undefined) {
		process.on("SIGTERM", () => {
			writeFileSync(sigtermMarker, "SIGTERM\n");
			if (!options.ignoreSigterm) process.exit(143);
		});
	}
	if (eofMarker === undefined && exitGate === undefined) return;
	process.stdin.once("end", () => {
		if (eofMarker !== undefined) writeFileSync(eofMarker, "eof\n");
		if (exitGate === undefined) return;
		void passGate(exitGate, "exit").then(() => {
			if (doneMarker !== undefined) writeFileSync(doneMarker, "done\n");
			process.exit(0);
		});
	});
}

function recordPid(pidFile: string | undefined): void {
	if (pidFile === undefined) return;
	writeFileSync(pidFile, `${process.pid}\n`);
}

function isNodeErrorCode(error: unknown, code: string): error is Error & { code: string } {
	return error instanceof Error && "code" in error && error.code === code;
}

main().catch((error: unknown) => {
	process.stderr.write(`${error instanceof Error ? error.stack : String(error)}\n`);
	process.exit(1);
});
