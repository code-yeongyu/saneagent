import { randomUUID } from "node:crypto";
import { existsSync, linkSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function readDeviceId(path: string): string | undefined {
	if (!existsSync(path)) return undefined;
	const id = readFileSync(path, "utf-8").trim();
	return UUID_V4.test(id) ? id : undefined;
}

/**
 * The CLI's installation id under `directory`, created on first use. A new id is written whole to a private temp
 * file and then published: linked into place when no file exists, so concurrent first runs agree on whichever
 * link landed first and no reader ever sees a half-written file; renamed over a file that is not a v4 UUID, so a
 * corrupt id is repaired instead of kept.
 *
 * This is deliberately not the coding agent's `settings.deviceId`: the `pi-ai` CLI is its own package and loads no
 * coding-agent settings, so it signs in as a separate installation (senpi#5107).
 */
export function getOrCreateDeviceId(directory: string): string {
	const path = join(directory, "device-id");
	mkdirSync(directory, { recursive: true, mode: 0o700 });
	const existing = readDeviceId(path);
	if (existing !== undefined) return existing;
	const temp = `${path}.${process.pid}.${randomUUID()}.tmp`;
	writeFileSync(temp, randomUUID(), { flag: "wx", mode: 0o600 });
	try {
		if (existsSync(path)) renameSync(temp, path);
		else {
			try {
				linkSync(temp, path);
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
			}
		}
	} finally {
		rmSync(temp, { force: true });
	}
	const id = readDeviceId(path);
	if (id === undefined) throw new Error(`Could not create a device id at ${path}`);
	return id;
}
