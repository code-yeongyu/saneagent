/**
 * senpi#6560: the RPC host takes the agent dir as its key root and refuses one that group or others can write
 * (`rpc-public-key.ts`). Product paths created the agent dir with a plain `mkdir -p`, so under umask 0002 the
 * first senpi command left it 0775 and every later host failed to publish its key (`unsafe_key_record`).
 * Guards the key-root security contract: a dir senpi creates is 0700 whatever the umask, and a loose dir it did
 * not create is still refused.
 */
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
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

// The compiled binary's entry (`build:binary`): it reaches `main()` without `cli.ts`, so `main()` itself answers --help.
const compiledEntry = fileURLToPath(new URL("../../../src/bun/cli.ts", import.meta.url));

function runCompiledEntry(root: string, agentDir: string, args: readonly string[]) {
	return spawnSync("sh", ["-c", 'umask 002; exec "$@"', "sh", "bun", compiledEntry, ...args], {
		cwd: root,
		env: {
			PATH: process.env.PATH,
			HOME: join(root, "home"),
			TMPDIR: process.env.TMPDIR,
			SENPI_CODING_AGENT_DIR: agentDir,
			PI_OFFLINE: "1",
			PI_SKIP_VERSION_CHECK: "1",
			BUN_RUNTIME_TRANSPILER_CACHE_PATH: join(root, "runtime-cache"),
		},
		encoding: "utf8",
		timeout: 20_000,
	});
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

	// Kanye's review of #8456: a first-token --help returned before main()'s guard, and its resource loading wrote
	// cache/ and extensions/ under a 0775 agent dir, so the next host ensure failed with unsafe_key_record.
	it("#given umask 0002 and no agent dir #when the compiled entry answers --help and then host ensure runs #then the agent dir and rpc/ are 0700 and the host starts", () => {
		const root = scratchRoot();
		const agentDir = join(root, "config", "agent");

		const help = runCompiledEntry(root, agentDir, ["--help"]);
		expect(help.status, help.stderr).toBe(0);
		expect([modeOf(join(root, "config")), modeOf(agentDir)]).toEqual([0o700, 0o700]);

		try {
			const ensure = runCompiledEntry(root, agentDir, ["host", "ensure"]);
			expect(ensure.status, ensure.stderr).toBe(0);
			expect(JSON.parse(ensure.stdout)).toMatchObject({ action: "start", lifecycle: "ready" });
			expect([modeOf(agentDir), modeOf(join(agentDir, "rpc"))]).toEqual([0o700, 0o700]);
		} finally {
			const stop = runCompiledEntry(root, agentDir, ["host", "stop"]);
			expect(stop.status, stop.stderr).toBe(0);
		}
	});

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
