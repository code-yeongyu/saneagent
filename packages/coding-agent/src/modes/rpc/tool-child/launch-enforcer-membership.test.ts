// senpi#3566 todo 4 (Windows half): job membership for the commands senpi records, and a `breakaway` that contradicts
// the ledgered containment ends the generation as a containment violation (security contract). senpi#4230: the job
// lets every process its members start leave silently, so a recorded command is a member only once it is assigned.
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { DescendantsLedger, LaunchLog } from "./descendants.ts";
import { type BarrierViolation, LaunchEnforcer } from "./launch-enforcer.ts";
import type { LaunchContainment, ToolChildMessageOf } from "./protocol.ts";

const roots: Array<{ root: string; log: LaunchLog }> = [];
afterEach(async () => {
	for (const { root, log } of roots.splice(0)) {
		await log.settled();
		await rm(root, { recursive: true, force: true });
	}
});

type Adopt = (pid: number) => "assigned" | "exited";

async function rig(adoptMember?: Adopt, sendAck: (launchId: string) => void = () => {}) {
	const root = await mkdtemp(join(tmpdir(), "tlm-"));
	const log = new LaunchLog(join(root, "launches.jsonl"));
	roots.push({ root, log });
	const violations: BarrierViolation[] = [];
	const enforcer = new LaunchEnforcer({
		generation: 1,
		ledger: new DescendantsLedger(join(root, "descendants.ledger")),
		log,
		sendAck,
		onViolation: (violation) => violations.push(violation),
		leaderStart: async () => undefined,
		setTimer: () => () => {},
		...(adoptMember === undefined ? {} : { adoptMember }),
	});
	const records = async () => {
		await log.settled();
		return (await readFile(log.path, "utf8"))
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line) as Record<string, unknown>);
	};
	return { enforcer, violations, records };
}

const launch = (launchId: string, containment: LaunchContainment, pid?: number): ToolChildMessageOf<"launch"> => ({
	type: "launch",
	launchId,
	jobId: "j1",
	origin: "kernel",
	api: "cp.spawn",
	containment,
	lifetime: containment === "breakaway" ? "detached" : "owned",
	...(pid === undefined ? {} : { pid, pgid: pid }),
});

const started = (
	launchId: string,
	fields: { creatorInJob: boolean; breakaway: boolean },
): ToolChildMessageOf<"command_started"> => ({
	type: "command_started",
	launchId,
	pid: 7000,
	startedAtMs: 1,
	...fields,
});

describe("LaunchEnforcer and command_started", () => {
	it("assigns a started job command to the job and never a breakaway one", async () => {
		const adopted: number[] = [];
		const { enforcer, violations, records } = await rig((pid) => {
			adopted.push(pid);
			return "assigned";
		});
		await enforcer.onLaunch(launch("in-job", "job"));
		await enforcer.onLaunch(launch("away", "breakaway"));
		enforcer.onCommandStarted(started("in-job", { creatorInJob: true, breakaway: false }));
		enforcer.onCommandStarted(started("away", { creatorInJob: true, breakaway: true }));
		expect(adopted).toEqual([7000]);
		const memberships = (await records()).filter((record) => record.type === "job_membership");
		expect(memberships).toEqual([
			expect.objectContaining({ launchId: "in-job", pid: 7000, member: true, evidence: "assigned" }),
			expect.objectContaining({ launchId: "away", pid: 7000, member: false, evidence: "breakaway" }),
		]);
		expect(violations).toEqual([]);
	});

	it("assigns a launch that names its process before acknowledging it", async () => {
		const order: string[] = [];
		const { enforcer, violations } = await rig(
			(pid) => {
				order.push(`adopt:${pid}`);
				return "assigned";
			},
			(launchId) => order.push(`ack:${launchId}`),
		);
		await enforcer.onLaunch(launch("pty", "own-group", 4100));
		await enforcer.onLaunch(launch("away", "breakaway", 4200));
		expect(order).toEqual(["adopt:4100", "ack:pty", "ack:away"]);
		expect(violations).toEqual([]);
	});

	it("tolerates a command that exited before it could be assigned, without ending the generation", async () => {
		const { enforcer, violations, records } = await rig(() => "exited");
		await enforcer.onLaunch(launch("l", "job"));
		enforcer.onCommandStarted(started("l", { creatorInJob: true, breakaway: false }));
		expect((await records()).find((record) => record.type === "job_membership")).toMatchObject({
			member: false,
			evidence: "assigned",
			exited: true,
		});
		expect(violations).toEqual([]);
	});

	// senpi#8555 review P1: an assignment that fails while the process may still run is never tolerated.
	const liveFailure: Adopt = () => {
		throw new Error("tool_child_job_assign_failed: AssignProcessToJobObject failed (win32 error 5)");
	};
	const unproven = {
		launchId: "l",
		jobId: "j1",
		reason: "membership_unproven",
		code: "tool_child_containment_violation",
	};

	it("ends the generation when a started command cannot be assigned while it runs", async () => {
		const { enforcer, violations, records } = await rig(liveFailure);
		await enforcer.onLaunch(launch("l", "job"));
		enforcer.onCommandStarted(started("l", { creatorInJob: true, breakaway: false }));
		expect(violations).toEqual([unproven]);
		expect((await records()).find((record) => record.type === "job_membership")).toMatchObject({
			member: false,
			error: "tool_child_job_assign_failed: AssignProcessToJobObject failed (win32 error 5)",
		});
	});

	it("refuses a held launch whose process cannot be assigned: it is never acknowledged", async () => {
		const acked: string[] = [];
		const { enforcer, violations } = await rig(liveFailure, (launchId) => acked.push(launchId));
		await enforcer.onLaunch(launch("l", "own-group", 4100));
		expect(acked).toEqual([]);
		expect(violations).toEqual([unproven]);
	});

	it("raises tool_child_containment_violation when breakaway contradicts the ledgered containment, both ways", async () => {
		for (const [containment, breakaway] of [
			["job", true],
			["breakaway", false],
		] as const) {
			const { enforcer, violations, records } = await rig();
			await enforcer.onLaunch(launch("l", containment));
			enforcer.onCommandStarted(started("l", { creatorInJob: true, breakaway }));
			expect(violations).toEqual([
				{
					launchId: "l",
					jobId: "j1",
					reason: "breakaway_contradicts_containment",
					code: "tool_child_containment_violation",
				},
			]);
			expect((await records()).some((record) => record.type === "job_membership")).toBe(false);
		}
	});
});
