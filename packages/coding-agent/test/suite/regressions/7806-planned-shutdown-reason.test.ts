import { type ChildProcess, spawn } from "node:child_process";
import { on, once } from "node:events";
import { readFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { HostShutdownReason } from "../../../src/contracts/host-shutdown-reason.ts";
import {
	createDaemonDirectories,
	createHostDaemonPaths,
	generationPaths,
} from "../../../src/modes/rpc/host-daemon-paths.ts";
import { writeHostRegistration } from "../../../src/modes/rpc/host-daemon-registration.ts";
import { type HostLifetimeOwner, writeHostOwner, writeHostSettings } from "../../../src/modes/rpc/host-daemon-state.ts";
import { HOST_IDLE_EXIT_MS_ENV } from "../../../src/modes/rpc/host-lifecycle-policy.ts";
import { stopHost } from "../../../src/modes/rpc/host-stop.ts";
import { hostLaunchProfile } from "../../../src/modes/rpc/protocol-identity.ts";
import { readProcessStartTime } from "../../../src/utils/process-identity.ts";
import { SHUTDOWN_REASON_FILE_ENV } from "../../helpers/record-shutdown-reason.ts";
import { type GenerationScratch, generationEnv, generationScratch } from "../../helpers/rpc-generation-support.ts";
import { hostSpawnEnv } from "../../helpers/rpc-host-spawn-env.ts";

// senpi#7806: the supervisor decides every planned end of a generation, and its embedder (omo's host exit record) reads
// the reason in the same process. Each trigger is injected against the real supervisor and host: the supervisor clock is
// test-driven, the owner is a process the test ends, and stop, drain and signals are the ones the engine sends.

const OWNER_FIXTURE = join(import.meta.dirname, "../../fixtures/rpc-owner-review-clock.ts");
const CLOCK_FIXTURE = join(import.meta.dirname, "../../fixtures/rpc-lifecycle-clock.ts");
const HOST_ARGS = ["--mode", "rpc", "--multi-session", "--no-extensions", "--no-skills", "--no-prompt-templates"];
const roots: GenerationScratch[] = [];
const children: ChildProcess[] = [];

afterEach(async () => {
	for (const child of children.splice(0)) {
		if (child.exitCode !== null || child.signalCode !== null) continue;
		const exited = once(child, "exit");
		child.kill("SIGKILL");
		await exited;
	}
	for (const qa of roots.splice(0)) await rm(qa.root, { recursive: true, force: true });
}, 30_000);

function launch(fixture: string, args: string[], env: NodeJS.ProcessEnv) {
	const child = spawn(process.execPath, [fixture, ...args], { env, stdio: ["ignore", "ignore", "inherit", "ipc"] });
	children.push(child);
	const seen: Record<string, unknown>[] = [];
	child.on("message", (value: unknown) => {
		if (typeof value === "object" && value !== null) seen.push({ ...value });
	});
	const exited = once(child, "exit") as Promise<[number | null, NodeJS.Signals | null]>;
	// Subscribed before any trigger; the per-test timeout bounds the wait.
	const wait = async (type: string, after = 0): Promise<Record<string, unknown>> => {
		const found = seen.slice(after).find((record) => record.type === type);
		if (found) return found;
		for await (const [value] of on(child, "message")) {
			if (typeof value === "object" && value !== null && "type" in value && value.type === type)
				return value as Record<string, unknown>;
		}
		throw new Error(`fixture closed before ${type}`);
	};
	return { child, exited, wait, seen };
}

function reasonOf(qa: GenerationScratch): HostShutdownReason | null {
	return JSON.parse(readFileSync(join(qa.root, "shutdown-reason.json"), "utf8")) as HostShutdownReason | null;
}

async function ownedSupervisor(label: string, owned: boolean) {
	const qa = generationScratch(label);
	roots.push(qa);
	const env = {
		...hostSpawnEnv(),
		...generationEnv(qa),
		SENPI_CODING_AGENT_DIR: qa.agentDir,
		[SHUTDOWN_REASON_FILE_ENV]: join(qa.root, "shutdown-reason.json"),
	};
	const owner = owned ? launch(OWNER_FIXTURE, ["owner"], env) : undefined;
	const identity = owner ? ((await owner.wait("owner")).owner as HostLifetimeOwner) : null;
	const paths = createHostDaemonPaths({ socket: qa.socket, agentDir: qa.agentDir });
	await createDaemonDirectories(paths);
	const instanceId = `reason-${label}`;
	await writeHostSettings(paths, {
		socket: qa.socket,
		capabilities: [],
		coldStart: "transient",
		idleExitMs: 60_000,
		generation: 0,
		instanceId,
	});
	const generation = generationPaths(paths, instanceId);
	await writeHostOwner(generation.dir, identity);
	const supervisor = launch(
		OWNER_FIXTURE,
		["supervisor", qa.socket, qa.agentDir, generation.dir, String(identity?.pid ?? 0), "normal"],
		{ ...env, SENPI_RPC_HOST_INSTANCE_ID: instanceId },
	);
	const pid = supervisor.child.pid;
	if (pid === undefined) throw new Error("no supervisor pid");
	await writeHostRegistration(paths, {
		record: { pid, processStartTime: (await readProcessStartTime(pid)) ?? null },
		socket: qa.socket,
		instanceId,
		generation: 0,
		launchProfileId: hostLaunchProfile(HOST_ARGS, process.cwd()).profile_id,
	});
	await supervisor.wait("ready");
	// The owner check is single-flight: the next tick may only land once this one's check has answered.
	const tick = async (now: number) => {
		const checked = supervisor.wait("checked", supervisor.seen.length);
		supervisor.child.send({ now, tick: true });
		return checked;
	};
	const endOwner = async () => {
		if (!owner) throw new Error("no owner");
		owner.child.send("exit");
		await owner.exited;
	};
	return { qa, supervisor, tick, endOwner };
}

describe.skipIf(process.platform === "win32")("planned shutdown reason (senpi#7806)", () => {
	it("reports idle when the idle window elapses", async () => {
		const qa = generationScratch("idle");
		roots.push(qa);
		const supervisor = launch(CLOCK_FIXTURE, [qa.socket, qa.agentDir], {
			...hostSpawnEnv(),
			...generationEnv(qa),
			SENPI_CODING_AGENT_DIR: qa.agentDir,
			[HOST_IDLE_EXIT_MS_ENV]: "800",
			[SHUTDOWN_REASON_FILE_ENV]: join(qa.root, "shutdown-reason.json"),
		});
		await supervisor.wait("ready");
		supervisor.child.send({ now: 0, tick: true });
		supervisor.child.send({ now: 800, tick: true });
		expect(await supervisor.exited).toEqual([0, null]);
		expect(reasonOf(qa)).toMatchObject({ role: "supervisor", kind: "idle", exitCode: 0 });
	}, 60_000);

	it("reports owner_gone when the lifetime owner dies and its grace elapses", async () => {
		const r = await ownedSupervisor("owner", true);
		await r.endOwner();
		expect((await r.tick(0)).exit).toBe(false);
		expect((await r.tick(2_000)).exit).toBe(true);
		expect(await r.supervisor.exited).toEqual([0, null]);
		expect(reasonOf(r.qa)).toMatchObject({ role: "supervisor", kind: "owner_gone", exitCode: 0 });
	}, 60_000);

	it("reports handoff when a drain ends the generation", async () => {
		const r = await ownedSupervisor("drain", false);
		r.supervisor.child.kill("SIGUSR1");
		expect(await r.supervisor.exited).toEqual([0, null]);
		expect(reasonOf(r.qa)).toMatchObject({ role: "supervisor", kind: "handoff", exitCode: 0 });
	}, 60_000);

	it("reports stop_request, naming the stop, when host stop ends the generation", async () => {
		const r = await ownedSupervisor("stop", false);
		expect(await stopHost({ socket: r.qa.socket, agentDir: r.qa.agentDir, force: true })).toMatchObject({
			action: "stopped",
		});
		expect(await r.supervisor.exited).toEqual([143, null]);
		expect(reasonOf(r.qa)).toMatchObject({
			role: "supervisor",
			kind: "stop_request",
			detail: "operator_stop",
			requestedBy: "stop",
			exitCode: 143,
		});
	}, 60_000);

	it("reports a bare signal nobody announced as signal", async () => {
		const r = await ownedSupervisor("signal", false);
		r.supervisor.child.kill("SIGTERM");
		expect(await r.supervisor.exited).toEqual([143, null]);
		expect(reasonOf(r.qa)).toMatchObject({
			role: "supervisor",
			kind: "signal",
			detail: "signal:SIGTERM",
			exitCode: 143,
		});
	}, 60_000);
});
