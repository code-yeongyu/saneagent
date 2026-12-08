// senpi#4139: `status --all` on an endpoint whose socket is not recorded reads every generation row, the dead ones
// included. A pointer that still names a dead generation must not make that generation the `current` owner.
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { createDaemonDirectories, createHostDaemonPaths } from "../../../src/modes/rpc/host-daemon-paths.ts";
import { readAllHostStatus } from "../../../src/modes/rpc/host-status-all.ts";
import { endpointScratch } from "../../helpers/rpc-host-endpoint-scratch.ts";
import { exitedPid } from "../../helpers/rpc-host-gc-fixtures.ts";

const roots: string[] = [];
afterEach(async () => {
	for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

it("does not report a dead pointed-at generation as current", async () => {
	const qa = endpointScratch("dead-current");
	roots.push(qa.root);
	const paths = createHostDaemonPaths({ socket: qa.shard, agentDir: qa.agentDir });
	await createDaemonDirectories(paths);
	const generation = join(paths.generationsDir, "gone");
	await mkdir(generation, { recursive: true, mode: 0o700 });
	const record = {
		pid: await exitedPid(),
		processStartTime: null,
		instance_id: "gone",
		generation: 0,
		socket: qa.shard,
	};
	await writeFile(join(generation, "host.pid"), `${JSON.stringify(record)}\n`, { mode: 0o600 });
	await writeFile(
		paths.pointerFile,
		`${JSON.stringify({ layout: 2, instance_id: "gone", generation_dir: "generations/gone" })}\n`,
	);
	await rm(paths.endpointFile, { force: true });

	const endpoints = await readAllHostStatus({ agentDir: qa.agentDir, includeWorkers: true });
	const row = endpoints.find((endpoint) => endpoint.dir === paths.dir);

	expect(row?.generations).toEqual([expect.objectContaining({ instanceId: "gone", alive: false, current: true })]);
	expect(row?.pointer).not.toMatchObject({ state: "current" });
});
