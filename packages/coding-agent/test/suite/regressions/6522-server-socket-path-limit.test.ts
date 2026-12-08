/**
 * senpi#6522: the experimental server binds `<server dir>/server-<server id>-<nonce>.sock` (61 bytes after the directory).
 * When that path exceeds the platform's Unix socket path limit, activation must fail at once with a named reason, not
 * spawn a server that exits 0 before listening and leave the client with "exited during startup".
 */
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { activateServer, startServer } from "../../../src/experimental/server.ts";

const roots: string[] = [];
afterEach(() => {
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

/** A server directory whose server socket path is well past every platform's limit (108 bytes on Linux). */
function longServerDirectory(): string {
	const root = mkdtempSync(join(tmpdir(), "senpi-6522-"));
	roots.push(root);
	const directory = join(root, "d".repeat(60));
	mkdirSync(directory, { recursive: true, mode: 0o700 });
	return directory;
}

describe.skipIf(process.platform === "win32")("server socket path limit (#6522)", () => {
	it("refuses to activate a server whose socket path is too long, naming the reason", async () => {
		const directory = longServerDirectory();
		await expect(activateServer({ directory, sessionDir: join(directory, "sessions") })).rejects.toMatchObject({
			code: "server_socket_path_too_long",
		});
	});

	it("refuses to start a server whose socket path is too long, naming the reason", async () => {
		const directory = longServerDirectory();
		await expect(
			startServer({ directory, sessionDir: join(directory, "sessions"), keepAlive: false }),
		).rejects.toMatchObject({ code: "server_socket_path_too_long" });
	});
});
