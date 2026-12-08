import { once } from "node:events";
import { mkdir } from "node:fs/promises";
import { realpathSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	authenticate,
	challenge,
	HOST_TEST_TIMEOUT_MS,
	launchHost,
	Peer,
	sandbox,
	teardown,
} from "./rpc-public-auth-harness.ts";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/**
 * What a tool running inside a supervised host hands a nested `--mode rpc --listen` it starts: the parent host's
 * environment, including the supervisor-watch variables. None of it carries the internal key, so the nested host is
 * a public endpoint and must authenticate like any other (senpi#3815 review L4).
 */
async function nestedHost(strict: boolean) {
	const qa = await sandbox();
	cleanups.push(() => teardown(qa.root));
	const scratch = join(qa.root, "parent-scratch");
	await mkdir(scratch, { mode: 0o700 });
	const running = await launchHost(qa, "bare", strict, {
		SENPI_RPC_HOST_WATCH_PPID: String(process.pid),
		SENPI_RPC_HOST_PUBLIC_SOCKET: join(qa.root, "parent.sock"),
		SENPI_RPC_HOST_SCRATCH_DIR: scratch,
		SENPI_RPC_HOST_INSTANCE_ID: "parent-instance",
	});
	cleanups.push(() => teardown(qa.root, running.child));
	return { ...qa, ...running };
}

async function peer(path: string, deadlineMs?: number) {
	const result = await Peer.connect(path, deadlineMs === undefined ? {} : { deadlineMs });
	cleanups.push(async () => {
		result.socket.destroy();
		await result.closed;
	});
	return result;
}

describe.skipIf(process.platform === "win32")(
	"nested host with the parent host's environment",
	{ timeout: HOST_TEST_TIMEOUT_MS },
	() => {
		it("enforces public auth: offers the challenge and refuses an unauthenticated session command", async () => {
			const host = await nestedHost(true);
			const prober = await peer(host.socket);
			const { auth } = await challenge(prober);
			expect(auth.server_proof).toMatch(/^[a-f0-9]{64}$/);
			const keyless = await peer(host.socket);
			expect(await keyless.request({ id: "list", type: "list_sessions" })).toMatchObject({
				success: false,
				errorCode: "auth_required",
			});
			await keyless.closed;
		});

		// senpi#4176: the parent's public socket is not this host's endpoint, whatever the inherited environment names.
		it("stamps its own socket, never the parent's, as its sessions' host_socket", async () => {
			const host = await nestedHost(true);
			// The open builds a session on the host's loop after its `queued` acknowledgement; the backstop covers that build.
			const client = await peer(host.socket, HOST_TEST_TIMEOUT_MS);
			expect(await authenticate(client, host.agentDir)).toMatchObject({ success: true });
			expect(
				await client.request({ id: "open", type: "open_session", cwd: host.root, kind: "worker" }),
			).toMatchObject({ success: true });
			const listed = await client.request({ id: "list", type: "list_sessions", include_workers: true });
			const rows = (listed.data as { sessions: Array<{ context?: { host_socket?: string } }> }).sessions;
			expect(rows.map((row) => row.context?.host_socket)).toEqual([
				join(realpathSync(dirname(host.socket)), basename(host.socket)),
			]);
		});

		it("in grace, offers the challenge and serves a keyless client with one deprecation line", async () => {
			const host = await nestedHost(false);
			const prober = await peer(host.socket);
			expect(await authenticate(prober, host.agentDir)).toMatchObject({ success: true });
			const keyless = await peer(host.socket);
			expect(await keyless.request({ id: "list", type: "list_sessions" })).toMatchObject({ success: true });
			keyless.socket.destroy();
			await keyless.closed;
			const exited = once(host.child, "close");
			host.child.kill("SIGTERM");
			await exited;
			expect(
				host
					.stderr()
					.split("\n")
					.filter((line) => line.includes("did not prove the endpoint key")),
			).toHaveLength(1);
		});
	},
);
