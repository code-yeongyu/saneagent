import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import * as childIdentity from "../../../src/modes/rpc/host-child-identity.ts";
import {
	createGenerationDirectory,
	generationPaths,
	hostDaemonDirectoryPaths,
	type HostGenerationPaths,
} from "../../../src/modes/rpc/host-daemon-paths.ts";
import { hostChildAlive } from "../../../src/modes/rpc/host-stalled-evidence.ts";
import { writeJsonAtomic } from "../../../src/modes/rpc/host-state-json.ts";
import * as log from "../../../src/modes/rpc/host-supervisor-log.ts";
import * as processIdentity from "../../../src/utils/process-identity.ts";

vi.mock("../../../src/modes/rpc/host-child-identity.ts", { spy: true });
vi.mock("../../../src/utils/process-identity.ts", { spy: true });
vi.mock("../../../src/modes/rpc/host-supervisor-log.ts", { spy: true });

let root: string;
let generation: HostGenerationPaths;
const start = "2026-11-07T12:00:00.000Z";

beforeEach(async () => {
	root = await mkdtemp(join(tmpdir(), "child-identity-3067-"));
	generation = generationPaths(hostDaemonDirectoryPaths(root), "g1");
	await createGenerationDirectory(generation);
	vi.mocked(processIdentity.processIsLive).mockReturnValue(true);
	vi.mocked(processIdentity.readProcessIdentity).mockResolvedValue({ kind: "present", identity: start });
	vi.mocked(childIdentity.observeProcess).mockResolvedValue({ kind: "present", ppid: 1, osStart: "12345" });
	vi.mocked(log.supervisorLog).mockImplementation(() => {});
});

afterEach(async () => {
	vi.resetAllMocks();
	await rm(root, { recursive: true, force: true });
});

// #3067 L2: exercise the persisted host-child.pid reader, not just the tick comparison helper.
it.runIf(process.platform === "linux").each([-60_000, 60_000])(
	"preserves the same Linux child across a %i ms wall-clock step",
	async (step) => {
		await writeJsonAtomic(generation.childPidFile, { pid: 123, processStartTime: start, osStart: "12345" });
		vi.mocked(processIdentity.readProcessIdentity).mockResolvedValue({
			kind: "present",
			identity: new Date(Date.parse(start) + step).toISOString(),
		});
		expect(await hostChildAlive(generation)).toBe(true);
	},
);

it.runIf(process.platform === "linux")(
	"detects Linux PID reuse by changed ticks even with equal wall time",
	async () => {
		await writeJsonAtomic(generation.childPidFile, { pid: 123, processStartTime: start, osStart: "12344" });
		expect(await hostChildAlive(generation)).toBe(false);
	},
);

it.runIf(process.platform === "linux").each(["legacy", "unreadable", "malformed"])(
	"preserves a live Linux child with %s tick identity and a fresh heartbeat",
	async (identity) => {
		await writeJsonAtomic(generation.childPidFile, {
			pid: 123,
			processStartTime: "2026-11-07T11:00:00.000Z",
			...(identity === "legacy" ? {} : { osStart: identity === "malformed" ? "bad" : "12345" }),
		});
		await writeJsonAtomic(generation.aliveFile, { at: new Date().toISOString() });
		if (identity === "unreadable") vi.mocked(childIdentity.observeProcess).mockResolvedValue({ kind: "unknown" });
		expect(await hostChildAlive(generation)).toBe(true);
	},
);

// #3067 L3: diagnostic suppression must not suppress any liveness decision.
it("logs an unknown live child once per generation and pid across repeated and concurrent readers", async () => {
	vi.mocked(processIdentity.readProcessIdentity).mockResolvedValue({ kind: "error", error: new Error("unreadable") });
	vi.mocked(childIdentity.observeProcess).mockResolvedValue({ kind: "unknown" });
	await writeJsonAtomic(generation.childPidFile, { pid: 123 });
	expect(
		await Promise.all([hostChildAlive(generation), hostChildAlive(generation), hostChildAlive(generation)]),
	).toEqual([true, true, true]);
	const reloaded = generationPaths(hostDaemonDirectoryPaths(root), "g1");
	expect(await hostChildAlive(reloaded)).toBe(true);
	expect(log.supervisorLog).toHaveBeenCalledTimes(1);
	await writeJsonAtomic(generation.childPidFile, { pid: 456 });
	expect(await hostChildAlive(generation)).toBe(true);
	expect(log.supervisorLog).toHaveBeenCalledTimes(2);
	const next = generationPaths(hostDaemonDirectoryPaths(root), "g2");
	await createGenerationDirectory(next);
	await writeJsonAtomic(next.childPidFile, { pid: 123 });
	expect(await hostChildAlive(next)).toBe(true);
	expect(log.supervisorLog).toHaveBeenCalledTimes(3);
	vi.mocked(processIdentity.processIsLive).mockReturnValue(false);
	expect(await hostChildAlive(generation)).toBe(false);
});

// #3067 L3: once-per-pair suppression survives more than the former 1,024-pair history limit.
it("keeps the first unknown-child warning suppressed after 1,025 other distinct pairs", async () => {
	vi.mocked(processIdentity.readProcessIdentity).mockResolvedValue({ kind: "error", error: new Error("unreadable") });
	vi.mocked(childIdentity.observeProcess).mockResolvedValue({ kind: "unknown" });
	await writeFile(generation.childPidFile, JSON.stringify({ pid: 123 }));
	expect(await hostChildAlive(generation)).toBe(true);
	for (let pid = 124; pid <= 1_148; pid++) {
		await writeFile(generation.childPidFile, JSON.stringify({ pid }));
		expect(await hostChildAlive(generation)).toBe(true);
	}
	expect(log.supervisorLog).toHaveBeenCalledTimes(1_026);
	await writeFile(generation.childPidFile, JSON.stringify({ pid: 123 }));
	expect(await hostChildAlive(generation)).toBe(true);
	expect(log.supervisorLog).toHaveBeenCalledTimes(1_026);
});

it.each([
	{ observed: "Sat Nov 07 2026 12:00:00 GMT+0000", expected: true },
	{ observed: "2026-11-07T12:01:00.000Z", expected: false },
])("compares non-Linux identities as instants: $observed", async ({ observed, expected }) => {
	const platform = Object.getOwnPropertyDescriptor(process, "platform");
	if (platform === undefined) throw new Error("missing process platform descriptor");
	try {
		Object.defineProperty(process, "platform", { value: "darwin" });
		await writeJsonAtomic(generation.childPidFile, { pid: 123, processStartTime: start, osStart: "12344" });
		vi.mocked(processIdentity.readProcessIdentity).mockResolvedValue({ kind: "present", identity: observed });
		expect(await hostChildAlive(generation)).toBe(expected);
	} finally {
		Object.defineProperty(process, "platform", platform);
	}
});
