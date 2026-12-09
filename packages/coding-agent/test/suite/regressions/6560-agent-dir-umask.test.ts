/**
 * senpi#6560: the RPC host takes the agent dir as its key root and refuses one that group or others can write
 * (`rpc-public-key.ts`). Product paths created the agent dir with a plain `mkdir -p`, so under umask 0002 the
 * first senpi command left it 0775 and every later host failed to publish its key (`unsafe_key_record`).
 * Guards the key-root security contract: a dir senpi creates is 0700 whatever the umask, and a loose dir it did
 * not create is still refused.
 */
import { mkdirSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ProjectTrustStore } from "../../../src/core/trust-manager.ts";
import { recordLegacyPiAgentDirCopy } from "../../../src/migrations-state.ts";
import { checkRpcKeyDirectory, RpcPublicEndpoint } from "../../../src/modes/rpc/rpc-public-key.ts";
import { ensureAgentDir } from "../../../src/utils/ensure-agent-dir.ts";

const roots: string[] = [];
afterEach(() => {
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function scratchRoot(): string {
	const root = mkdtempSync(join(tmpdir(), "senpi-6560-"));
	roots.push(root);
	return root;
}

function modeOf(path: string): number {
	return statSync(path).mode & 0o777;
}

async function underUmask(umask: number, run: () => unknown): Promise<void> {
	const previous = process.umask(umask);
	try {
		await run();
	} finally {
		process.umask(previous);
	}
}

async function publishKey(agentDir: string): Promise<void> {
	const endpoint = new RpcPublicEndpoint(agentDir, join(agentDir, "rpc", "rpc.sock"));
	try {
		await endpoint.publish();
	} finally {
		await endpoint.dispose();
	}
}

// POSIX only: the key-root rule reads POSIX mode bits and `process.umask` has no effect on Windows.
describe.skipIf(process.platform === "win32")("agent dir created under any umask (senpi#6560)", () => {
	it.each([0o002, 0o022, 0o077])(
		"#given umask %o and no agent dir or parents #when senpi ensures it #then every dir it created is 0700 and the host publishes its key",
		async (umask) => {
			const root = scratchRoot();
			const outer = join(root, "home");
			const parent = join(outer, "config");
			const agentDir = join(parent, "agent");

			await underUmask(umask, () => ensureAgentDir(agentDir));

			expect([modeOf(outer), modeOf(parent), modeOf(agentDir)]).toEqual([0o700, 0o700, 0o700]);
			await expect(publishKey(agentDir)).resolves.toBeUndefined();
		},
	);

	it.each([
		["the migrations state", (agentDir: string) => recordLegacyPiAgentDirCopy(agentDir, 0)],
		["the project trust store", (agentDir: string) => new ProjectTrustStore(agentDir).set(agentDir, true)],
	])(
		"#given umask 0002 and no agent dir #when %s is first written #then the agent dir is 0700 and the next host publishes its key",
		async (_, write) => {
			const agentDir = join(scratchRoot(), "agent");

			await underUmask(0o002, () => write(agentDir));

			expect(modeOf(agentDir)).toBe(0o700);
			await expect(publishKey(agentDir)).resolves.toBeUndefined();
		},
	);

	// Neither ensureAgentDir nor the trust store's mkdir re-modes an existing dir: a loose one stays refused with its
	// chmod hint instead of being silently tightened.
	it.each([
		["senpi ensures it", (agentDir: string) => ensureAgentDir(agentDir)],
		[
			"the project trust store writes into it",
			(agentDir: string) => new ProjectTrustStore(agentDir).set(agentDir, true),
		],
	])(
		"#given a group-writable agent dir senpi did not create #when %s #then it is left as is and the host still refuses it",
		async (_, touch) => {
			const agentDir = join(scratchRoot(), "agent");
			await underUmask(0o002, () => mkdirSync(agentDir));

			await touch(agentDir);

			expect(modeOf(agentDir)).toBe(0o775);
			await expect(checkRpcKeyDirectory(agentDir)).rejects.toMatchObject({ code: "unsafe_key_record" });
		},
	);
});
