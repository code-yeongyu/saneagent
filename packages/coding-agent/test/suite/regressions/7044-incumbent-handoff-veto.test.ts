// Regression for senpi issue #7044: the older-engine refusal of #7018 ran only in the REQUESTER of a handoff, so a
// client released before it took a newer host with a plain `host handoff` and moved every session to its older
// engine. The running host now decides: it answers `admit_handoff` for the successor engine a requester states, refuses
// an older or unordered one (and a request that states none), and keeps its pid and sessions. A client from before
// the fix reads `generation_handoff` before it spawns or signals anything; a host that admits its handoffs no longer
// advertises it, so that client refuses `handoff_unsupported` on its own.
import { rm } from "node:fs/promises";
import { afterEach, describe, expect, it } from "vitest";
import {
	type EngineBuildIdentity,
	engineBuildIdentity,
	engineBuildIdentityFrom,
} from "../../../src/core/engine-build-identity.ts";
import { handoffHost } from "../../../src/modes/rpc/host-handoff.ts";
import { signalGeneration } from "../../../src/modes/rpc/host-stop.ts";
import {
	generationEnv,
	type JsonlPeer,
	openedSessionId,
	processAlive,
	reapProcessesUnder,
	supervisorLaunch,
	waitForPidGone,
} from "../../helpers/rpc-generation-support.ts";
import { connect, dataOf, type HandoverRig, startHandoverRig } from "../../helpers/rpc-idle-handover-support.ts";
import { probeSandboxHost } from "../../helpers/rpc-sandbox-host.ts";

const OLDER: EngineBuildIdentity = engineBuildIdentityFrom({ version: "2000.1.1" });
const NEWER: EngineBuildIdentity = engineBuildIdentityFrom({ version: "2999.1.1" });
// senpi#7040: a compiled omo 5.1.78 states its omo version as its engine ([5,1,78,0,0]); it is never proven not older.
const OMO_VERSION: EngineBuildIdentity = engineBuildIdentityFrom({ version: "5.1.78" });

function admitHandoff(engine: EngineBuildIdentity | undefined, extra: Record<string, unknown> = {}) {
	return {
		id: `admit-${Math.random().toString(36).slice(2)}`,
		type: "admit_handoff",
		...(engine !== undefined && { successor_engine: { text: engine.text, ordinal: engine.ordinal } }),
		...extra,
	};
}

const rigs: HandoverRig[] = [];
const peers: JsonlPeer[] = [];
const pids: number[] = [];

afterEach(async () => {
	for (const peer of peers.splice(0)) peer.destroy();
	for (const pid of pids.splice(0)) if (signalGeneration(pid, "SIGKILL")) await waitForPidGone(pid, 20_000);
	for (const rig of rigs.splice(0)) {
		await reapProcessesUnder(rig.qa.root);
		await rm(rig.qa.root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
	}
}, 120_000);

async function rig(label: string): Promise<HandoverRig> {
	const started = await startHandoverRig(label);
	rigs.push(started);
	pids.push(started.firstPid);
	return started;
}

describe.skipIf(process.platform === "win32")("the running host admits or refuses a handoff itself", () => {
	it.each([
		["an older engine", OLDER],
		["an engine stated as an omo version", OMO_VERSION],
		["no engine at all", undefined],
	])("refuses a successor on %s and keeps its pid and sessions", async (_label, engine) => {
		const host = await rig("veto");
		const caller = await connect(host, peers);
		const sessionId = openedSessionId(await caller.request({ id: "open", type: "open_session", cwd: host.qa.cwd }));

		const answer = dataOf(await caller.request(admitHandoff(engine)));

		expect(answer).toMatchObject({ refused: "older_engine" });
		expect(answer.detail).toEqual(expect.any(String));
		const after = await probeSandboxHost(host.qa);
		expect(after?.instanceId).toBe(host.instanceId);
		expect(processAlive(host.firstPid)).toBe(true);
		expect(await caller.request({ id: "state", type: "get_state", sessionId })).toMatchObject({ success: true });
	});

	it("admits a newer or equal successor, and an older one only with allow_downgrade", async () => {
		const host = await rig("admit");
		const caller = await connect(host, peers);

		expect(dataOf(await caller.request(admitHandoff(NEWER)))).toMatchObject({ admitted: true });
		expect(dataOf(await caller.request(admitHandoff(engineBuildIdentity())))).toMatchObject({ admitted: true });
		expect(dataOf(await caller.request(admitHandoff(OLDER, { allow_downgrade: true })))).toMatchObject({
			admitted: true,
		});
	});

	it("advertises handoff_admission, not the generation_handoff a client from before the fix acts on", async () => {
		const host = await rig("caps");

		const capabilities = (await probeSandboxHost(host.qa))?.capabilities ?? [];

		expect(capabilities).toContain("handoff_admission");
		expect(capabilities).not.toContain("generation_handoff");
	});

	it("still hands off to a newer engine through the admission", async () => {
		const host = await rig("legit");

		const result = await handoffHost({
			socket: host.qa.socket,
			agentDir: host.qa.agentDir,
			hostArgs: [...host.buildB.hostArgs],
			env: generationEnv(host.qa),
			successorEngine: NEWER,
			_test: { launch: supervisorLaunch, readinessTimeoutMs: 20_000 },
		});

		expect(result).toMatchObject({ action: "handoff" });
		if (result.action === "handoff") pids.push(result.pid);
		expect((await probeSandboxHost(host.qa))?.instanceId).not.toBe(host.instanceId);
	});
});
