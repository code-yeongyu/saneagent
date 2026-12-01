/**
 * The liveness verdict `classifyEndpointLiveness`: routable only on an answer from a recorded
 * instance, dead only when every recorded process is provably gone (pid gone, or the pid now has another
 * start time), and live_unresponsive for everything else - within the `tui` budget for a terminal that
 * accepts a connection and never answers. Sockets and registrations are the test's own; no host runs.
 */
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { classifyEndpointLiveness, TUI_PROBE_TIMEOUT_MS } from "../../src/modes/rpc/host-endpoint-liveness.ts";
import { processIsLive } from "../../src/utils/process-identity.ts";
import { endpointScratch } from "../helpers/rpc-host-endpoint-scratch.ts";
import { exitedPid } from "../helpers/rpc-host-gc-fixtures.ts";
import {
	answeringSocket,
	closeRegistryFixtures,
	liveRecord,
	registered,
	silentSocket,
} from "./rpc-endpoint-registry-fixtures.ts";

afterEach(closeRegistryFixtures, 180_000);

describe.skipIf(process.platform === "win32")("liveness verdict", () => {
	it("is routable only when the answering instance is one the directory recorded", async () => {
		const qa = endpointScratch("route");
		await answeringSocket(qa.legacy, "gen-a");
		const paths = await registered(qa.agentDir, qa.legacy, "rpc_host", await liveRecord(), "gen-a");
		const entry = { socket: qa.legacy, dir: paths.dir, endpoint_kind: "rpc_host" } as const;
		expect(await classifyEndpointLiveness(entry)).toBe("routable");

		await answeringSocket(qa.shard, "someone-else");
		const other = await registered(qa.agentDir, qa.shard, "rpc_host", await liveRecord(), "gen-a");
		expect(await classifyEndpointLiveness({ socket: qa.shard, dir: other.dir, endpoint_kind: "rpc_host" })).toBe(
			"live_unresponsive",
		);
	});

	it("calls a silent endpoint live_unresponsive while its recorded process runs, within the tui budget", async () => {
		const qa = endpointScratch("mute");
		const socket = join(qa.root, "rpc", "tui", "t-mute.sock");
		const witness = join(qa.root, "rpc", "witness.sock");
		const terminal = await silentSocket(socket);
		const paths = await registered(qa.agentDir, socket, "tui", await liveRecord());
		const host = await silentSocket(witness);
		const hostPaths = await registered(qa.agentDir, witness, "rpc_host", await liveRecord());

		// A host endpoint granted the same 60 s is the witness: the tui probe hangs up while it is still open, so the
		// tui verdict came from the tui budget, an ordering a loaded runner cannot flip (senpi#7923). A probe never
		// ends before its budget, so the lower bound cannot fail under load either.
		const started = Date.now();
		const verdict = classifyEndpointLiveness({ socket, dir: paths.dir, endpoint_kind: "tui" }, { timeoutMs: 60_000 });
		const hostVerdict = classifyEndpointLiveness(
			{ socket: witness, dir: hostPaths.dir, endpoint_kind: "rpc_host" },
			{ timeoutMs: 60_000 },
		);
		const [terminalProbe, hostProbe] = await Promise.all([terminal.accepted, host.accepted]);
		await terminalProbe.hungUp;
		const elapsed = Date.now() - started;
		expect(hostProbe.open()).toBe(true);
		hostProbe.close();

		expect(await verdict).toBe("live_unresponsive");
		expect(await hostVerdict).toBe("live_unresponsive");
		expect(elapsed).toBeGreaterThanOrEqual(TUI_PROBE_TIMEOUT_MS - 50);
	});

	it("calls an endpoint dead only when its recorded pid is gone or now names another process", async () => {
		const qa = endpointScratch("dead");
		const exited = await exitedPid();
		expect(processIsLive(exited)).toBe(false);
		const gonePid = await registered(qa.agentDir, qa.legacy, "tui", { pid: exited, processStartTime: "whenever" });
		const recycled = await registered(qa.agentDir, qa.shard, "tui", {
			pid: process.pid,
			processStartTime: "Thu Jan  1 00:00:00 1970",
		});

		expect(await classifyEndpointLiveness({ socket: qa.legacy, dir: gonePid.dir, endpoint_kind: "tui" })).toBe(
			"dead",
		);
		expect(await classifyEndpointLiveness({ socket: qa.shard, dir: recycled.dir, endpoint_kind: "tui" })).toBe(
			"dead",
		);
	});
});
