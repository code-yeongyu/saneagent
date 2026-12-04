import { rm, writeFile } from "node:fs/promises";
import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ensureHost } from "../../../src/modes/rpc/host-ensure.ts";
import { handoffHost } from "../../../src/modes/rpc/host-handoff.ts";
import { startFakeModelServer, textFromContent } from "../../helpers/rpc-fake-model.ts";
import {
	GENERATION_HOST_ARGS,
	type GenerationScratch,
	generationEnv,
	generationScratch,
	JsonlPeer,
	openedSessionId,
	reapProcessesUnder,
	supervisorLaunch,
	waitForPidGone,
} from "../../helpers/rpc-generation-support.ts";
import { writeRpcModelsJson } from "../../helpers/rpc-hermetic.ts";

// senpi#8061 (follow-up to #8057): a prompt the host acknowledged with `queued` while its preflight still runs ends,
// across a generation handoff, either in the transcript the successor reopens or in an explicit failure to its client.

const MARKER = "hold-preflight-8061";
const PROMPT = `${MARKER} reach the successor`;

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
}, 120_000);

interface PreflightHold {
	readonly url: string;
	readonly entered: Promise<void>;
	release(): void;
}

/** The endpoint the test extension's `before_agent_start` awaits: the prompt's preflight is held until `release()`. */
async function startPreflightHold(): Promise<PreflightHold> {
	const entered = Promise.withResolvers<void>();
	const held: ServerResponse[] = [];
	let released = false;
	const server = createServer((_request, response) => {
		entered.resolve();
		if (released) response.end("released");
		else held.push(response);
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	cleanups.push(async () => {
		server.closeAllConnections();
		await new Promise<void>((resolve) => server.close(() => resolve()));
	});
	return {
		url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/`,
		entered: entered.promise,
		release() {
			released = true;
			for (const response of held.splice(0)) response.end("released");
		},
	};
}

interface PreflightRig {
	readonly qa: GenerationScratch;
	readonly firstPid: number;
	connect(): Promise<JsonlPeer>;
	handoff(): Promise<void>;
}

async function startRig(label: string, hold: PreflightHold, graceMs: number): Promise<PreflightRig> {
	const fake = await startFakeModelServer();
	const qa = generationScratch(label);
	const peers: JsonlPeer[] = [];
	cleanups.push(async () => {
		for (const peer of peers) peer.destroy();
		await fake.close();
		await reapProcessesUnder(qa.root);
		await rm(qa.root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
	});
	writeRpcModelsJson(qa.agentDir, fake.origin);
	const extension = join(qa.root, "hold-preflight.ts");
	await writeFile(
		extension,
		`export default function (pi) {
	pi.on("before_agent_start", async (event) => {
		if (event.prompt.includes(${JSON.stringify(MARKER)})) await (await fetch(${JSON.stringify(hold.url)})).text();
	});
}
`,
	);
	const hostArgs = [...GENERATION_HOST_ARGS, "--extension", extension];
	const env = { ...generationEnv(qa), SENPI_RPC_HANDOFF_GRACE_MS: String(graceMs) };
	const first = await ensureHost({
		socket: qa.socket,
		agentDir: qa.agentDir,
		hostArgs,
		env,
		// Long enough that only the drain under test can end the first generation.
		policy: { idleExitMs: 600_000 },
		_test: { readinessTimeoutMs: 60_000, launch: supervisorLaunch },
	});
	return {
		qa,
		firstPid: first.pid,
		async connect() {
			const peer = await JsonlPeer.connect(qa.socket);
			peers.push(peer);
			return peer;
		},
		async handoff() {
			const result = await handoffHost({
				socket: qa.socket,
				agentDir: qa.agentDir,
				hostArgs,
				env,
				_test: { launch: supervisorLaunch, readinessTimeoutMs: 60_000 },
			});
			if (result.action !== "handoff") throw new Error(`handoff refused: ${JSON.stringify(result)}`);
		},
	};
}

/** Sends the prompt, holds it in preflight past its `queued` acknowledgement, and hands the endpoint off. */
async function promptHeldAcrossHandoff(rig: PreflightRig, hold: PreflightHold) {
	const client = await rig.connect();
	const sessionPath = join(rig.qa.sessionDir, "acked.jsonl");
	const sessionId = openedSessionId(
		await client.request({ id: "open", type: "open_session", cwd: rig.qa.cwd, sessionPath }),
	);
	// The drain pass that parks this idle session judges the prompt's session in the same step.
	const idle = openedSessionId(
		await client.request({
			id: "open-idle",
			type: "open_session",
			cwd: rig.qa.cwd,
			sessionPath: join(rig.qa.sessionDir, "idle.jsonl"),
		}),
	);
	client.send({ id: "prompt", type: "prompt", sessionId, message: PROMPT });
	await client.waitFor((record) => record.type === "queued" && record.for_request === "prompt");
	await hold.entered;
	await rig.handoff();
	expect(
		await client.waitFor((record) => record.type === "session_closed" && record.sessionId === idle, 60_000),
	).toMatchObject({ reason: "handoff_parked" });
	return { client, sessionId, sessionPath };
}

async function userTextsOnSuccessor(rig: PreflightRig, sessionPath: string): Promise<string[]> {
	const next = await rig.connect();
	const sessionId = openedSessionId(
		await next.request({ id: "reopen", type: "open_session", cwd: rig.qa.cwd, sessionPath }),
	);
	const answer = await next.request({ id: "messages", type: "get_messages", sessionId });
	const { messages } = answer.data as { messages: Array<{ role: string; content: unknown }> };
	return messages.filter((message) => message.role === "user").map((message) => textFromContent(message.content));
}

describe.skipIf(process.platform === "win32")("senpi#8061 an acknowledged prompt across a handoff", () => {
	it("lands a prompt acknowledged during its preflight in the session the successor reopens", async () => {
		const hold = await startPreflightHold();
		const rig = await startRig("8061-land", hold, 600_000);
		const { client, sessionId, sessionPath } = await promptHeldAcrossHandoff(rig, hold);

		hold.release();

		expect(
			await client.waitFor((record) => record.type === "response" && record.id === "prompt", 30_000),
		).toMatchObject({ success: true, data: { disposition: "started" } });
		expect(
			await client.waitFor((record) => record.type === "session_closed" && record.sessionId === sessionId, 60_000),
		).toMatchObject({ reason: "handoff_parked" });
		expect(await waitForPidGone(rig.firstPid, 45_000)).toBe(true);
		expect(await userTextsOnSuccessor(rig, sessionPath)).toContain(PROMPT);
	}, 180_000);

	it("fails a prompt whose preflight outlives the handoff grace and still hands the session over", async () => {
		const hold = await startPreflightHold();
		const rig = await startRig("8061-fail", hold, 2_000);
		const { client, sessionId, sessionPath } = await promptHeldAcrossHandoff(rig, hold);

		// The hold is never released: the preflight hangs for good.
		expect(
			await client.waitFor((record) => record.type === "response" && record.id === "prompt", 30_000),
		).toMatchObject({ success: false, errorCode: "handoff_preflight_expired" });
		expect(
			await client.waitFor((record) => record.type === "session_closed" && record.sessionId === sessionId, 30_000),
		).toMatchObject({ reason: "handoff_parked" });
		expect(await waitForPidGone(rig.firstPid, 45_000)).toBe(true);
		expect(await userTextsOnSuccessor(rig, sessionPath)).not.toContain(PROMPT);
	}, 180_000);
});
