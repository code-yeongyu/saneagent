/**
 * One in-process multi-session host core for the senpi#7979 regressions: the real router, registry, event writer and
 * park record over `createCliRuntimeFactory` (the factory every production open builds its runtime with, persona
 * included), with a faux model. Two guest tools stand in for an embedding app's restricted surface.
 */
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { Type } from "typebox";
import { parseArgs } from "../../../src/cli/args.ts";
import type { ExtensionFactory } from "../../../src/core/extensions/types.ts";
import { createCliRuntimeFactory } from "../../../src/main.ts";
import type { RpcCommand } from "../../../src/modes/rpc/rpc-types.ts";
import { SessionCommandRouter } from "../../../src/modes/rpc/session-command-router.ts";
import { SessionEventWriter } from "../../../src/modes/rpc/session-event-writer.ts";
import { RpcSessionRegistry } from "../../../src/modes/rpc/session-registry.ts";

export const GUEST_PERSONA = { tools: ["reply_to_message"] } as const;

const cleanups: Array<() => Promise<void>> = [];

export async function cleanupPersonaHosts(): Promise<void> {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
}

export interface PersonaScratch {
	readonly root: string;
	readonly cwd: string;
	readonly otherCwd: string;
	readonly agentDir: string;
	readonly daemonDir: string;
	readonly sessionPath: string;
}

export async function personaScratch(): Promise<PersonaScratch> {
	const root = await mkdtemp(join(tmpdir(), "senpi-7979-"));
	cleanups.push(() => rm(root, { recursive: true, force: true }));
	const scratch = {
		root,
		cwd: join(root, "guest"),
		otherCwd: join(root, "elsewhere"),
		agentDir: join(root, "agent"),
		daemonDir: join(root, "daemon"),
		sessionPath: join(root, "guest.jsonl"),
	};
	for (const dir of [scratch.cwd, scratch.otherCwd, scratch.agentDir, scratch.daemonDir]) await mkdir(dir);
	return scratch;
}

const guestTools: ExtensionFactory = (pi) => {
	for (const name of ["reply_to_message", "send_message"])
		pi.registerTool({
			name,
			label: name,
			description: name,
			parameters: Type.Object({}),
			execute: async () => ({ content: [{ type: "text", text: "ok" }], details: {} }),
		});
};

type Record = { readonly [key: string]: unknown };

export type PersonaHost = Awaited<ReturnType<typeof personaHost>>;

/** A fresh host core: a second call over the same scratch is what a new host process sees of the files. */
export async function personaHost(scratch: PersonaScratch, extensions: readonly ExtensionFactory[] = []) {
	const faux = fauxProvider({ api: "faux7979", provider: "faux7979" });
	const model = faux.getModel();
	const parsed = parseArgs([
		"--mode",
		"rpc",
		"--multi-session",
		"--no-skills",
		"--no-context-files",
		"--provider",
		model.provider,
		"--model",
		model.id,
		"--api-key",
		"test-key",
	]);
	let now = 0;
	const registry = new RpcSessionRegistry({
		agentDir: scratch.agentDir,
		now: () => now,
		closeGraceMs: 1_000,
		createRuntime: createCliRuntimeFactory(
			{ parsed, cwd: scratch.cwd, agentDir: scratch.agentDir, appMode: "rpc" },
			{ extensionFactories: [(pi) => pi.registerProvider(faux.provider), guestTools, ...extensions] },
		),
	});
	const records: Record[] = [];
	const waiters = new Set<() => void>();
	const observe = (line: string): void => {
		records.push(JSON.parse(line) as Record);
		for (const waiter of waiters) waiter();
	};
	const writer = new SessionEventWriter(observe);
	writer.registerConnection("client", { writeRaw: observe, waitForBackpressure: async () => {} });
	const router = new SessionCommandRouter(
		registry,
		writer,
		{ cwd: scratch.cwd },
		undefined,
		{},
		{ handoverParkedDir: scratch.daemonDir, idleEvictionMs: 1, now: () => now },
	);
	let disposed = false;
	const dispose = async (): Promise<void> => {
		if (disposed) return;
		disposed = true;
		await router.dispose();
	};
	cleanups.push(dispose);
	let requests = 0;
	const recordWhere = (match: (record: Record) => boolean): Promise<Record> => {
		const found = records.find(match);
		if (found) return Promise.resolve(found);
		return new Promise((resolve) => {
			const waiter = (): void => {
				const hit = records.find(match);
				if (!hit) return;
				waiters.delete(waiter);
				resolve(hit);
			};
			waiters.add(waiter);
		});
	};
	const send = async (command: Record): Promise<Record> => {
		const id = `r${++requests}`;
		const direct = await writer.withConnection("client", () => router.handle({ ...command, id } as RpcCommand));
		await writer.flush();
		return (direct as Record | undefined) ?? (await recordWhere((record) => record.id === id));
	};
	const runtimeOf = (sessionId: string) => {
		const runtime = registry.peek(sessionId)?.runtime;
		if (runtime === undefined) throw new Error(`session ${sessionId} has no runtime on this host`);
		return runtime;
	};
	return {
		faux,
		registry,
		router,
		dispose,
		send,
		/** Opens a session and answers its handle, or throws with the refusal. */
		async open(command: Record): Promise<string> {
			const response = await send({ type: "open_session", ...command });
			if (response.success !== true) throw new Error(`open refused: ${JSON.stringify(response)}`);
			return (response.data as { sessionId: string }).sessionId;
		},
		activeTools: (sessionId: string): string[] => runtimeOf(sessionId).session.getActiveToolNames(),
		cwdOf: (sessionId: string): string => runtimeOf(sessionId).session.sessionManager.getCwd(),
		/** Sends one prompt with `responses` queued and settles once the session is idle again. */
		async prompt(sessionId: string, responses: AssistantMessage[]): Promise<void> {
			faux.setResponses(responses);
			const session = runtimeOf(sessionId).session;
			const idle = new Promise<void>((resolve) => {
				let started = false;
				const unsubscribe = session.subscribe((event) => {
					if (event.type === "agent_start") started = true;
					if (!started || event.type !== "agent_idle") return;
					unsubscribe();
					resolve();
				});
			});
			const accepted = await send({ type: "prompt", sessionId, message: "a delivery" });
			if (accepted.success === false) throw new Error(`prompt refused: ${JSON.stringify(accepted)}`);
			await idle;
		},
		/** The tool names the model was offered on its last request. */
		offeredTools: (): string[] => (faux.getCallLog().at(-1)?.context.tools ?? []).map((tool) => tool.name),
		/** The client's socket closes; a retained session stays open with no attachment. */
		async detach(): Promise<void> {
			writer.unregisterConnection("client");
			await router.releaseConnection("client");
			writer.registerConnection("client", { writeRaw: observe, waitForBackpressure: async () => {} });
		},
		/** The idle sweep parks every detached retained session (`session_parked { reason: "idle" }`). */
		async idleSweep(): Promise<void> {
			now += 10_000;
			const parked = recordWhere((record) => record.type === "session_parked");
			void router.sweepIdleSessions();
			await parked;
		},
	};
}
