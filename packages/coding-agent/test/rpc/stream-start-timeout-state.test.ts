/**
 * Session state carries the effective provider stream-start timeout (`streamStartTimeoutMs`, capability
 * `stream_start_timeout_state`), so a client can bound a silent run by the engine's own clock. Wire contract:
 * the value the session's next request runs with, from `retry.provider.streamStartTimeoutMs` through the SDK,
 * 0 when the guard is off. Records go through the multi-session host's own dispatch with a faux provider.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxProvider } from "@earendil-works/pi-ai/compat";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parseArgs } from "../../src/cli/args.ts";
import { DEFAULT_STREAM_START_TIMEOUT_MS } from "../../src/core/settings-manager.ts";
import { createCliRuntimeFactory } from "../../src/main.ts";
import { createHostCore } from "../../src/modes/rpc/multi-session-host.ts";
import { SessionEventWriter } from "../../src/modes/rpc/session-event-writer.ts";
import { createIdentityHarness } from "../suite/rpc-client-identity-harness.ts";

type WireRecord = Record<string, unknown>;
type State = { streamStartTimeoutMs?: unknown };

const LEAN_ARGS = ["--mode", "rpc", "--multi-session", "--no-extensions", "--no-skills", "--no-context-files"];
const CAPABILITY = "stream_start_timeout_state";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
	vi.unstubAllEnvs();
});

async function startHost(retry: WireRecord | undefined) {
	const scratch = mkdtempSync(join(tmpdir(), "senpi-sst-"));
	const cwd = join(scratch, "cwd");
	const agentDir = join(scratch, "agent");
	for (const dir of [cwd, agentDir]) mkdirSync(dir);
	writeFileSync(
		join(agentDir, "settings.json"),
		JSON.stringify({ defaultProvider: "faux", defaultModel: "faux-1", ...(retry ? { retry } : {}) }),
	);
	for (const name of ["SENPI_CODING_AGENT_DIR", "OMO_CODING_AGENT_DIR"]) vi.stubEnv(name, agentDir);
	for (const name of ["OMO_RPC_SOCKET_PATH", "OMO_RPC_SOCKET", "SENPI_RPC_SOCKET", "PI_RPC_SOCKET"])
		vi.stubEnv(name, undefined);
	const faux = fauxProvider({ models: [{ id: "faux-1", reasoning: false, contextWindow: 128_000 }] });
	const writer = new SessionEventWriter(() => {});
	const answers = new Map<string, (record: WireRecord) => void>();
	writer.registerConnection("client", {
		writeRaw: (line) => {
			const record = JSON.parse(line) as WireRecord;
			if (record.type === "response" && typeof record.id === "string") answers.get(record.id)?.(record);
		},
		waitForBackpressure: async () => {},
	});
	const core = createHostCore(
		{
			agentDir,
			cwd,
			permissionPreset: "full-access",
			createRuntime: createCliRuntimeFactory(
				{ parsed: parseArgs(LEAN_ARGS), cwd, agentDir, appMode: "rpc" },
				{ extensionFactories: [(pi) => pi.registerProvider(faux.provider)] },
			),
		},
		writer,
		[],
	);
	cleanups.push(async () => {
		await core.router.dispose();
		writer.unregisterConnection("client");
		rmSync(scratch, { recursive: true, force: true });
	});
	let serial = 0;
	return async (command: WireRecord): Promise<WireRecord> => {
		const id = `sst-${++serial}`;
		const answer = Promise.withResolvers<WireRecord>();
		answers.set(id, answer.resolve);
		await writer.withConnection("client", () => core.handle(JSON.stringify({ ...command, id })));
		return answer.promise;
	};
}

describe("session state carries the effective streamStartTimeoutMs", () => {
	it.each([
		{ name: "a configured bound", retry: { provider: { streamStartTimeoutMs: 45_000 } }, expected: 45_000 },
		{ name: "a disabled guard as 0", retry: { provider: { streamStartTimeoutMs: 0 } }, expected: 0 },
		{ name: "the default when unset", retry: undefined, expected: DEFAULT_STREAM_START_TIMEOUT_MS },
	])("open_session.state and get_state answer $name", async ({ retry, expected }) => {
		const send = await startHost(retry);

		const opened = (await send({ type: "open_session" })).data as { sessionId: string; state: State };
		const state = (await send({ type: "get_state", sessionId: opened.sessionId })).data as State;

		expect(opened.state.streamStartTimeoutMs).toBe(expected);
		expect(state.streamStartTimeoutMs).toBe(expected);
	});

	it("advertises stream_start_timeout_state on a multi-session host", async () => {
		const send = await startHost(undefined);

		const info = (await send({ type: "get_protocol_info" })).data as { capabilities: string[] };

		expect(info.capabilities).toContain(CAPABILITY);
	});

	it("reads the agent's value live on a classic connection and advertises the capability there", async () => {
		const fixture = await createIdentityHarness();
		cleanups.push(() => fixture.cleanup());
		await fixture.session.bindExtensions({ mode: "rpc" });
		const client = fixture.bind();

		// The interactive settings handler reassigns the agent's bound mid-session; state follows it.
		fixture.session.agent.streamStartTimeoutMs = 12_000;
		const changed = (await client.send({ type: "get_state" })).data as State;
		fixture.session.agent.streamStartTimeoutMs = undefined;
		const disabled = (await client.send({ type: "get_state" })).data as State;
		const info = (await client.send({ type: "get_protocol_info" })).data as { capabilities: string[] };

		expect(changed.streamStartTimeoutMs).toBe(12_000);
		expect(disabled.streamStartTimeoutMs).toBe(0);
		expect(info.capabilities).toContain(CAPABILITY);
	});
});
