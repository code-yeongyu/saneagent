/**
 * The real multi-session host core (registry, router, writer) over the real `createCliRuntimeFactory`, so each
 * session's tools, prompt and extensions are resolved exactly as in a daemon-opened session (oh-my-openagent#13057,
 * senpi#7944). Only the model is faked: it records every request, so a test reads the tools and the system prompt
 * a turn actually sent.
 */
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Context } from "@earendil-works/pi-ai";
import {
	type FauxCallLogEntry,
	type FauxResponseStep,
	fauxAssistantMessage,
	fauxProvider,
	fauxToolCall,
} from "@earendil-works/pi-ai/providers/faux";
import { parseArgs } from "../../../src/cli/args.ts";
import type { ExtensionFactory } from "../../../src/core/extensions/types.ts";
import { createCliRuntimeFactory } from "../../../src/main.ts";
import type { RpcCommand } from "../../../src/modes/rpc/rpc-types.ts";
import { SessionCommandRouter } from "../../../src/modes/rpc/session-command-router.ts";
import { SessionEventWriter } from "../../../src/modes/rpc/session-event-writer.ts";
import { RpcSessionRegistry } from "../../../src/modes/rpc/session-registry.ts";

export type WireRecord = Record<string, unknown> & { id?: string; type?: string; sessionId?: string };

export interface PersonaHostOptions {
	/** Extra host argv, after the model flags. */
	readonly hostFlags?: readonly string[];
	/** Load the host's own context files and skills; by default the host runs `--no-skills --no-context-files`. */
	readonly hostContext?: boolean;
	/** Extensions every session on the host loads, beside the faux provider. */
	readonly extensionFactories?: readonly ExtensionFactory[];
}

export type PersonaHost = Awaited<ReturnType<typeof personaHost>>;

/** A host in a scratch tree: `home/project` is the cwd (so the cwd's ancestor walk reaches `home`), `agent` the agent dir. */
export async function personaHost(disposers: Array<() => Promise<void>>, options: PersonaHostOptions = {}) {
	const scratch = await mkdtemp(join(tmpdir(), "senpi-persona-host-"));
	const home = join(scratch, "home");
	const cwd = join(home, "project");
	const agentDir = join(scratch, "agent");
	await mkdir(cwd, { recursive: true });
	await mkdir(agentDir);
	const faux = fauxProvider({ api: "fauxpersona", provider: "fauxpersona" });
	const model = faux.getModel();
	const parsed = parseArgs([
		"--mode",
		"rpc",
		"--multi-session",
		...(options.hostContext === true ? [] : ["--no-skills", "--no-context-files"]),
		"--provider",
		model.provider,
		"--model",
		model.id,
		"--api-key",
		"faux-key",
		...(options.hostFlags ?? []),
	]);
	const registry = new RpcSessionRegistry({
		agentDir,
		createRuntime: createCliRuntimeFactory(
			{ parsed, cwd, agentDir, appMode: "rpc" },
			{ extensionFactories: [(pi) => pi.registerProvider(faux.provider), ...(options.extensionFactories ?? [])] },
		),
		closeGraceMs: 1_000,
	});
	const records: WireRecord[] = [];
	const idleWaiters = new Map<string, () => void>();
	const observe = (line: string): void => {
		const record = JSON.parse(line) as WireRecord;
		records.push(record);
		if (record.type === "agent_idle" && record.sessionId !== undefined) idleWaiters.get(record.sessionId)?.();
	};
	const writer = new SessionEventWriter(observe);
	writer.registerConnection("client", { writeRaw: observe, waitForBackpressure: async () => {} });
	const router = new SessionCommandRouter(registry, writer, { cwd });
	let serial = 0;
	const send = async (command: Record<string, unknown>): Promise<WireRecord | undefined> => {
		const id = `req-${++serial}`;
		const direct = await writer.withConnection("client", () => router.handle({ ...command, id } as RpcCommand));
		await writer.flush();
		return (direct as WireRecord | undefined) ?? records.find((record) => record.id === id);
	};
	disposers.push(async () => {
		await router.dispose();
		await rm(scratch, { recursive: true, force: true });
	});
	const requestsOfTurn = async (
		sessionId: string,
		responses: FauxResponseStep[],
	): Promise<readonly FauxCallLogEntry[]> => {
		const firstCall = faux.getCallLog().length;
		faux.setResponses(responses);
		const idle = new Promise<void>((resolve, reject) => {
			const timer = setTimeout(() => reject(new Error(`no agent_idle for ${sessionId} within 30s`)), 30_000);
			idleWaiters.set(sessionId, () => {
				clearTimeout(timer);
				resolve();
			});
		});
		const prompted = await send({ type: "prompt", sessionId, message: "go" });
		if (prompted?.success === false) throw new Error(`prompt failed: ${String(prompted.error)}`);
		await idle;
		idleWaiters.delete(sessionId);
		const requests = faux.getCallLog().slice(firstCall);
		if (requests.length === 0) throw new Error("the turn sent no request");
		return requests;
	};
	return {
		scratch,
		home,
		cwd,
		agentDir,
		send,
		async open(fields: Record<string, unknown> = {}): Promise<string> {
			const opened = await send({ type: "open_session", cwd, ...fields });
			const sessionId = (opened?.data as { sessionId?: string } | undefined)?.sessionId;
			if (!sessionId) throw new Error(`open_session failed: ${JSON.stringify(opened)}`);
			return sessionId;
		},
		session(sessionId: string) {
			const session = registry.peek(sessionId)?.runtime?.session;
			if (!session) throw new Error(`no live session ${sessionId}`);
			return session;
		},
		/** One turn whose model calls `tool` with `args`; resolves with every request the turn sent. */
		async toolTurn(sessionId: string, tool: string, args: Record<string, string>): Promise<readonly Context[]> {
			const requests = await requestsOfTurn(sessionId, [
				fauxAssistantMessage([fauxToolCall(tool, args, { id: "call-1" })], { stopReason: "toolUse" }),
				fauxAssistantMessage("done"),
			]);
			return requests.map((request) => request.context);
		},
		/** One turn whose model calls `tool` with `args`; resolves with the tool names its first request offered. */
		async turn(sessionId: string, tool: string, args: Record<string, string>): Promise<readonly string[]> {
			const [request] = await this.toolTurn(sessionId, tool, args);
			return (request?.tools ?? []).map((offeredTool) => offeredTool.name);
		},
		/** One text-only turn; resolves with the system prompt its request sent. */
		async systemPromptSent(sessionId: string): Promise<string> {
			const [request] = await requestsOfTurn(sessionId, [fauxAssistantMessage("done")]);
			return request?.context.systemPrompt ?? "";
		},
		/** One text-only turn; resolves with the stream options its request reached the provider with. */
		async optionsSent(sessionId: string): Promise<FauxCallLogEntry["options"]> {
			const [request] = await requestsOfTurn(sessionId, [fauxAssistantMessage("done")]);
			return request?.options;
		},
	};
}
